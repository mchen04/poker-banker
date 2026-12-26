import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveSession, type SessionSettings } from '../src/domain/session';

type Row = Record<string, unknown>;
type TxRecord = { db: string; stores: string[]; mode: IDBTransactionMode };

function sessionState(id: string, name: string, revision: string, serverNow: string, overrides: Partial<SessionSettings> = {}) {
  const settings: SessionSettings = {
    id, name, played_on: '2026-11-10', currency: 'USD', status: 'open', location: null, game: null,
    big_blind_minor: null, started_at: null, ended_at: null, closed_balanced: null, closed_at: null,
    share_token: null, deleted_at: null, created_at: '', updated_at: '', ...overrides,
  };
  return deriveSession(settings, revision, [], [], [], serverNow);
}

function dualIndexedDb(seed: { drafts?: Row[]; outbox?: Row[]; snapshots?: Row[]; entries?: Row[] } = {}) {
  const dbs: Record<string, Record<string, Map<string, Row>>> = {
    'poker-banker': {
      drafts: new Map((seed.drafts ?? []).map(row => [String(row.key), structuredClone(row)])),
      outbox: new Map((seed.outbox ?? []).map(row => [String(row.op_id), structuredClone(row)])),
      snapshots: new Map((seed.snapshots ?? []).map(row => [String(row.key), structuredClone(row)])),
    },
    'poker-banker-cache': {
      entries: new Map((seed.entries ?? []).map(row => [String(row.key), structuredClone(row)])),
    },
  };
  const transactions: TxRecord[] = [];
  let holdCacheGetAll = false;
  let releaseCacheGetAll: (() => void) | undefined;

  function makeDb(dbName: string) {
    const stores = dbs[dbName]!;
    const storeNames = Object.keys(stores);
    return {
      objectStoreNames: { contains: (name: string) => storeNames.includes(name) },
      transaction(names: string | string[], mode: IDBTransactionMode = 'readonly') {
        const list = Array.isArray(names) ? [...names] : [names];
        transactions.push({ db: dbName, stores: list, mode });
        let held = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const schedule = () => {
          if (timer) clearTimeout(timer);
          if (held) return;
          timer = setTimeout(() => { timer = undefined; if (!held) tx.oncomplete?.(); }, 0);
        };
        const reqObj = <T>(result: T) => {
          const out: { result?: T; onsuccess?: () => void } = { result: structuredClone(result) };
          queueMicrotask(() => { out.onsuccess?.(); schedule(); });
          return out;
        };
        const tx: Record<string, any> = {
          abort() { if (timer) clearTimeout(timer); tx.onabort?.(); },
          objectStore(name: string) {
            const map = stores[name]!;
            return {
              indexNames: { contains: (idx: string) => idx === 'banker_id' },
              index: () => ({
                getAll: (bankerId: string) => reqObj([...map.values()].filter(row => row.banker_id === bankerId)),
              }),
              get: (key: string) => reqObj(map.get(key)),
              getAll: () => {
                if (holdCacheGetAll && dbName === 'poker-banker-cache' && mode === 'readwrite') {
                  holdCacheGetAll = false;
                  held = true;
                  const out: { result?: Row[]; onsuccess?: () => void } = { result: structuredClone([...map.values()]) };
                  releaseCacheGetAll = () => { held = false; out.onsuccess?.(); schedule(); };
                  return out;
                }
                return reqObj([...map.values()]);
              },
              put: (row: Row) => { map.set(String(row.key ?? row.op_id), structuredClone(row)); return reqObj(undefined); },
              add: (row: Row) => { map.set(String(row.key ?? row.op_id), structuredClone(row)); return reqObj(undefined); },
              delete: (key: string) => { map.delete(key); return reqObj(undefined); },
            };
          },
        };
        schedule();
        return tx;
      },
    };
  }

  return {
    dbs,
    transactions,
    factory: {
      open(name: string) {
        const opening: Record<string, any> = { result: makeDb(name) };
        queueMicrotask(() => opening.onsuccess?.());
        return opening;
      },
    },
    holdNextCacheClear() { holdCacheGetAll = true; },
    releaseCacheClear() { releaseCacheGetAll?.(); releaseCacheGetAll = undefined; },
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

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

// Intent: keep each banker's read caches and session snapshots isolated per banker across sessions, roster,
// and Players keys, skip no-op IndexedDB writes, sync across tabs, and clear on sign-out, account change, and 401 revocation.
describe('shared banker-scoped read cache and snapshot mirror', () => {
  it('hydrates per-banker snapshots and shared cache keys, skips no-op writes, syncs across tabs, and clears on revocation, account change, and sign-out', async () => {
    vi.resetModules();
    const snapA = sessionState('s-a1', 'Banker A Friday', '3', '2026-11-10T02:00:00.000Z');
    const snapB = sessionState('s-b1', 'Banker B Friday', '2', '2026-11-10T02:00:00.000Z');
    const idb = dualIndexedDb({
      drafts: [{ key: 'banker-a/s-a1/buy_in/p1', banker_id: 'banker-a', value: { op_id: 'd1', amount: '50' }, updated_at: 100 }],
      snapshots: [
        { key: 'banker-a/s-a1', banker_id: 'banker-a', state: snapA },
        { key: 'banker-b/s-b1', banker_id: 'banker-b', state: snapB },
      ],
      entries: [
        { key: 'banker-a/sessions', banker_id: 'banker-a', resource: 'sessions', value: { sessions: [{ id: 's-a1', name: 'Banker A Friday', played_on: '2026-11-10', currency: 'USD', status: 'open', revision: '3' }], next: null, nextKnown: true }, updated_at: 500 },
        { key: 'banker-a/players-roster', banker_id: 'banker-a', resource: 'players-roster', value: [{ id: 'p1', display_name: 'Maya' }], updated_at: 500 },
        { key: 'banker-a/player-report:p1', banker_id: 'banker-a', resource: 'player-report:p1', value: { player: { id: 'p1', display_name: 'Maya' } }, updated_at: 500 },
        { key: 'banker-b/sessions', banker_id: 'banker-b', resource: 'sessions', value: { sessions: [{ id: 's-b1', name: 'Banker B Friday', played_on: '2026-11-10', currency: 'USD', status: 'open', revision: '2' }], next: null, nextKnown: true }, updated_at: 500 },
      ],
    });
    const Channel = broadcastHub();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('window', eventWindow(Channel));
    const tab1 = await import('../src/client/data');
    vi.resetModules();
    const tab2 = await import('../src/client/data');

    await tab1.hydrateBankerMirror('banker-a');
    await tab2.hydrateBankerMirror('banker-a');
    expect(tab1.peekSnapshot('banker-a', 's-a1')?.session.name).toBe('Banker A Friday');
    expect(tab1.peekSnapshot('banker-a', 's-b1')).toBeUndefined();
    expect(tab1.peekSnapshot('banker-b', 's-b1')).toBeUndefined();
    expect(tab1.peekReadCache<{ sessions: { name: string }[] }>('banker-a', tab1.SESSIONS_CACHE_KEY)?.sessions[0]?.name).toBe('Banker A Friday');
    expect(tab1.peekReadCache<unknown[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)).toHaveLength(1);
    expect(tab1.peekReadCache<{ player: { display_name: string } }>('banker-a', tab1.playerReportCacheKey('p1'))?.player.display_name).toBe('Maya');
    expect(tab1.peekReadCache('banker-b', tab1.SESSIONS_CACHE_KEY)).toBeUndefined();

    // Identical persisted write skips IndexedDB readwrite transactions.
    const txBeforeNoop = idb.transactions.length;
    const sameSessions = tab1.peekReadCache('banker-a', tab1.SESSIONS_CACHE_KEY);
    expect(tab1.writeReadCache('banker-a', tab1.SESSIONS_CACHE_KEY, sameSessions)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(idb.transactions.length).toBe(txBeforeNoop);

    // Cross-tab broadcast syncs both read cache and snapshot updates to Tab 2.
    expect(tab1.writeReadCache('banker-a', tab1.ROSTER_MINIMAL_CACHE_KEY, [{ id: 'p1', display_name: 'Maya' }])).toBe(true);
    expect(tab2.peekReadCache('banker-a', tab1.ROSTER_MINIMAL_CACHE_KEY)).toEqual([{ id: 'p1', display_name: 'Maya' }]);
    const snapA4 = sessionState('s-a1', 'Banker A Renamed', '4', '2026-11-10T03:00:00.000Z');
    await tab1.storeSnapshot('banker-a', snapA4);
    expect(tab2.peekSnapshot('banker-a', 's-a1')?.session.name).toBe('Banker A Renamed');

    // 401 revocation (clearBankerSnapshots) wipes Banker A snapshots and read cache while preserving drafts and Banker B.
    await tab1.clearBankerSnapshots('banker-a');
    expect(tab1.peekSnapshot('banker-a', 's-a1')).toBeUndefined();
    expect(tab1.peekReadCache('banker-a', tab1.SESSIONS_CACHE_KEY)).toBeUndefined();
    expect(tab2.peekReadCache('banker-a', tab1.SESSIONS_CACHE_KEY)).toBeUndefined();
    expect([...idb.dbs['poker-banker-cache']!.entries!.keys()]).toEqual(['banker-b/sessions']);
    expect([...idb.dbs['poker-banker']!.snapshots!.keys()]).toEqual(['banker-b/s-b1']);
    expect(idb.dbs['poker-banker']!.drafts!.has('banker-a/s-a1/buy_in/p1')).toBe(true);

    // Account change clears memory immediately without deleting Banker B.
    tab1.writeReadCache('banker-a', tab1.SUGGESTIONS_CACHE_KEY, { locations: ['Home'], games: ["Hold'em"] });
    await new Promise(resolve => setTimeout(resolve, 10));
    tab1.blockBankerWork('banker-a');
    expect(tab1.peekReadCache('banker-a', tab1.SUGGESTIONS_CACHE_KEY)).toBeUndefined();

    // Sign-out (clearBankerData) clears Banker A drafts, snapshots, and persisted cache entries while keeping Banker B.
    tab1.resumeBankerWork('banker-a');
    await tab1.hydrateBankerMirror('banker-a');
    tab1.writeReadCache('banker-a', tab1.ROSTER_MINIMAL_CACHE_KEY, [{ id: 'p2', display_name: 'Leo' }]);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(idb.dbs['poker-banker-cache']!.entries!.has('banker-a/roster-minimal')).toBe(true);
    await tab1.clearBankerData('banker-a', tab1.peekBankerWork('banker-a')!);
    expect(tab1.peekReadCache('banker-a', tab1.ROSTER_MINIMAL_CACHE_KEY)).toBeUndefined();
    expect([...idb.dbs['poker-banker-cache']!.entries!.keys()]).toEqual(['banker-b/sessions']);
    expect(idb.dbs['poker-banker']!.drafts!.size).toBe(0);
  });

  // Intent: saved data must never overwrite newer data across fetches, mutations, hydration, and snapshots.
  it('never lets stale fetches, old IDB hydration, older broadcasts, or lower-revision snapshots overwrite newer data', async () => {
    vi.resetModules();
    const oldSnap = sessionState('s1', 'Old Name', '2', '2026-11-10T01:00:00.000Z');
    const newSnap = sessionState('s1', 'New Name', '3', '2026-11-10T02:00:00.000Z');
    const idb = dualIndexedDb({
      snapshots: [{ key: 'banker-a/s1', banker_id: 'banker-a', state: oldSnap }],
      entries: [{ key: 'banker-a/roster-minimal', banker_id: 'banker-a', resource: 'roster-minimal', value: [{ id: 'p1', display_name: 'Old Roster' }], updated_at: 10 }],
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('window', eventWindow());
    const data = await import('../src/client/data');

    // Live write before IDB hydration finishes must not be overwritten by older IDB records.
    data.writeReadCache('banker-a', data.ROSTER_MINIMAL_CACHE_KEY, [{ id: 'p1', display_name: 'Live Roster' }]);
    await data.storeSnapshot('banker-a', newSnap);
    await data.hydrateBankerMirror('banker-a');
    expect(data.peekReadCache('banker-a', data.ROSTER_MINIMAL_CACHE_KEY)).toEqual([{ id: 'p1', display_name: 'Live Roster' }]);
    expect(data.peekSnapshot('banker-a', 's1')?.session.name).toBe('New Name');

    // Out-of-order fetch: Fetch 1 started before Fetch 2 commits, then resolves later -> rejected.
    const fetch1 = data.beginReadCacheFetch('banker-a', data.SESSIONS_CACHE_KEY);
    const fetch2 = data.beginReadCacheFetch('banker-a', data.SESSIONS_CACHE_KEY);
    expect(data.commitReadCacheFetch(fetch2, { sessions: [{ id: 's2', name: 'Newer', played_on: '2026-11-12', currency: 'USD', status: 'open', revision: '2' }], next: null, nextKnown: true })).toBe(true);
    expect(data.commitReadCacheFetch(fetch1, { sessions: [{ id: 's1', name: 'Older', played_on: '2026-11-10', currency: 'USD', status: 'open', revision: '1' }], next: null, nextKnown: true })).toBe(false);
    expect(data.peekReadCache<{ sessions: { name: string }[] }>('banker-a', data.SESSIONS_CACHE_KEY)?.sessions.map(s => s.name)).toEqual(['Newer']);

    // Pre-mutation fetch must not overwrite a local mutation that committed while it was in flight.
    const preMutationFetch = data.beginReadCacheFetch('banker-a', data.ROSTER_MINIMAL_CACHE_KEY);
    data.patchMinimalRosterPlayer('banker-a', { kind: 'upsert', player: { id: 'p2', display_name: 'Zara' } });
    expect(data.commitReadCacheFetch(preMutationFetch, [{ id: 'p1', display_name: 'Live Roster' }])).toBe(false);
    expect(data.peekReadCache<{ display_name: string }[]>('banker-a', data.ROSTER_MINIMAL_CACHE_KEY)?.map(p => p.display_name)).toEqual(['Live Roster', 'Zara']);

    // Background single-session poll must not reject a concurrent focus list fetch, while a local mutation must.
    const focusFetch = data.beginReadCacheFetch('banker-a', data.SESSIONS_CACHE_KEY);
    data.syncSessionStateToCache('banker-a', sessionState('s2', 'Newer', '3', '2026-11-12T04:00:00.000Z'));
    expect(data.commitReadCacheFetch(focusFetch, { sessions: [
      { id: 's3', name: 'Second Device', played_on: '2026-11-13', currency: 'USD', status: 'open', revision: '1' },
      { id: 's2', name: 'Newer', played_on: '2026-11-12', currency: 'USD', status: 'open', revision: '3' },
    ], next: null, nextKnown: true })).toBe(true);
    expect(data.peekReadCache<{ sessions: { name: string }[] }>('banker-a', data.SESSIONS_CACHE_KEY)?.sessions.map(s => s.name)).toEqual(['Second Device', 'Newer']);

    const staleBeforeLocalCreate = data.beginReadCacheFetch('banker-a', data.SESSIONS_CACHE_KEY);
    data.syncSessionStateToCache('banker-a', sessionState('s4', 'Local Created', '1', '2026-11-14T01:00:00.000Z'), { fromMutation: true });
    expect(data.commitReadCacheFetch(staleBeforeLocalCreate, { sessions: [
      { id: 's2', name: 'Newer', played_on: '2026-11-12', currency: 'USD', status: 'open', revision: '3' },
    ], next: null, nextKnown: true })).toBe(false);
    expect(data.peekReadCache<{ sessions: { name: string }[] }>('banker-a', data.SESSIONS_CACHE_KEY)?.sessions.some(s => s.name === 'Local Created')).toBe(true);

    // Stale lower-revision SessionState cannot overwrite a higher revision in sessions or open-sessions caches.
    data.writeReadCache('banker-a', data.OPEN_SESSIONS_CACHE_KEY, [{ id: 's1', name: 'New Name', played_on: '2026-11-10', currency: 'USD', status: 'open', revision: '3' }]);
    data.syncSessionStateToCache('banker-a', oldSnap);
    expect(data.peekReadCache<{ name: string; revision: string }[]>('banker-a', data.OPEN_SESSIONS_CACHE_KEY)).toEqual([
      { id: 's1', name: 'New Name', played_on: '2026-11-10', currency: 'USD', status: 'open', revision: '3' },
    ]);

    // Closing or deleting removes from open-sessions / sessions caches.
    const closedSnap = sessionState('s1', 'New Name', '4', '2026-11-10T03:00:00.000Z', { status: 'closed' });
    data.syncSessionStateToCache('banker-a', closedSnap);
    expect(data.peekReadCache('banker-a', data.OPEN_SESSIONS_CACHE_KEY)).toEqual([]);

    // In-flight cache clear aborts if resumeBankerWork starts a newer sign-in for that banker.
    data.writeReadCache('banker-a', data.SUGGESTIONS_CACHE_KEY, { locations: ['Club'], games: ['PLO'] });
    await new Promise(resolve => setTimeout(resolve, 10));
    idb.holdNextCacheClear();
    const clearing = data.clearBankerReadCache('banker-a');
    await new Promise(resolve => setTimeout(resolve, 10));
    data.resumeBankerWork('banker-a');
    idb.releaseCacheClear();
    await clearing;
    expect(idb.dbs['poker-banker-cache']!.entries!.has('banker-a/suggestions')).toBe(true);
  });

  // Intent: Players roster and Player Report reuse the shared banker cache, renames patch cached rosters,
  // reports, and session snapshots immediately across tabs without faking revision, and stale fetches never roll back.
  it('patches Players roster, Player Report, and session snapshots immediately on rename/delete/restore and prefetches players-roster', async () => {
    vi.resetModules();
    const seatedSnap = deriveSession({
      id: 's-open', name: 'Saturday game', played_on: '2026-11-10', currency: 'USD', status: 'open', location: null, game: null,
      big_blind_minor: null, started_at: null, ended_at: null, closed_balanced: null, closed_at: null,
      share_token: null, deleted_at: null, created_at: '', updated_at: '',
    }, '5', [{ id: 'p1', display_name: 'Maya' }, { id: 'p2', display_name: 'Leo' }], [], [], '2026-11-10T02:00:00.000Z');
    const removedSnap = deriveSession({
      id: 's-other', name: 'Friday game', played_on: '2026-11-09', currency: 'USD', status: 'open', location: null, game: null,
      big_blind_minor: null, started_at: null, ended_at: null, closed_balanced: null, closed_at: null,
      share_token: null, deleted_at: null, created_at: '', updated_at: '',
    }, '2', [{ id: 'p2', display_name: 'Leo' }], [], [], '2026-11-09T02:00:00.000Z', [{ id: 'p1', display_name: 'Maya', removed_at: '2026-11-09T01:30:00.000Z' }]);
    const reportP1 = {
      player: { id: 'p1', display_name: 'Maya' },
      cumulative: [{ currency: 'USD', result_minor: '4000' }],
      outstanding: [{ currency: 'USD', owed_to_banker_minor: '10000', owed_by_banker_minor: '0' }],
      sessions: [],
    };
    const idb = dualIndexedDb({
      snapshots: [
        { key: 'banker-a/s-open', banker_id: 'banker-a', state: seatedSnap },
        { key: 'banker-a/s-other', banker_id: 'banker-a', state: removedSnap },
      ],
      entries: [
        { key: 'banker-a/roster-minimal', banker_id: 'banker-a', resource: 'roster-minimal', value: [{ id: 'p2', display_name: 'Leo' }, { id: 'p1', display_name: 'Maya' }], updated_at: 100 },
        { key: 'banker-a/players-roster', banker_id: 'banker-a', resource: 'players-roster', value: [
          { id: 'p2', display_name: 'Leo', cumulative: [], outstanding: [] },
          { id: 'p1', display_name: 'Maya', cumulative: reportP1.cumulative, outstanding: reportP1.outstanding },
        ], updated_at: 100 },
        { key: 'banker-a/player-report:p1', banker_id: 'banker-a', resource: 'player-report:p1', value: reportP1, updated_at: 100 },
      ],
    });
    const Channel = broadcastHub();
    const win1 = eventWindow(Channel);
    const renamedEvents: { bankerId: string; player: { id: string; display_name: string }; remote: boolean }[] = [];
    win1.addEventListener('pb-player-renamed', event => {
      renamedEvents.push((event as CustomEvent).detail);
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('window', win1);
    const tab1 = await import('../src/client/data');
    vi.resetModules();
    const tab2 = await import('../src/client/data');

    await tab1.hydrateBankerMirror('banker-a');
    await tab2.hydrateBankerMirror('banker-a');

    const staleRosterFetch = tab1.beginReadCacheFetch('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY);
    const staleReportFetch = tab1.beginReadCacheFetch('banker-a', tab1.playerReportCacheKey('p1'));

    await tab1.patchRenamedPlayer('banker-a', { id: 'p1', display_name: 'Avery' });

    // Preserve the original session revision so the next ?since= poll adopts the server's bumped revision and event.
    expect(renamedEvents).toEqual([
      { bankerId: 'banker-a', player: { id: 'p1', display_name: 'Avery' }, remote: false },
      { bankerId: 'banker-a', player: { id: 'p1', display_name: 'Avery' }, remote: true },
    ]);
    expect(tab1.peekReadCache<{ display_name: string }[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)?.map(p => p.display_name)).toEqual(['Avery', 'Leo']);
    expect(tab2.peekReadCache<{ display_name: string }[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)?.map(p => p.display_name)).toEqual(['Avery', 'Leo']);
    expect(tab1.peekReadCache<{ player: { display_name: string } }>('banker-a', tab1.playerReportCacheKey('p1'))?.player.display_name).toBe('Avery');
    expect(tab2.peekReadCache<{ player: { display_name: string } }>('banker-a', tab1.playerReportCacheKey('p1'))?.player.display_name).toBe('Avery');
    expect(tab1.peekSnapshot('banker-a', 's-open')?.players.find(p => p.id === 'p1')?.display_name).toBe('Avery');
    expect(tab1.peekSnapshot('banker-a', 's-open')?.revision).toBe('5');
    expect(tab1.peekSnapshot('banker-a', 's-other')?.removed_players?.find(p => p.id === 'p1')?.display_name).toBe('Avery');
    expect(tab2.peekSnapshot('banker-a', 's-open')?.players.find(p => p.id === 'p1')?.display_name).toBe('Avery');
    const persistedOpen = idb.dbs['poker-banker']!.snapshots!.get('banker-a/s-open')?.state as { players: { id: string; display_name: string }[]; revision: string };
    expect(persistedOpen.players.find(p => p.id === 'p1')?.display_name).toBe('Avery');
    expect(persistedOpen.revision).toBe('5');

    expect(tab1.commitReadCacheFetch(staleRosterFetch, [{ id: 'p1', display_name: 'Maya', cumulative: [], outstanding: [] }])).toBe(false);
    expect(tab1.commitReadCacheFetch(staleReportFetch, reportP1)).toBe(false);

    const preMutationRoster = tab1.beginReadCacheFetch('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY);
    const preMutationReport = tab1.beginReadCacheFetch('banker-a', tab1.playerReportCacheKey('p1'));
    const nextSnap = deriveSession(seatedSnap.session, '6', [{ id: 'p1', display_name: 'Avery' }, { id: 'p2', display_name: 'Leo' }, { id: 'p3', display_name: 'Nora' }], [], [], '2026-11-10T02:05:00.000Z');
    tab1.syncSessionStateToCache('banker-a', nextSnap, { fromMutation: true });
    expect(tab1.peekReadCache<{ display_name: string }[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)?.map(p => p.display_name)).toEqual(['Avery', 'Leo', 'Nora']);
    expect(tab1.commitReadCacheFetch(preMutationRoster, [{ id: 'p1', display_name: 'Avery', cumulative: [], outstanding: [] }])).toBe(false);
    expect(tab1.commitReadCacheFetch(preMutationReport, { ...reportP1, player: { id: 'p1', display_name: 'Avery' } })).toBe(false);

    tab1.patchPlayersCacheOnDelete('banker-a', 'p1');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(tab1.peekReadCache<{ id: string }[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)?.map(p => p.id)).toEqual(['p2', 'p3']);
    expect(tab1.peekReadCache('banker-a', tab1.playerReportCacheKey('p1'))).toBeUndefined();
    expect(tab2.peekReadCache('banker-a', tab1.playerReportCacheKey('p1'))).toBeUndefined();
    expect(idb.dbs['poker-banker-cache']!.entries!.has('banker-a/player-report:p1')).toBe(false);

    tab1.patchPlayersCacheOnRestore('banker-a', { id: 'p1', display_name: 'Avery' });
    expect(tab1.peekReadCache<{ display_name: string }[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)?.map(p => p.display_name)).toEqual(['Avery', 'Leo', 'Nora']);

    await tab1.prefetchBankerCaches('banker-a', {
      bankerId: 'banker-a',
      isCurrent: () => true,
      async api<T>(path: string): Promise<T> {
        if (path === '/api/sessions?q=') return { sessions: [], next: null } as T;
        if (path === '/api/sessions?status=open') return { sessions: [], next: null } as T;
        if (path === '/api/players?minimal=1') return { players: [{ id: 'p2', display_name: 'Leo' }] } as T;
        if (path === '/api/players?q=') return { players: [{ id: 'p2', display_name: 'Leo', cumulative: [{ currency: 'USD', result_minor: '500' }], outstanding: [] }] } as T;
        if (path === '/api/suggestions') return { locations: [], games: [] } as T;
        throw new Error(`Unexpected path ${path}`);
      },
    }, { force: true });
    expect(tab1.peekReadCache<{ id: string; cumulative: { result_minor: string }[] }[]>('banker-a', tab1.PLAYERS_ROSTER_CACHE_KEY)).toEqual([
      { id: 'p2', display_name: 'Leo', cumulative: [{ currency: 'USD', result_minor: '500' }], outstanding: [] },
    ]);
  });

  // Intent: zero-balance outstanding currency rows from GET /api/players?q= normalize to [] so post-reload prefetch
  // matches players seeded by syncSessionStateToCache and skips spurious poker-banker-cache readwrite transactions.
  it('omits zero-balance outstanding rows when normalizing players-roster so unchanged prefetch skips IndexedDB writes', async () => {
    vi.resetModules();
    const idb = dualIndexedDb({
      entries: [
        { key: 'banker-a/sessions', banker_id: 'banker-a', resource: 'sessions', value: { sessions: [], next: null, nextKnown: true }, updated_at: 100 },
        { key: 'banker-a/open-sessions', banker_id: 'banker-a', resource: 'open-sessions', value: [], updated_at: 100 },
        { key: 'banker-a/roster-minimal', banker_id: 'banker-a', resource: 'roster-minimal', value: [{ id: 'p1', display_name: 'Maya' }], updated_at: 100 },
        {
          key: 'banker-a/players-roster',
          banker_id: 'banker-a',
          resource: 'players-roster',
          value: [{ id: 'p1', display_name: 'Maya', cumulative: [], outstanding: [] }],
          updated_at: 100,
        },
        { key: 'banker-a/suggestions', banker_id: 'banker-a', resource: 'suggestions', value: { locations: [], games: [] }, updated_at: 100 },
      ],
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('window', eventWindow());
    const data = await import('../src/client/data');
    await data.hydrateBankerMirror('banker-a');

    expect(data.normalizeRosterPlayers([
      {
        id: 'p1',
        display_name: 'Maya',
        cumulative: [{ currency: 'USD', result_minor: '0' }],
        outstanding: [
          { currency: 'EUR', owed_to_banker_minor: '0', owed_by_banker_minor: '0' },
          { currency: 'USD', owed_to_banker_minor: '5000', owed_by_banker_minor: '0' },
        ],
      },
    ])).toEqual([
      {
        id: 'p1',
        display_name: 'Maya',
        cumulative: [{ currency: 'USD', result_minor: '0' }],
        outstanding: [{ currency: 'USD', owed_to_banker_minor: '5000', owed_by_banker_minor: '0' }],
      },
    ]);

    const txBeforePrefetch = idb.transactions.length;
    await data.prefetchBankerCaches('banker-a', {
      bankerId: 'banker-a',
      isCurrent: () => true,
      async api<T>(path: string): Promise<T> {
        if (path === '/api/sessions?q=') return { sessions: [], next: null } as T;
        if (path === '/api/sessions?status=open') return { sessions: [], next: null } as T;
        if (path === '/api/players?minimal=1') return { players: [{ id: 'p1', display_name: 'Maya' }] } as T;
        if (path === '/api/players?q=') {
          return {
            players: [{
              id: 'p1',
              display_name: 'Maya',
              cumulative: [],
              outstanding: [{ currency: 'USD', owed_to_banker_minor: '0', owed_by_banker_minor: '0' }],
            }],
          } as T;
        }
        if (path === '/api/suggestions') return { locations: [], games: [] } as T;
        throw new Error(`Unexpected path ${path}`);
      },
    }, { force: true });
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(idb.transactions.slice(txBeforePrefetch)).toEqual([]);
  });

  // Intent: warm-reload bootstrap storeSnapshot skips redundant poker-banker snapshots readwrite transactions
  // when the hydrated snapshot already has the same revision and any running timer is still fresh, while still
  // persisting revision advances, stale running timers, deletion changes, and unpersisted snapshots.
  it('skips redundant same-revision bootstrap storeSnapshot writes while still persisting real changes', async () => {
    vi.resetModules();
    const base = sessionState('s1', 'Friday night', '3', '2026-11-10T01:00:00.000Z', { started_at: '2026-11-10T00:30:00.000Z' });
    const idb = dualIndexedDb({
      snapshots: [{ key: 'banker-a/s1', banker_id: 'banker-a', state: base }],
    });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('window', eventWindow());
    const data = await import('../src/client/data');
    await data.hydrateBankerMirror('banker-a');
    idb.transactions.length = 0;

    const sameRevFresh = sessionState('s1', 'Friday night', '3', '2026-11-10T01:00:10.000Z', { started_at: '2026-11-10T00:30:00.000Z' });
    await data.storeSnapshot('banker-a', sameRevFresh, { skipSameRevisionWithinMs: 60_000 });
    expect(idb.transactions).toEqual([]);
    expect(data.peekSnapshot('banker-a', 's1')?.server_now).toBe('2026-11-10T01:00:10.000Z');

    const olderRev = sessionState('s1', 'Friday night', '2', '2026-11-10T00:50:00.000Z', { started_at: '2026-11-10T00:30:00.000Z' });
    await data.storeSnapshot('banker-a', olderRev, { skipSameRevisionWithinMs: 60_000 });
    expect(idb.transactions).toEqual([]);

    const staleTimer = sessionState('s1', 'Friday night', '3', '2026-11-10T01:01:05.000Z', { started_at: '2026-11-10T00:30:00.000Z' });
    await data.storeSnapshot('banker-a', staleTimer, { skipSameRevisionWithinMs: 60_000 });
    expect(idb.transactions).toEqual([{ db: 'poker-banker', stores: ['snapshots'], mode: 'readwrite' }]);
    idb.transactions.length = 0;

    const newerRev = sessionState('s1', 'Friday night', '4', '2026-11-10T01:01:06.000Z', { started_at: '2026-11-10T00:30:00.000Z' });
    await data.storeSnapshot('banker-a', newerRev, { skipSameRevisionWithinMs: 60_000 });
    expect(idb.transactions).toEqual([{ db: 'poker-banker', stores: ['snapshots'], mode: 'readwrite' }]);
    expect((idb.dbs['poker-banker']!.snapshots!.get('banker-a/s1')?.state as { revision: string }).revision).toBe('4');
    idb.transactions.length = 0;

    const closed = sessionState('s2', 'Closed night', '5', '2026-11-10T01:00:00.000Z', { status: 'closed', ended_at: '2026-11-10T00:55:00.000Z' });
    await data.storeSnapshot('banker-a', closed, { skipSameRevisionWithinMs: 60_000 });
    expect(idb.transactions).toEqual([{ db: 'poker-banker', stores: ['snapshots'], mode: 'readwrite' }]);
    idb.transactions.length = 0;
    const closedLater = sessionState('s2', 'Closed night', '5', '2026-11-10T05:00:00.000Z', { status: 'closed', ended_at: '2026-11-10T00:55:00.000Z' });
    await data.storeSnapshot('banker-a', closedLater, { skipSameRevisionWithinMs: 60_000 });
    expect(idb.transactions).toEqual([]);
  });
});
