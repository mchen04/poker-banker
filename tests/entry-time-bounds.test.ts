import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { entryTimeBounds, localInputTime, observeServerTime, resetEntryClock, submittedAt, validateEntryTime } from '../src/client/clock';
import type { SessionState } from '../src/domain/session';
import { testDatabase } from './database';

const origin = 'https://bounds.test';
const minute = 60000, hour = 3600000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();
let database: Awaited<ReturnType<typeof testDatabase>>;
let app: ReturnType<typeof createApp>;
let cookie = '';
async function request(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  return app.request(`${origin}/api${path}`, { method, headers: { origin, 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function ok<T>(response: Response): Promise<T> { const body = await response.json(); expect(response.status, JSON.stringify(body)).toBe(200); return body as T; }
async function write(state: SessionState, suffix: string, body: object, method = 'POST') { return ok<SessionState>(await request(`/sessions/${state.session.id}${suffix}`, { op_id: randomUUID(), ...body }, method)); }
const post = (state: SessionState, kind: string, amount_minor: string, occurred_at: string | null, extra: object = {}) =>
  request(`/sessions/${state.session.id}/entries`, { op_id: randomUUID(), player_id: state.players[0]!.id, kind, amount_minor, occurred_at, ...extra });
async function rejected(response: Response, message: string) {
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { code: 'outside_timer_bounds', message } });
}
async function session(started_at: string | null, ended_at: string | null = null) {
  let state = await ok<SessionState>(await request('/sessions', { op_id: randomUUID(), name: 'Bounds', currency: 'USD', played_on: '2026-12-01' }));
  state = await write(state, '/players', { new_player_name: 'Justin' });
  return started_at === null ? state : write(state, '/timing', { started_at, ended_at }, 'PATCH');
}
beforeAll(async () => {
  database = await testDatabase(); app = createApp(database.pool, { origin });
  const response = await request('/auth/signup', { username: `bounds-${randomUUID().slice(0, 12)}`, password: 'a-secure-bounds-password' });
  await ok(response); cookie = response.headers.get('set-cookie')!.split(';')[0]!;
});
afterAll(async () => { await database?.stop(); });

describe('server entry time window', () => {
  it('accepts an earlier in-session chip entry and rejects one before the timer started', async () => {
    const state = await session(at(-3 * hour));
    expect((await post(state, 'buy_in', '1000', at(-hour), { paid_now: false })).status).toBe(200);
    await rejected(await post(state, 'buy_in', '1000', at(-4 * hour), { paid_now: false }), 'Entry time must be inside the session timer');
  });
  it('rejects times more than two minutes ahead of the server for chip and settlement entries', async () => {
    const state = await session(at(-hour));
    await rejected(await post(state, 'buy_in', '1000', at(10 * minute), { paid_now: false }), 'Entry time cannot be in the future');
    await rejected(await post(state, 'payment_in', '1000', at(10 * minute), { method: 'cash' }), 'Entry time cannot be in the future');
    await rejected(await post(state, 'expense', '500', at(10 * minute), { note: 'Meal' }), 'Entry time cannot be in the future');
    const unstarted = await session(null);
    await rejected(await post(unstarted, 'buy_in', '1000', at(10 * minute), { paid_now: false }), 'Entry time cannot be in the future');
    expect((await ok<SessionState>(await request(`/sessions/${unstarted.session.id}`))).session.started_at).toBeNull();
  });
  it('tolerates normal clock skew of sixty seconds', async () => {
    const state = await session(at(-hour));
    expect((await post(state, 'buy_in', '1000', at(minute), { paid_now: false })).status).toBe(200);
    expect((await post(state, 'payment_out', '1000', at(minute), { method: 'zelle' })).status).toBe(200);
  });
  it('records late settlement payments and expenses after reopen', async () => {
    const start = at(-26 * hour), end = at(-24 * hour);
    let state = await session(start, end);
    state = await write(state, '/entries', { player_id: state.players[0]!.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: start });
    state = await write(state, '/entries', { player_id: state.players[0]!.id, kind: 'cash_out', amount_minor: '10000', paid_now: false, occurred_at: end });
    state = await write(state, '/close', { expected_revision: state.revision });
    state = await write(state, '/reopen', { reason: 'Settle next day' });
    expect((await post(state, 'payment_out', '10000', at(-hour), { method: 'zelle' })).status).toBe(200);
    expect((await post(state, 'expense', '500', at(-30 * minute), { note: 'Meal' })).status).toBe(200);
    await rejected(await post(state, 'buy_in', '100', at(-hour), { paid_now: false }), 'Entry time must be inside the session timer');
  });
  it('accepts an offline capture replayed after later entries with its earlier in-session time', async () => {
    let state = await session(at(-3 * hour));
    state = await write(state, '/entries', { player_id: state.players[0]!.id, kind: 'buy_in', amount_minor: '1000', paid_now: false, occurred_at: at(-10 * minute) });
    const captured = at(-2 * hour);
    const replay = { op_id: randomUUID(), player_id: state.players[0]!.id, kind: 'buy_in', amount_minor: '2000', paid_now: true, method: 'cash', occurred_at: captured };
    state = await ok<SessionState>(await request(`/sessions/${state.session.id}/entries`, replay));
    expect(state.entries.filter(entry => entry.occurred_at === captured)).toHaveLength(2);
    expect((await post(state, 'buy_in', '1000', null, { paid_now: false })).status).toBe(200);
  });
  it('rejects a void replacement in the future for chip and payment entries', async () => {
    let state = await session(at(-3 * hour));
    state = await write(state, '/entries', { player_id: state.players[0]!.id, kind: 'buy_in', amount_minor: '1000', paid_now: true, method: 'cash', occurred_at: at(-hour) });
    for (const entry of state.entries) {
      await rejected(await request(`/sessions/${state.session.id}/entries/${entry.id}/void`, { op_id: randomUUID(), replacement_occurred_at: at(10 * minute) }), 'Entry time cannot be in the future');
    }
    const payment = state.entries.find(entry => entry.kind === 'payment_in')!;
    state = await write(state, `/entries/${payment.id}/void`, { replacement_occurred_at: at(-30 * minute) });
    expect(state.entries.filter(entry => entry.voids_entry_id === payment.id)).toHaveLength(1);
  });
});

describe('client and server entry time parity', () => {
  afterEach(() => { vi.useRealTimers(); resetEntryClock(); });
  it('rejects a time thirty minutes ahead on both sides when the device clock runs an hour fast', async () => {
    const state = await session(at(-hour));
    observeServerTime(state.server_now);
    const serverNow = Date.parse(state.server_now);
    const ahead = new Date(serverNow + 30 * minute).toISOString();
    vi.useFakeTimers({ now: serverNow + hour, toFake: ['Date'] });
    const window = { started_at: state.session.started_at, ended_at: state.session.ended_at, server_now: state.server_now, chip: true };
    expect(validateEntryTime(localInputTime(ahead), window)).toBe('Entry time cannot be in the future');
    expect(validateEntryTime(localInputTime(ahead), { ...window, chip: false })).toBe('Entry time cannot be in the future');
    expect(entryTimeBounds(window).max < localInputTime(ahead)).toBe(true);
    vi.useRealTimers();
    await rejected(await post(state, 'buy_in', '1000', ahead, { paid_now: false }), 'Entry time cannot be in the future');
    await rejected(await post(state, 'payment_in', '1000', ahead, { method: 'cash' }), 'Entry time cannot be in the future');
  });
  it('treats a fractional session-start second identically on both sides', async () => {
    const whole = Math.floor((Date.now() - hour) / 1000) * 1000;
    const started = new Date(whole + 500).toISOString();
    const before = new Date(whole).toISOString();
    const after = new Date(whole + 1000).toISOString();
    const state = await session(started);
    expect(state.session.started_at).toBe(started);
    const window = { started_at: state.session.started_at, ended_at: null, server_now: state.server_now, chip: true };
    expect(validateEntryTime(localInputTime(before), window)).toBe('Entry time must be after the session started');
    await rejected(await post(state, 'buy_in', '1000', before, { paid_now: false }), 'Entry time must be inside the session timer');
    expect(validateEntryTime(localInputTime(after), window)).toBe('');
    expect((await post(state, 'buy_in', '1000', after, { paid_now: false })).status).toBe(200);
    expect(entryTimeBounds(window).min).toBe(localInputTime(after));
  });
  it('still accepts untouched, recovered, replayed, late-settlement and sixty-second-skew times on both sides', async () => {
    const start = Date.now() - 2 * hour;
    let state = await session(new Date(start).toISOString());
    observeServerTime(state.server_now);
    const window = { started_at: state.session.started_at, ended_at: state.session.ended_at, server_now: state.server_now, chip: true };
    expect(validateEntryTime('', window)).toBe('');
    const untouched = submittedAt(window);
    expect(untouched).not.toBeNull();
    expect((await post(state, 'buy_in', '1000', untouched, { paid_now: false })).status).toBe(200);
    const recovered = new Date(start + 10 * minute).toISOString();
    expect(validateEntryTime(localInputTime(recovered), window)).toBe('');
    expect((await post(state, 'buy_in', '1000', recovered, { paid_now: false })).status).toBe(200);
    const replayed = new Date(start + 30 * minute).toISOString();
    state = await write(state, '/entries', { player_id: state.players[0]!.id, kind: 'buy_in', amount_minor: '1000', paid_now: false, occurred_at: at(-minute) });
    expect(validateEntryTime(localInputTime(replayed), window)).toBe('');
    expect((await post(state, 'buy_in', '2000', replayed, { paid_now: false })).status).toBe(200);
    const skewed = new Date(Date.parse(state.server_now) + minute).toISOString();
    expect(validateEntryTime(localInputTime(skewed), { ...window, server_now: state.server_now })).toBe('');
    expect((await post(state, 'buy_in', '1000', skewed, { paid_now: false })).status).toBe(200);
    const end = new Date(start + hour).toISOString();
    let closed = await session(new Date(start).toISOString(), end);
    closed = await write(closed, '/entries', { player_id: closed.players[0]!.id, kind: 'buy_in', amount_minor: '1000', paid_now: false, occurred_at: new Date(start).toISOString() });
    closed = await write(closed, '/entries', { player_id: closed.players[0]!.id, kind: 'cash_out', amount_minor: '1000', paid_now: false, occurred_at: end });
    closed = await write(closed, '/close', { expected_revision: closed.revision });
    closed = await write(closed, '/reopen', { reason: 'Settle later' });
    const late = at(-10 * minute);
    const lateWindow = { started_at: closed.session.started_at, ended_at: closed.session.ended_at, server_now: closed.server_now, chip: false };
    expect(validateEntryTime(localInputTime(late), lateWindow)).toBe('');
    expect((await post(closed, 'payment_out', '1000', late, { method: 'zelle' })).status).toBe(200);
  });
});

describe('client entry time window', () => {
  const now = Date.parse('2026-11-10T20:00:00.000Z');
  const timer = { started_at: '2026-11-10T18:00:00.500Z', ended_at: null, server_now: '2026-11-10T19:00:00.000Z' };
  const local = (iso: string) => localInputTime(iso);
  afterEach(() => { vi.useRealTimers(); resetEntryClock(); });
  it('accepts blank, in-session, skewed and first-whole-second-after-start times', () => {
    vi.useFakeTimers({ now });
    expect(validateEntryTime('', { ...timer, chip: true })).toBe('');
    expect(validateEntryTime(local('2026-11-10T19:30:00.000Z'), { ...timer, chip: true })).toBe('');
    expect(validateEntryTime(local('2026-11-10T20:01:59.000Z'), { ...timer, chip: true })).toBe('');
    expect(validateEntryTime(local('2026-11-10T18:00:01.000Z'), { ...timer, chip: true })).toBe('');
    expect(validateEntryTime(local('2026-11-10T18:00:00.000Z'), { ...timer, chip: true })).toBe('Entry time must be after the session started');
  });
  it('uses the anchored server clock instead of a fast device clock', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-10T20:00:00.000Z'), toFake: ['Date'] });
    observeServerTime('2026-11-10T19:00:00.000Z');
    expect(validateEntryTime(local('2026-11-10T19:30:00.000Z'), { ...timer, chip: false })).toBe('Entry time cannot be in the future');
    expect(validateEntryTime(local('2026-11-10T19:01:00.000Z'), { ...timer, chip: false })).toBe('');
  });
  it('rejects future, before-start and after-end chip times with clear copy', () => {
    vi.useFakeTimers({ now });
    expect(validateEntryTime(local('2026-11-10T20:02:01.000Z'), { ...timer, chip: true })).toBe('Entry time cannot be in the future');
    expect(validateEntryTime(local('2026-11-10T20:02:01.000Z'), { ...timer, chip: false })).toBe('Entry time cannot be in the future');
    expect(validateEntryTime(local('2026-11-10T17:59:59.000Z'), { ...timer, chip: true })).toBe('Entry time must be after the session started');
    expect(validateEntryTime(local('2026-11-10T19:30:01.000Z'), { ...timer, ended_at: '2026-11-10T19:30:00.000Z', chip: true })).toBe('Entry time must be before the session ended');
    expect(validateEntryTime('not a time', { ...timer, chip: true })).toBe('Enter a valid entry time');
  });
  it('lets settlement entries fall outside the timer', () => {
    vi.useFakeTimers({ now });
    expect(validateEntryTime(local('2026-11-10T17:00:00.000Z'), { ...timer, ended_at: '2026-11-10T18:30:00.000Z', chip: false })).toBe('');
  });
  it('never treats a stale snapshot clock as now', () => {
    vi.useFakeTimers({ now: now + 3 * 3600000 });
    expect(validateEntryTime(local('2026-11-10T22:30:00.000Z'), { ...timer, chip: false })).toBe('');
  });
  it('bounds the input by session start, end and the two minute future limit', () => {
    vi.useFakeTimers({ now });
    expect(entryTimeBounds({ ...timer, chip: true })).toEqual({ min: local('2026-11-10T18:00:01.000Z'), max: local('2026-11-10T20:02:00.000Z') });
    expect(entryTimeBounds({ ...timer, ended_at: '2026-11-10T19:30:00.000Z', chip: true })).toEqual({ min: local('2026-11-10T18:00:01.000Z'), max: local('2026-11-10T19:30:00.000Z') });
    expect(entryTimeBounds({ ...timer, ended_at: '2026-11-10T19:30:00.000Z', chip: false })).toEqual({ max: local('2026-11-10T20:02:00.000Z') });
  });
});
