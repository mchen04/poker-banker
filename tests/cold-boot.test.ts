import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveSession, type SessionSettings } from '../src/domain/session';

type Row = Record<string, unknown>;

function sessionState(id: string, name: string, revision: string, serverNow: string, overrides: Partial<SessionSettings> = {}) {
  const settings: SessionSettings = {
    id, name, played_on: '2026-12-10', currency: 'USD', status: 'open', location: null, game: null,
    big_blind_minor: null, started_at: null, ended_at: null, closed_balanced: null, closed_at: null,
    share_token: null, deleted_at: null, created_at: '', updated_at: '', ...overrides,
  };
  return deriveSession(settings, revision, [], [], [], serverNow);
}

function makeIndexedDb(seed: { drafts?: Row[]; outbox?: Row[]; snapshots?: Row[] } = {}, options: { failRecoveryGet?: boolean } = {}) {
  const stores = {
    drafts: new Map((seed.drafts ?? []).map(row => [String(row.key), structuredClone(row)])),
    outbox: new Map((seed.outbox ?? []).map(row => [String(row.op_id), structuredClone(row)])),
    snapshots: new Map((seed.snapshots ?? []).map(row => [String(row.key), structuredClone(row)])),
  };
  const db = {
    version: 2,
    objectStoreNames: { contains: (name: string) => name in stores },
    transaction(names: string | string[]) {
      const list = Array.isArray(names) ? names : [names];
      let timer: ReturnType<typeof setTimeout> | undefined;
      let aborted = false;
      const schedule = () => {
        if (timer) clearTimeout(timer);
        if (aborted) return;
        timer = setTimeout(() => { timer = undefined; if (!aborted) tx.oncomplete?.(); }, 0);
      };
      const reqObj = <T>(result: T) => {
        const out: { result?: T; onsuccess?: () => void; onerror?: () => void; error?: unknown } = { result: structuredClone(result) };
        queueMicrotask(() => { if (!aborted) { out.onsuccess?.(); schedule(); } });
        return out;
      };
      const tx: Record<string, any> = {
        abort() { aborted = true; if (timer) clearTimeout(timer); tx.onabort?.(); },
        objectStore(name: keyof typeof stores) {
          if (!list.includes(name)) throw new Error(`Store ${name} not in transaction`);
          const map = stores[name];
          return {
            get: (key: string) => {
              if (options.failRecoveryGet && name === 'drafts' && key.endsWith('/account/recovery-codes/')) {
                throw new DOMException('Local storage read failed', 'UnknownError');
              }
              return reqObj(map.get(key));
            },
            getAll: () => reqObj([...map.values()]),
            put: (row: Row) => { map.set(String(row.key ?? row.op_id), structuredClone(row)); return reqObj(undefined); },
            delete: (key: string) => { map.delete(key); return reqObj(undefined); },
          };
        },
      };
      schedule();
      return tx;
    },
  };
  return {
    stores,
    factory: {
      open(name: string) {
        const opening: Record<string, any> = {
          result: name === 'poker-banker' ? db : { objectStoreNames: { contains: () => false } },
        };
        queueMicrotask(() => opening.onsuccess?.());
        return opening;
      },
    },
  };
}

function broadcastHub() {
  const peers = new Set<FakeChannel>();
  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(public name: string) { peers.add(this); }
    postMessage(data: unknown) {
      const copy = structuredClone(data);
      for (const peer of peers) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data: copy });
    }
    close() { peers.delete(this); }
  }
  return FakeChannel;
}

function makeStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
  };
}

function eventWindow(Channel?: ReturnType<typeof broadcastHub>) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    setTimeout, clearTimeout,
    ...(Channel ? { BroadcastChannel: Channel } : {}),
    addEventListener(type: string, listener: (event: Event) => void) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener); },
    removeEventListener(type: string, listener: (event: Event) => void) { listeners.get(type)?.delete(listener); },
    dispatchEvent(event: Event) { for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event); return true; },
  };
}

async function runEarlyFetchScript(options: { href: string; storage?: Record<string, string>; onLine?: boolean; fetchImpl?: ReturnType<typeof vi.fn> }) {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]!);
  if (scripts.length < 2) throw new Error('Expected a second inline script in index.html for early pre-bundle fetch');
  const url = new URL(options.href);
  const fetchSpy = options.fetchImpl ?? vi.fn(async () => Response.json({ ok: true }));
  const win: Record<string, unknown> = {};
  runInNewContext(scripts[1]!, {
    window: win,
    location: { pathname: url.pathname, search: url.search, href: url.href },
    navigator: { onLine: options.onLine ?? true },
    localStorage: makeStorage(options.storage),
    fetch: fetchSpy,
    AbortController,
    URLSearchParams,
    Date,
    JSON,
  });
  return { win: win as { __pbEarlyFetch?: import('../src/client/data').EarlyFetchEntry }, fetchSpy };
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); vi.useRealTimers(); });

// Intent (instant cold start): index.html starts the matching bootstrap or viewer request before main JS parses,
// using URL ?session= first, then the remembered pb-session-<bankerId>, and skipping when offline.
describe('inline pre-bundle early fetch and consumption', () => {
  it('starts GET /api/auth/me?bootstrap=1&session=<saved> for a remembered older session, prefers URL ?session=, starts /api/view/:token for viewers, and skips offline', async () => {
    const remembered = await runEarlyFetchScript({
      href: 'https://banker.example/',
      storage: { 'pb-banker': JSON.stringify({ id: 'banker-1', username: 'maya' }), 'pb-session-banker-1': 'older-session-id' },
    });
    expect(remembered.fetchSpy).toHaveBeenCalledOnce();
    expect(remembered.fetchSpy.mock.calls[0]![0]).toBe('/api/auth/me?bootstrap=1&session=older-session-id');
    expect(remembered.win.__pbEarlyFetch?.path).toBe('/api/auth/me?bootstrap=1&session=older-session-id');

    const urlWins = await runEarlyFetchScript({
      href: 'https://banker.example/?session=explicit-session',
      storage: { 'pb-banker': JSON.stringify({ id: 'banker-1', username: 'maya' }), 'pb-session-banker-1': 'older-session-id' },
    });
    expect(urlWins.fetchSpy.mock.calls[0]![0]).toBe('/api/auth/me?bootstrap=1&session=explicit-session');

    const loggedOut = await runEarlyFetchScript({ href: 'https://banker.example/' });
    expect(loggedOut.fetchSpy.mock.calls[0]![0]).toBe('/api/auth/me?bootstrap=1');

    const viewer = await runEarlyFetchScript({ href: 'https://banker.example/v/AbCdEfGhIjKlMnOpQrStUv' });
    expect(viewer.fetchSpy.mock.calls[0]![0]).toBe('/api/view/AbCdEfGhIjKlMnOpQrStUv');

    const offline = await runEarlyFetchScript({
      href: 'https://banker.example/',
      storage: { 'pb-banker': JSON.stringify({ id: 'banker-1', username: 'maya' }), 'pb-session-banker-1': 'older-session-id' },
      onLine: false,
    });
    expect(offline.fetchSpy).not.toHaveBeenCalled();
    expect(offline.win.__pbEarlyFetch).toBeUndefined();
  });

  it('consumes a matching early fetch once in discoverAccount and viewer pollSession, discards stale >5s results, and tracks in-flight request activity', async () => {
    vi.resetModules();
    const win = eventWindow() as Record<string, unknown>;
    let resolveEarly!: (res: Response) => void;
    const earlyPromise = new Promise<Response>(resolve => { resolveEarly = resolve; });
    const abortEarly = vi.fn();
    win.__pbEarlyFetch = {
      path: '/api/auth/me?bootstrap=1&session=old-1',
      startedAt: Date.now(),
      respondedAt: 0,
      abort: abortEarly,
      promise: earlyPromise,
    };
    const fallbackFetch = vi.fn(async () => Response.json({ banker: { id: 'b1', username: 'maya' }, sessions: [], initial_session: null }));
    vi.stubGlobal('window', win);
    vi.stubGlobal('fetch', fallbackFetch);
    const data = await import('../src/client/data');

    const pending = data.discoverAccount({ bootstrap: true, session: 'old-1' });
    expect(data.hasInFlightRequests()).toBe(true);
    expect(fallbackFetch).not.toHaveBeenCalled();
    expect(win.__pbEarlyFetch).toBeUndefined();
    resolveEarly(Response.json({ banker: { id: 'b1', username: 'maya' }, sessions: [], initial_session: null }));
    expect(await pending).toEqual({ banker: { id: 'b1', username: 'maya' }, sessions: [], initial_session: null });
    expect(data.hasInFlightRequests()).toBe(false);

    // Viewer pollSession with ?since=<rev> reuses the un-conditional early /api/view/<token> fetch once.
    const viewSnap = sessionState('s1', 'Shared game', '4', '2026-12-10T02:00:00.000Z');
    win.__pbEarlyFetch = {
      path: '/api/view/token123',
      startedAt: Date.now(),
      respondedAt: Date.now(),
      abort: vi.fn(),
      promise: Promise.resolve(Response.json(viewSnap)),
    };
    const polled = await data.pollSession('/api/view/token123', '3');
    expect(polled?.revision).toBe('4');
    expect(fallbackFetch).not.toHaveBeenCalled();
    expect(win.__pbEarlyFetch).toBeUndefined();

    // A stale early response older than 5 seconds is discarded so server clock calibration stays accurate.
    win.__pbEarlyFetch = {
      path: '/api/auth/me?bootstrap=1',
      startedAt: Date.now() - 18000,
      respondedAt: Date.now() - 17500,
      abort: vi.fn(),
      promise: Promise.resolve(Response.json({ banker: { id: 'stale', username: 'stale' } })),
    };
    const fresh = await data.discoverAccount({ bootstrap: true });
    expect(fresh.banker.id).toBe('b1');
    expect(fallbackFetch).toHaveBeenCalledOnce();
  });
});

// Intent (instant cold start + offline revocation): viewer snapshots live under viewer/<token> in snapshots (poker-banker v2),
// stay isolated from banker snapshots, never regress revision, sync across tabs, and delete immediately on revocation.
describe('viewer snapshot storage and cold-boot pre-hydration', () => {
  it('persists viewer snapshots under viewer/<token>, keeps banker snapshots isolated, and clears immediately on deleteViewerSnapshot', async () => {
    vi.resetModules();
    const bankerSnap = sessionState('s-banker', 'Banker Private', '3', '2026-12-10T01:00:00.000Z');
    const v2 = sessionState('s-view', 'Shared Table', '2', '2026-12-10T01:00:00.000Z');
    const v3 = sessionState('s-view', 'Shared Table Updated', '3', '2026-12-10T02:00:00.000Z');
    const idb = makeIndexedDb({
      snapshots: [{ key: 'banker-a/s-banker', banker_id: 'banker-a', state: bankerSnap }],
    });
    const Channel = broadcastHub();
    const win = eventWindow(Channel);
    const revokedEvents: string[] = [];
    win.addEventListener('pb-viewer-revoked', event => {
      revokedEvents.push(((event as CustomEvent<{ token: string }>).detail).token);
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('window', win);
    const tab1 = await import('../src/client/data');
    vi.resetModules();
    const tab2 = await import('../src/client/data');

    await tab1.storeViewerSnapshot('tok-shared', v3, '2026-12-10T02:00:00.000Z');
    await tab1.storeViewerSnapshot('tok-shared', v2, '2026-12-10T01:00:00.000Z');
    expect(idb.stores.snapshots.get('viewer/tok-shared')).toMatchObject({ key: 'viewer/tok-shared', banker_id: 'viewer' });
    expect((await tab2.readViewerSnapshot('tok-shared'))?.state.session.name).toBe('Shared Table Updated');
    expect((await tab2.readViewerSnapshot('tok-shared'))?.state.revision).toBe('3');
    expect(await tab1.listSnapshots('banker-a')).toHaveLength(1);

    // Clearing banker-a snapshots leaves viewer snapshots intact, and deleting a revoked viewer leaves banker snapshots intact.
    await tab1.clearBankerSnapshots('banker-a');
    expect(idb.stores.snapshots.has('viewer/tok-shared')).toBe(true);
    await tab1.deleteViewerSnapshot('tok-shared');
    expect(idb.stores.snapshots.has('viewer/tok-shared')).toBe(false);
    expect(tab1.peekViewerSnapshot('tok-shared')).toBeUndefined();
    expect(tab2.peekViewerSnapshot('tok-shared')).toBeUndefined();
    expect(revokedEvents).toEqual(['tok-shared']);
  });

  it('hydrates remembered older session or viewer snapshot before mount, and refuses snapshot boot when recovery codes are pending or unreadable', async () => {
    vi.resetModules();
    const olderSnap = sessionState('s-old', 'Thursday home', '5', '2026-12-10T01:00:00.000Z', { played_on: '2026-12-10' });
    const newerSnap = sessionState('s-new', 'Friday club', '7', '2026-12-18T01:00:00.000Z', { played_on: '2026-12-18' });
    const viewerSnap = sessionState('s-new', 'Friday club', '7', '2026-12-18T01:00:00.000Z', { played_on: '2026-12-18' });
    const idb = makeIndexedDb({
      snapshots: [
        { key: 'banker-a/s-old', banker_id: 'banker-a', state: olderSnap },
        { key: 'banker-a/s-new', banker_id: 'banker-a', state: newerSnap },
        { key: 'viewer/tok-1', banker_id: 'viewer', state: viewerSnap, saved_at: '2026-12-18T01:00:00.000Z' },
      ],
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('window', eventWindow());
    vi.stubGlobal('location', { pathname: '/', search: '' });
    vi.stubGlobal('localStorage', makeStorage({
      'pb-banker': JSON.stringify({ id: 'banker-a', username: 'maya' }),
      'pb-session-banker-a': 's-old',
    }));
    const data = await import('../src/client/data');
    const bankerBoot = await data.prepareColdBoot();
    expect(bankerBoot).toMatchObject({ kind: 'banker', sessionId: 's-old', remembered: 's-old' });
    expect(bankerBoot?.kind === 'banker' && bankerBoot.snapshot.session.name).toBe('Thursday home');

    vi.stubGlobal('location', { pathname: '/v/tok-1', search: '' });
    const viewerBoot = await data.prepareColdBoot();
    expect(viewerBoot).toMatchObject({ kind: 'viewer', token: 'tok-1', savedAt: '2026-12-18T01:00:00.000Z' });
    expect(viewerBoot?.kind === 'viewer' && viewerBoot.snapshot.session.name).toBe('Friday club');

    vi.resetModules();
    const withPendingCodes = makeIndexedDb({
      drafts: [{ key: 'banker-a/account/recovery-codes/', banker_id: 'banker-a', value: { banker: { id: 'banker-a', username: 'maya' }, codes: ['code-1'] }, updated_at: 1 }],
      snapshots: [{ key: 'banker-a/s-old', banker_id: 'banker-a', state: olderSnap }],
    });
    vi.stubGlobal('indexedDB', withPendingCodes.factory);
    vi.stubGlobal('window', eventWindow());
    vi.stubGlobal('location', { pathname: '/', search: '' });
    vi.stubGlobal('localStorage', makeStorage({ 'pb-banker': JSON.stringify({ id: 'banker-a', username: 'maya' }), 'pb-session-banker-a': 's-old' }));
    const dataPending = await import('../src/client/data');
    expect(await dataPending.prepareColdBoot()).toBeNull();

    vi.resetModules();
    const blockedRecovery = makeIndexedDb(
      { snapshots: [{ key: 'banker-a/s-old', banker_id: 'banker-a', state: olderSnap }] },
      { failRecoveryGet: true },
    );
    vi.stubGlobal('indexedDB', blockedRecovery.factory);
    vi.stubGlobal('window', eventWindow());
    vi.stubGlobal('location', { pathname: '/', search: '' });
    vi.stubGlobal('localStorage', makeStorage({ 'pb-banker': JSON.stringify({ id: 'banker-a', username: 'maya' }), 'pb-session-banker-a': 's-old' }));
    const dataBlocked = await import('../src/client/data');
    expect(await dataBlocked.prepareColdBoot()).toBeNull();
  });
});
