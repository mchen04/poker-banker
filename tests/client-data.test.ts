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
