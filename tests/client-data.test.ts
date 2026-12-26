import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEntryClock, submittedAt } from '../src/client/clock';
import { ApiError, api, bankerClient, discoverAccount, isProvenNotApplied, newerSnapshot } from '../src/client/data';
import { deriveSession, type SessionSettings } from '../src/domain/session';

const settings: SessionSettings = {
  id: 's', name: 'Game', played_on: '2026-11-10', currency: 'USD', status: 'open', location: null, game: null,
  big_blind_minor: null, started_at: '2026-11-10T00:00:00.000Z', ended_at: null,
  closed_balanced: null, closed_at: null, share_token: null, deleted_at: null, created_at: '', updated_at: '',
};
const client = bankerClient('client-owner');
const snapshot = (revision: string, time: string) => deriveSession(settings, revision, [], [], [], time);
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); resetEntryClock(); });

it('retains the fresher server clock when a lost-response replay has the same revision', () => {
  const initial = snapshot('3', '2026-11-10T01:00:00.000Z');
  const polled = snapshot('3', '2026-11-10T02:00:00.000Z');
  expect(newerSnapshot(polled, initial)).toBe(polled);
  expect(newerSnapshot(initial, polled)).toBe(polled);
  expect(newerSnapshot(polled, initial).timing.elapsed_ms).toBe('7200000');
});
it('prefers a newer ledger revision even if the older revision has a later clock', () => {
  const initial = snapshot('3', '2026-11-10T02:00:00.000Z');
  const updated = snapshot('4', '2026-11-10T01:00:00.000Z');
  expect(newerSnapshot(initial, updated)).toBe(updated);
  expect(newerSnapshot(updated, initial)).toBe(updated);
});
describe('HTTP boundaries', () => {
  it('keeps the timeout active through a stalled JSON response body', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        init.signal!.addEventListener('abort', () => controller.error(new DOMException('Request timed out', 'AbortError')));
      } });
      return new Response(stream, { headers: { 'Content-Type': 'application/json', 'X-PB-Banker-ID': 'client-owner' } });
    }));
    const pending = client.api('/api/sessions');
    const failure = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(15000);
    await failure;
  });
  it('preserves API error status and message and accepts unchanged polling', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'session_closed', message: 'Reopen this session before writing' } }), { status: 409, headers: { 'X-PB-Banker-ID': 'client-owner' } })));
    await expect(client.api('/api/sessions/s/entries', 'POST', {})).rejects.toMatchObject({ status: 409, code: 'session_closed', message: 'Reopen this session before writing' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 304, headers: { 'X-PB-Banker-ID': 'client-owner' } })));
    expect(await client.pollSession('/api/sessions/s', '3')).toBeUndefined();
  });
  it('forwards an external abort signal to an in-flight request', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    const controller = new AbortController();
    const pending = client.api('/api/sessions', 'GET', undefined, controller.signal);
    const failure = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await failure;
  });
  it('releases an external abort listener after the request settles', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ sessions: [] }), { headers: { 'Content-Type': 'application/json', 'X-PB-Banker-ID': 'client-owner' } })));
    const listeners = new Set<() => void>();
    const signal = {
      aborted: false,
      addEventListener: (_type: string, listener: () => void) => { listeners.add(listener); },
      removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
    } as unknown as AbortSignal;
    await client.api('/api/sessions', 'GET', undefined, signal);
    expect(listeners.size).toBe(0);
  });
  it('calibrates the entry clock from bootstrap session payloads on /api/auth/me and /api/auth/login', async () => {
    const serverNow = '2026-11-10T18:00:00.000Z';
    vi.useFakeTimers({ now: Date.parse(serverNow), toFake: ['Date', 'performance'] });
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const initial = snapshot('1', serverNow);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ banker: { id: 'client-owner', username: 'justin' }, sessions: [], initial_session: initial })));
    await discoverAccount({ bootstrap: true, session: 's' });
    expect(submittedAt()).toBe(serverNow);
    resetEntryClock();
    expect(submittedAt()).toBeNull();
    await api('/api/auth/login', 'POST', { username: 'justin', password: 'secret', bootstrap: true, session: 's' });
    expect(submittedAt()).toBe(serverNow);
  });
  it('leaves the entry clock uncalibrated after idempotent mutation replies or empty bootstrap payloads', async () => {
    const serverNow = '2026-11-10T18:00:00.000Z';
    vi.useFakeTimers({ now: Date.parse(serverNow), toFake: ['Date', 'performance'] });
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const initial = snapshot('2', serverNow);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(initial), { headers: { 'Content-Type': 'application/json', 'X-PB-Banker-ID': 'client-owner' } })));
    await client.api('/api/sessions/s/entries', 'POST', { op_id: 'op-1' });
    expect(submittedAt()).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ banker: { id: 'client-owner', username: 'justin' }, sessions: [], initial_session: null })));
    await discoverAccount({ bootstrap: true });
    expect(submittedAt()).toBeNull();
  });
  it('calibrates from live X-PB-Server-Now on 2xx mutation replies without trusting stale replay bodies or invalid headers', async () => {
    const staleBodyTime = '2026-11-10T17:00:00.000Z';
    const liveHeaderTime = '2026-11-10T18:00:00.000Z';
    vi.useFakeTimers({ now: Date.parse(liveHeaderTime), toFake: ['Date', 'performance'] });
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const replayed = snapshot('1', staleBodyTime);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(replayed), {
      headers: { 'Content-Type': 'application/json', 'X-PB-Banker-ID': 'client-owner', 'X-PB-Server-Now': liveHeaderTime },
    })));
    await client.api('/api/sessions', 'POST', { op_id: 'op-replay' });
    expect(submittedAt()).toBe(liveHeaderTime);

    resetEntryClock();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
      status: 304,
      headers: { 'X-PB-Banker-ID': 'client-owner', 'X-PB-Server-Now': liveHeaderTime },
    })));
    expect(await client.pollSession('/api/sessions/s', '1')).toBeUndefined();
    expect(submittedAt()).toBeNull();

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(snapshot('1', liveHeaderTime)), {
      headers: { 'Content-Type': 'application/json', 'X-PB-Banker-ID': 'client-owner', 'X-PB-Server-Now': 'not-a-timestamp' },
    })));
    await client.api('/api/sessions/s', 'GET');
    expect(submittedAt()).toBe(liveHeaderTime);
  });
});

describe('confirmed mutation rejection policy', () => {
  it.each([
    [400, 'invalid_request'], [400, 'outside_timer_bounds'], [404, 'not_found'],
    [409, 'already_seated'], [409, 'session_closed'], [409, 'already_voided'],
    [409, 'revision_mismatch'], [409, 'entries_outside_timing'], [422, 'invalid_player'],
  ])('settles an explicit %i %s rejection even after a lost reply', (status, code) => {
    expect(isProvenNotApplied(new ApiError('Rejected', status, code))).toBe(true);
  });
  it.each([
    [401, 'unauthorized'], [403, 'invalid_origin'], [408, 'request_timeout'],
    [415, 'json_required'], [429, 'auth_locked'], [409, 'idempotency_mismatch'], [409, 'account_changed'],
    [400, 'request_failed'], [409, 'request_failed'], [404, ''], [409, '   '],
    [500, 'internal_error'], [502, 'bad_gateway'], [503, 'unavailable'],
  ])('keeps %i %s uncertain when it cannot settle a previous attempt', (status, code) => {
    expect(isProvenNotApplied(new ApiError('Unconfirmed', status, code))).toBe(false);
  });
  it.each([new TypeError('Connection lost'), new DOMException('Timed out', 'AbortError'), { status: 409, code: 'already_seated' }])('keeps transport and unverified errors uncertain: %s', problem => {
    expect(isProvenNotApplied(problem)).toBe(false);
  });
  it('does not mistake an HTTP error without an API code for confirmed nonapplication', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Gateway refused this request' } }), { status: 409, headers: { 'X-PB-Banker-ID': 'client-owner' } })));
    let problem: unknown;
    try { await client.api('/api/sessions/s/players', 'POST', {}); } catch (error) { problem = error; }
    expect(problem).toBeInstanceOf(ApiError);
    expect(isProvenNotApplied(problem)).toBe(false);
  });
});

it.each([null, 409, {}, ['already_seated']])('does not accept a malformed API error code as delivery proof: %s', async code => {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code, message: 'Unverified failure' } }), { status: 409, headers: { 'X-PB-Banker-ID': 'client-owner' } })));
  let problem: unknown;
  try { await client.api('/api/sessions/s/players', 'POST', {}); } catch (error) { problem = error; }
  expect(isProvenNotApplied(problem)).toBe(false);
});

function outboxStorage() {
  const modes: IDBTransactionMode[] = [];
  const request = (result: unknown) => {
    const value: { result?: unknown; error?: DOMException; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = { result };
    queueMicrotask(() => value.onsuccess?.());
    return value;
  };
  const db: Record<string, any> = {
    transaction(_names: string | string[], mode: IDBTransactionMode = 'readonly') {
      modes.push(mode);
      const tx: Record<string, any> = {
        error: undefined as DOMException | undefined,
        oncomplete: undefined as (() => void) | undefined,
        onabort: undefined as (() => void) | undefined,
        onerror: undefined as (() => void) | undefined,
        abort() { tx.onabort?.(); },
        objectStore() {
          return {
            getAll: () => request([]),
            get: () => request(undefined),
            put: () => request(undefined),
            add: () => request(undefined),
            delete: () => request(undefined),
          };
        },
      };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
  const factory = {
    open() {
      const opening: Record<string, any> = { result: db };
      queueMicrotask(() => opening.onsuccess?.());
      return opening;
    },
  };
  return { modes, factory };
}

function dataWindow() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    setTimeout,
    clearTimeout,
    addEventListener(type: string, listener: () => void) {
      let current = listeners.get(type);
      if (!current) listeners.set(type, current = new Set());
      current.add(listener);
    },
    removeEventListener(type: string, listener: () => void) { listeners.get(type)?.delete(listener); },
    dispatchEvent(event: Event) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) listener();
      return true;
    },
  };
}

describe('outbox sync scheduling', () => {
  it('claims before reading the outbox while still notifying on mount and pb-data until stopped', async () => {
    vi.resetModules();
    const storage = outboxStorage();
    vi.stubGlobal('indexedDB', storage.factory);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', dataWindow());
    const data = await import('../src/client/data');
    const onChange = vi.fn(() => { void data.listOutbox('banker'); });
    const stop = data.syncOutbox('banker', () => {}, onChange);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(storage.modes[0]).toBe('readwrite');
    expect(storage.modes).toContain('readonly');
    const afterMount = storage.modes.length;
    window.dispatchEvent(new Event('pb-data'));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(storage.modes[afterMount]).toBe('readwrite');
    const afterEvent = storage.modes.length;
    data.invalidateBankerWork('banker');
    window.dispatchEvent(new Event('pb-data'));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(storage.modes.length).toBe(afterEvent);
    stop();
    window.dispatchEvent(new Event('pb-data'));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

function memoryLocalStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
    },
  };
}

function multiStoreIndexedDb(seed: {
  drafts?: Record<string, unknown>[];
  outbox?: Record<string, unknown>[];
  snapshots?: Record<string, unknown>[];
}) {
  const stores = {
    drafts: new Map((seed.drafts ?? []).map(row => [String(row.key), row])),
    outbox: new Map((seed.outbox ?? []).map(row => [String(row.op_id), row])),
    snapshots: new Map((seed.snapshots ?? []).map(row => [String(row.key), row])),
  };
  let releaseGetAll: (() => void) | undefined;
  let holdGetAll = false;
  const openedStores: string[] = [];
  const makeRequest = <T>(result: T) => {
    const reqObj: { result?: T; error?: DOMException; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = { result };
    queueMicrotask(() => reqObj.onsuccess?.());
    return reqObj;
  };
  const db: Record<string, any> = {
    transaction(names: string | string[]) {
      const list = Array.isArray(names) ? names : [names];
      openedStores.push(...list);
      let aborted = false;
      let held = false;
      let pending: ReturnType<typeof setTimeout> | undefined;
      const scheduleComplete = () => {
        if (pending) clearTimeout(pending);
        if (held || aborted) return;
        pending = setTimeout(() => {
          pending = undefined;
          if (!held && !aborted) tx.oncomplete?.();
        }, 0);
      };
      const tx: Record<string, any> = {
        error: undefined as DOMException | undefined,
        oncomplete: undefined as (() => void) | undefined,
        onabort: undefined as (() => void) | undefined,
        onerror: undefined as (() => void) | undefined,
        abort() {
          aborted = true;
          if (pending) clearTimeout(pending);
          tx.onabort?.();
        },
        objectStore(name: keyof typeof stores) {
          const map = stores[name];
          return {
            getAll: () => {
              const shouldHold = holdGetAll && name === 'snapshots';
              holdGetAll = false;
              const reqObj: { result?: unknown[]; error?: DOMException; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = { result: [...map.values()].map(value => structuredClone(value)) };
              if (shouldHold) {
                held = true;
                if (pending) clearTimeout(pending);
                releaseGetAll = () => {
                  held = false;
                  reqObj.onsuccess?.();
                  scheduleComplete();
                };
              } else {
                queueMicrotask(() => reqObj.onsuccess?.());
                scheduleComplete();
              }
              return reqObj;
            },
            get: (key: string) => {
              const value = map.get(key);
              const reqObj = makeRequest(value === undefined ? undefined : structuredClone(value));
              scheduleComplete();
              return reqObj;
            },
            put: (value: Record<string, unknown>) => {
              const id = name === 'outbox' ? String(value.op_id) : String(value.key);
              map.set(id, structuredClone(value));
              const reqObj = makeRequest(undefined);
              scheduleComplete();
              return reqObj;
            },
            delete: (key: string) => {
              map.delete(key);
              const reqObj = makeRequest(undefined);
              scheduleComplete();
              return reqObj;
            },
          };
        },
      };
      return tx;
    },
  };
  const factory = {
    open() {
      const opening: Record<string, any> = { result: db };
      queueMicrotask(() => opening.onsuccess?.());
      return opening;
    },
  };
  return {
    stores,
    openedStores,
    factory,
    holdNextSnapshotGetAll() { holdGetAll = true; },
    releaseSnapshotGetAll() {
      const cb = releaseGetAll;
      releaseGetAll = undefined;
      cb?.();
    },
  };
}

describe('revocation storage cleanup', () => {
  it('reads stored banker id and clears only the revoked banker keys without clobbering another banker', async () => {
    vi.resetModules();
    const { map, storage } = memoryLocalStorage({
      'pb-banker': JSON.stringify({ id: 'banker-a', username: 'alice' }),
      'pb-session-banker-a': 'sess-a',
      'pb-display-banker-a': 'hourly',
      'pb-ask-banker-a': '1',
      'pb-display': 'hourly',
      'pb-pending-codes': 'banker-a/account/recovery-codes/',
      'pb-session-banker-b': 'sess-b',
      'pb-display-banker-b': 'blinds',
      'pb-ask-banker-b': '1',
    });
    vi.stubGlobal('localStorage', storage);
    const data = await import('../src/client/data');
    expect(data.storedBankerId()).toBe('banker-a');
    expect(data.storedAskAllowed('banker-a')).toBe(true);
    expect(data.storedAskAllowed('banker-b')).toBe(true);
    expect(data.storedAskAllowed('banker-c')).toBe(false);

    data.clearStoredBanker('banker-a');
    expect([...map.keys()].sort()).toEqual(['pb-ask-banker-b', 'pb-display-banker-b', 'pb-session-banker-b']);
    expect(data.storedBankerId()).toBeUndefined();
    expect(data.storedAskAllowed('banker-a')).toBe(false);
    expect(data.storedAskAllowed('banker-b')).toBe(true);

    data.saveAskAllowed('banker-b', false);
    expect(map.has('pb-ask-banker-b')).toBe(false);
    data.saveAskAllowed('banker-b', true);
    expect(map.get('pb-ask-banker-b')).toBe('1');
  });

  // Intent (instant Ask and stable navigation): Ask history stays strictly in memory per banker epoch (never localStorage) and clears on reset or account block.
  it('keeps Ask history in RAM per banker epoch, deduplicates prefetch, and clears on mirror reset or block', async () => {
    vi.resetModules();
    const { map, storage } = memoryLocalStorage();
    const dispatched: string[] = [];
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      setTimeout, clearTimeout,
      addEventListener() {}, removeEventListener() {},
      dispatchEvent(event: Event) { dispatched.push(event.type); return true; },
    });
    let resolveFetch!: (res: Response) => void;
    const fetchSpy = vi.fn(() => new Promise<Response>(resolve => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchSpy);

    const data = await import('../src/client/data');
    const sample = [{ id: 'm1', role: 'user' as const, content: 'Who owes?', meta: {}, created_at: '2026-12-26T00:00:00.000Z' }];
    data.seedAskHistory('banker-a', sample);
    expect(data.peekAskHistory('banker-a')?.messages).toEqual(sample);
    expect(data.peekAskHistory('banker-b')).toBeUndefined();
    expect([...map.keys()]).toEqual([]);
    expect(dispatched).toContain('pb-ask-history');

    data.clearBankerMirror('banker-a');
    expect(data.peekAskHistory('banker-a')).toBeUndefined();

    const clientA = data.bankerClient('banker-a');
    const first = data.prefetchAskHistory(clientA);
    const second = data.prefetchAskHistory(clientA);
    expect(first).toBe(second);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    resolveFetch(Response.json({ messages: sample }, { headers: { 'X-PB-Banker-ID': 'banker-a' } }));
    expect(await first).toEqual(sample);
    expect(data.peekAskHistory('banker-a')?.messages).toEqual(sample);

    data.blockBankerWork('banker-a');
    expect(data.peekAskHistory('banker-a')).toBeUndefined();
    expect([...map.keys()]).toEqual([]);
  });

  it('preserves a newer banker identity when a stale tab clears an older revoked banker, and removes corrupt pb-banker JSON', async () => {
    vi.resetModules();
    const { map, storage } = memoryLocalStorage({
      'pb-banker': JSON.stringify({ id: 'banker-b', username: 'bob' }),
      'pb-session-banker-a': 'sess-a',
      'pb-display-banker-a': 'hourly',
      'pb-display': 'hourly',
      'pb-pending-codes': 'banker-b/account/recovery-codes/',
    });
    vi.stubGlobal('localStorage', storage);
    const data = await import('../src/client/data');

    data.clearStoredBanker('banker-a');
    expect(JSON.parse(map.get('pb-banker')!).id).toBe('banker-b');
    expect(map.get('pb-pending-codes')).toBe('banker-b/account/recovery-codes/');
    expect(map.get('pb-display')).toBe('hourly');
    expect(map.has('pb-session-banker-a')).toBe(false);
    expect(map.has('pb-display-banker-a')).toBe(false);

    map.set('pb-banker', '{not-json');
    expect(data.storedBankerId()).toBeUndefined();
    data.clearStoredBanker(undefined);
    expect(map.has('pb-banker')).toBe(false);
    expect(map.has('pb-display')).toBe(false);
  });

  it('clears only the revoked banker snapshots while preserving drafts, outbox, and other bankers snapshots', async () => {
    vi.resetModules();
    const idb = multiStoreIndexedDb({
      drafts: [{ key: 'banker-a/s1/buy_in/p1', banker_id: 'banker-a', value: { amount: '42.' } }],
      outbox: [{ op_id: 'op-1', banker_id: 'banker-a', session_id: 's1' }],
      snapshots: [
        { key: 'banker-a/s1', banker_id: 'banker-a', state: snapshot('1', '2026-11-10T01:00:00.000Z') },
        { key: 'banker-a/s2', state: snapshot('2', '2026-11-10T02:00:00.000Z') },
        { key: 'banker-b/s3', banker_id: 'banker-b', state: snapshot('1', '2026-11-10T01:00:00.000Z') },
      ],
    });
    vi.stubGlobal('indexedDB', idb.factory);
    const data = await import('../src/client/data');

    await data.clearBankerSnapshots('banker-a');
    expect(idb.openedStores).toEqual(['snapshots']);
    expect([...idb.stores.snapshots.keys()]).toEqual(['banker-b/s3']);
    expect([...idb.stores.drafts.keys()]).toEqual(['banker-a/s1/buy_in/p1']);
    expect([...idb.stores.outbox.keys()]).toEqual(['op-1']);
  });

  it('aborts an in-flight snapshot clear when resumeBankerWork starts a newer sign-in for that banker', async () => {
    vi.resetModules();
    const idb = multiStoreIndexedDb({
      snapshots: [{ key: 'banker-a/s1', banker_id: 'banker-a', state: snapshot('1', '2026-11-10T01:00:00.000Z') }],
    });
    vi.stubGlobal('indexedDB', idb.factory);
    const data = await import('../src/client/data');

    idb.holdNextSnapshotGetAll();
    const clearing = data.clearBankerSnapshots('banker-a');
    await new Promise(resolve => setTimeout(resolve, 10));
    data.resumeBankerWork('banker-a');
    idb.releaseSnapshotGetAll();
    await clearing;
    expect([...idb.stores.snapshots.keys()]).toEqual(['banker-a/s1']);
  });

  it('dispatches pb-unauthorized only on headerless 401 responses, never on owned 401 credential checks', async () => {
    vi.resetModules();
    const events: string[] = [];
    const win = {
      setTimeout,
      clearTimeout,
      dispatchEvent(event: Event) {
        if (event.type === 'pb-unauthorized') events.push((event as CustomEvent<{ bankerId: string }>).detail.bankerId);
        return true;
      },
    };
    vi.stubGlobal('window', win);
    const data = await import('../src/client/data');
    const ownedClient = data.bankerClient('banker-a');

    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: { code: 'invalid_credentials', message: 'Credentials are invalid' } },
      { status: 401, headers: { 'X-PB-Banker-ID': 'banker-a' } },
    )));
    await expect(ownedClient.api('/api/auth/password', 'POST', {})).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
    expect(events).toEqual([]);

    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: { code: 'unauthorized', message: 'Sign in to continue' } },
      { status: 401 },
    )));
    await expect(ownedClient.api('/api/players')).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(events).toEqual(['banker-a']);
  });

  it('keeps a 401 outbox entry retryable as uncertain instead of permanent rejected', async () => {
    vi.resetModules();
    const item = {
      op_id: 'op-401',
      banker_id: 'banker-a',
      session_id: 's1',
      path: '/api/sessions/s1/entries',
      method: 'POST',
      body: { op_id: 'op-401', amount_minor: '2500' },
      label: 'Buy-in',
      order: 1,
      status: 'pending',
      delivery: 'not_sent',
      attempts: 0,
      next_attempt_at: 0,
    };
    const idb = multiStoreIndexedDb({ outbox: [item] });
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', dataWindow());
    const fetchMock = vi.fn(async () => Response.json(
      { error: { code: 'unauthorized', message: 'Sign in to continue' } },
      { status: 401 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const data = await import('../src/client/data');
    const stop = data.syncOutbox('banker-a', () => {}, () => {});
    await new Promise(resolve => setTimeout(resolve, 60));
    stop();
    const settled = idb.stores.outbox.get('op-401') as { status: string; delivery: string; lease_until: number; next_attempt_at: number };
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settled.status).toBe('uncertain');
    expect(settled.delivery).toBe('uncertain');
    expect(settled.lease_until).toBe(0);
    expect(settled.next_attempt_at).toBe(0);
  });
});
