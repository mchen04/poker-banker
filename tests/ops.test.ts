import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/server/app';
import { ApiError } from '../src/server/errors';
import { OP_LIST, OPS, listOps, runOp, type EntryListItem, type OpName } from '../src/server/ops/index';
import type { SessionState } from '../src/domain/session';
import { testDatabase } from './database';

type Account = { id: string; username: string; cookie: string };
let database: Awaited<ReturnType<typeof testDatabase>>;
let app: ReturnType<typeof createApp>;
const origin = 'https://ops.test';
const errors: unknown[] = [];

beforeAll(async () => {
  database = await testDatabase();
  app = createApp(database.pool, { origin, onError: error => errors.push(error) });
});
afterAll(async () => { await database?.stop(); expect(errors).toEqual([]); });

async function signup(): Promise<Account> {
  const res = await app.request(`${origin}/api/auth/signup`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: `ops-${randomUUID().slice(0, 14)}`, password: randomUUID() }),
  });
  const body = await res.json() as { banker: { id: string; username: string } };
  expect(res.status, JSON.stringify(body)).toBe(200);
  return { ...body.banker, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

const callOp = (account: Account | null, op: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  app.request(`${origin}/api/ops/${op}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(account ? { cookie: account.cookie, 'X-PB-Expected-Banker-ID': account.id } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

async function opOk<T>(account: Account, op: OpName, body: unknown = {}): Promise<T> {
  const res = await callOp(account, op, body);
  const parsed: unknown = await res.json();
  expect(res.status, `${op}: ${JSON.stringify(parsed)}`).toBe(200);
  expect(res.headers.get('X-PB-Banker-ID')).toBe(account.id);
  return parsed as T;
}

async function opFail(res: Response, status: number, code?: string) {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  if (code) expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(code);
}

// Intent (POB-28 / POB-25): every registered op carries CLI metadata and Zod descriptions for help, CLI, and docs.
describe('registry metadata and Zod descriptions', () => {
  it('registers all 36 ops with unique CLI paths, valid positionals, examples, and field descriptions', () => {
    expect(OP_LIST).toHaveLength(36);
    expect(listOps({ kind: 'read' })).toHaveLength(11);
    expect(listOps({ kind: 'mutation' })).toHaveLength(25);
    expect(OPS['entries.undo'].assistant).toBe('deny');
    expect(OPS['proposals.create'].assistant).toBe('create_proposal');
    expect(OPS['proposals.approve'].assistant).toBe('deny');
    expect(OPS['proposals.cancel'].assistant).toBe('deny');
    expect(OPS['proposals.undo'].assistant).toBe('deny');
    expect(OPS['suggestions.list'].cli.path).toEqual(['suggestions']);
    const paths = new Set<string>();
    for (const op of OP_LIST) {
      expect(op.summary.trim().length, op.name).toBeGreaterThan(8);
      expect(op.cli.path.length, op.name).toBeGreaterThan(0);
      const pathKey = op.cli.path.join(' ');
      expect(paths.has(pathKey), pathKey).toBe(false);
      paths.add(pathKey);
      expect(op.cli.examples.length, op.name).toBeGreaterThan(0);
      expect(op.input.description?.trim().length, `${op.name} description`).toBeGreaterThan(0);
      const shape = (op.input as unknown as z.ZodObject<Record<string, z.ZodTypeAny>>).shape;
      expect(shape, op.name).toBeDefined();
      for (const pos of op.cli.positional) expect(pos in shape, `${op.name}.${pos}`).toBe(true);
      for (const [field, schema] of Object.entries(shape)) {
        expect(schema.description?.trim().length, `${op.name}.${field}`).toBeGreaterThan(0);
      }
      const jsonSchema = z.toJSONSchema(op.input, { unrepresentable: 'any' }) as { description?: string; properties?: Record<string, { description?: string }> };
      expect(jsonSchema.description?.trim().length, `${op.name} json schema`).toBeGreaterThan(0);
      for (const field of Object.keys(shape)) expect(jsonSchema.properties?.[field]?.description?.trim().length, `${op.name}.${field} json schema`).toBeGreaterThan(0);
    }
  });
});

// Intent (POB-28): exercise every domain op end-to-end on real Postgres and confirm parity with legacy /api/* endpoints.
describe('all operations end-to-end and API parity', () => {
  it('runs all 30 sessions, seats, entries, players, reports, and suggestions ops with legacy parity', async () => {
    const owner = await signup();
    const createdPlayer = await opOk<{ player: { id: string; display_name: string } }>(owner, 'players.create', { display_name: 'Maya' });
    expect((await opOk<{ player: { display_name: string } }>(owner, 'players.rename', { id: createdPlayer.player.id, display_name: 'Maya K' })).player.display_name).toBe('Maya K');
    let game = await opOk<SessionState>(owner, 'sessions.create', { name: 'Friday Night', played_on: '2026-11-10', currency: 'USD', location: 'Mikes', game: 'NLH', big_blind_minor: '200' });
    game = await opOk<SessionState>(owner, 'sessions.update', { id: game.session.id, name: 'Friday High', location: 'Home', game: 'PLO', big_blind_minor: '500' });
    expect(game.session).toMatchObject({ name: 'Friday High', location: 'Home', game: 'PLO', big_blind_minor: '500' });
    expect(await opOk(owner, 'suggestions.list', {})).toEqual({ locations: ['Home'], games: ['PLO'] });
    game = await opOk<SessionState>(owner, 'sessions.start', { id: game.session.id });
    expect(game.session.started_at).not.toBeNull();
    game = await opOk<SessionState>(owner, 'sessions.timing', { id: game.session.id, started_at: '2026-11-10T18:00:00Z', ended_at: null });
    expect(game.session.started_at).toBe('2026-11-10T18:00:00.000Z');
    game = await opOk<SessionState>(owner, 'seats.add', { session_id: game.session.id, player_id: createdPlayer.player.id });
    game = await opOk<SessionState>(owner, 'seats.add', { session_id: game.session.id, new_player_name: 'Leo' });
    const mayaId = createdPlayer.player.id, leoId = game.players.find(p => p.display_name === 'Leo')!.id;
    game = await opOk<SessionState>(owner, 'entries.add', { session_id: game.session.id, player_id: mayaId, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'venmo', occurred_at: '2026-11-10T18:30:00Z' });
    game = await opOk<SessionState>(owner, 'entries.add', { session_id: game.session.id, player_id: leoId, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: '2026-11-10T18:30:00Z' });
    game = await opOk<SessionState>(owner, 'entries.add', { session_id: game.session.id, player_id: leoId, kind: 'expense', amount_minor: '1500', note: 'Pizza' });
    game = await opOk<SessionState>(owner, 'entries.undo', { session_id: game.session.id, entry_id: game.entries.find(e => e.kind === 'expense')!.id, expected_revision: game.revision });
    expect(game.players.find(p => p.id === leoId)!.expense_minor).toBe('0');
    const mayaPayment = game.entries.find(e => e.player_id === mayaId && e.kind === 'payment_in')!;
    game = await opOk<SessionState>(owner, 'entries.edit', { session_id: game.session.id, entry_id: mayaPayment.id, replacement_method: 'cash' });
    expect(game.entries.find(e => e.kind === 'payment_in' && e.voids_entry_id === null && e.id !== mayaPayment.id)!.method).toBe('cash');
    game = await opOk<SessionState>(owner, 'entries.add', { session_id: game.session.id, player_id: leoId, kind: 'payment_in', amount_minor: '4000', method: 'zelle' });
    const zelleEntry = game.entries.find(e => e.method === 'zelle')!;
    game = await opOk<SessionState>(owner, 'entries.delete', { session_id: game.session.id, entry_id: zelleEntry.id });
    game = await opOk<SessionState>(owner, 'entries.restore', { session_id: game.session.id, entry_id: zelleEntry.id });
    expect(game.players.find(p => p.id === leoId)!.payment_in_minor).toBe('4000');
    const filtered = await opOk<{ entries: EntryListItem[]; total: number }>(owner, 'entries.list', { session_id: game.session.id, player_id: leoId, kind: 'payment_in', method: 'zelle', live: true });
    expect(filtered.total).toBe(1);
    expect(filtered.entries[0]).toMatchObject({ player_id: leoId, player_display_name: 'Leo', method: 'zelle', is_live: true });
    const nonLive = await opOk<{ entries: EntryListItem[]; total: number }>(owner, 'entries.list', { session_id: game.session.id, live: false });
    expect(nonLive.total).toBeGreaterThanOrEqual(6);
    expect(nonLive.entries.every(entry => !entry.is_live)).toBe(true);
    game = await opOk<SessionState>(owner, 'seats.remove', { session_id: game.session.id, player_id: leoId });
    expect(game.players.map(p => p.id)).toEqual([mayaId]);
    game = await opOk<SessionState>(owner, 'seats.restore', { session_id: game.session.id, player_id: leoId });
    expect(game.players.map(p => p.id).sort()).toEqual([leoId, mayaId].sort());
    game = await opOk<SessionState>(owner, 'entries.add', { session_id: game.session.id, player_id: mayaId, kind: 'cash_out', amount_minor: '12000', paid_now: false, occurred_at: '2026-11-10T20:30:00Z' });
    game = await opOk<SessionState>(owner, 'entries.add', { session_id: game.session.id, player_id: leoId, kind: 'cash_out', amount_minor: '8000', paid_now: true, method: 'cash', occurred_at: '2026-11-10T20:30:00Z' });
    game = await opOk<SessionState>(owner, 'sessions.share', { id: game.session.id, action: 'enable' });
    expect(game.session.share_token).toHaveLength(22);
    game = await opOk<SessionState>(owner, 'sessions.close', { id: game.session.id, expected_revision: game.revision });
    expect(game.session).toMatchObject({ status: 'closed', closed_balanced: true });
    const report = await opOk<{ groups: { metrics: { profit_loss_minor: { value: { numerator: string } } } }[] }>(owner, 'players.report', { id: mayaId, group: 'location', location: 'Home' });
    expect(report.groups[0]!.metrics.profit_loss_minor.value.numerator).toBe('2000');
    const legacyGet = await (await app.request(`${origin}/api/sessions/${game.session.id}`, { headers: { cookie: owner.cookie } })).json() as SessionState;
    const opsGet = await opOk<SessionState>(owner, 'sessions.get', { id: game.session.id });
    expect({ ...opsGet, server_now: '' }).toEqual({ ...legacyGet, server_now: '' });
    const bea = await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: 'Bea' });
    const outstanding = await opOk<{ players: { id: string }[]; total: number }>(owner, 'players.list', { outstanding_only: true });
    expect(outstanding.total).toBe(2);
    expect(outstanding.players.map(p => p.id).sort()).toEqual([leoId, mayaId].sort());
    const legacyPlayers = await (await app.request(`${origin}/api/players`, { headers: { cookie: owner.cookie } })).json() as { players: { id: string }[] };
    expect(Object.keys(legacyPlayers)).toEqual(['players']);
    expect(legacyPlayers.players).toHaveLength(3);
    game = await opOk<SessionState>(owner, 'sessions.reopen', { id: game.session.id, reason: 'Check ops' });
    expect(game.session.status).toBe('open');
    expect((await opOk<SessionState>(owner, 'sessions.delete', { id: game.session.id })).session.deleted_at).not.toBeNull();
    expect((await opOk<{ total: number }>(owner, 'sessions.deleted', {})).total).toBe(1);
    expect((await opOk<SessionState>(owner, 'sessions.restore', { id: game.session.id })).session.deleted_at).toBeNull();
    await opOk(owner, 'players.delete', { id: bea.player.id });
    expect((await opOk<{ total: number }>(owner, 'players.deleted', {})).total).toBe(1);
    expect((await opOk<{ player: { deleted_at: string | null } }>(owner, 'players.restore', { id: bea.player.id })).player.deleted_at).toBeNull();
    expect((await opOk<{ player: { id: string }; sessions: unknown[] }>(owner, 'players.get', { id: mayaId })).sessions).toHaveLength(1);
  });
});

// Intent (POB-28): keyset paging across all 5 paged ops yields unique complete rows, exact totals, and rejects invalid/foreign tokens.
describe('keyset paging uniqueness and exact totals', () => {
  it('pages sessions.list, sessions.deleted, players.list (with ties and outstanding_only), players.deleted, and entries.list', async () => {
    const owner = await signup();
    const activeIds: string[] = [];
    for (let i = 0; i < 7; i++) activeIds.push((await opOk<SessionState>(owner, 'sessions.create', { name: `Game ${i}`, played_on: '2026-11-10', currency: 'USD' })).session.id);
    const walk = async (op: OpName, key: string, base: Record<string, unknown>, limit: number) => {
      const ids: string[] = [];
      let page_token: string | undefined, expectedTotal: number | undefined;
      for (let guard = 0; guard < 20; guard++) {
        const page = await opOk<Record<string, unknown>>(owner, op, { ...base, limit, ...(page_token ? { page_token } : {}) });
        if (expectedTotal === undefined) expectedTotal = page.total as number;
        else expect(page.total).toBe(expectedTotal);
        ids.push(...(page[key] as { id: string }[]).map(r => r.id));
        if (!page.has_more) { expect(page.next_page_token).toBeNull(); break; }
        expect(typeof page.next_page_token).toBe('string');
        page_token = page.next_page_token as string;
      }
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBe(expectedTotal);
      return { ids, total: expectedTotal! };
    };
    expect(new Set((await walk('sessions.list', 'sessions', {}, 3)).ids)).toEqual(new Set(activeIds));
    const legacySessions = await (await app.request(`${origin}/api/sessions`, { headers: { cookie: owner.cookie } })).json() as Record<string, unknown>;
    expect(Object.keys(legacySessions).sort()).toEqual(['next', 'sessions']);
    expect(await (await app.request(`${origin}/api/sessions?limit=3`, { headers: { cookie: owner.cookie } })).json()).toMatchObject({ total: 7, has_more: true });
    const deletedSessionIds = activeIds.slice(0, 5);
    for (const [idx, id] of deletedSessionIds.entries()) {
      await opOk(owner, 'sessions.delete', { id });
      await database.pool.query("UPDATE game_sessions SET deleted_at = '2026-11-10T10:00:00.100000Z'::timestamptz + ($2::text || ' microseconds')::interval WHERE id = $1", [id, idx]);
    }
    expect(new Set((await walk('sessions.deleted', 'sessions', {}, 2)).ids)).toEqual(new Set(deletedSessionIds));
    const liveGameA = activeIds[5]!, liveGameB = activeIds[6]!;
    const playerIds: string[] = [];
    for (const name of ['Alex', 'Alex', 'Alex', 'Blake', 'Casey', 'Dana']) playerIds.push((await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: name })).player.id);
    for (const pid of playerIds.slice(0, 4)) {
      await opOk(owner, 'seats.add', { session_id: liveGameA, player_id: pid });
      await opOk(owner, 'entries.add', { session_id: liveGameA, player_id: pid, kind: 'buy_in', amount_minor: '5000', paid_now: false });
    }
    await opOk(owner, 'seats.add', { session_id: liveGameB, player_id: playerIds[3]! });
    await opOk(owner, 'entries.add', { session_id: liveGameB, player_id: playerIds[3]!, kind: 'cash_out', amount_minor: '5000', paid_now: false });
    await opOk(owner, 'seats.add', { session_id: liveGameA, player_id: playerIds[4]! });
    await opOk(owner, 'entries.add', { session_id: liveGameA, player_id: playerIds[4]!, kind: 'expense', amount_minor: '1000' });
    expect(new Set((await walk('players.list', 'players', {}, 2)).ids)).toEqual(new Set(playerIds));
    expect(new Set((await walk('players.list', 'players', { outstanding_only: true }, 2)).ids)).toEqual(new Set(playerIds.slice(0, 4)));
    const delPlayerIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = (await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: `Ghost ${i}` })).player.id;
      await opOk(owner, 'players.delete', { id });
      await database.pool.query("UPDATE players SET deleted_at = '2026-11-10T11:00:00.200000Z'::timestamptz + ($2::text || ' microseconds')::interval WHERE id = $1", [id, i]);
      delPlayerIds.push(id);
    }
    expect(new Set((await walk('players.deleted', 'players', {}, 2)).ids)).toEqual(new Set(delPlayerIds));
    for (let i = 0; i < 3; i++) await opOk(owner, 'entries.add', { session_id: liveGameA, player_id: playerIds[0]!, kind: 'buy_in', amount_minor: '2500', paid_now: true, method: 'cash' });
    expect((await walk('entries.list', 'entries', { session_id: liveGameA }, 3)).total).toBe(11);
    await opFail(await callOp(owner, 'sessions.list', { page_token: 'not-valid-base64!!!' }), 400, 'invalid_page_token');
    const firstSessionsPage = await opOk<{ next_page_token: string }>(owner, 'sessions.list', { limit: 1 });
    await opFail(await callOp(owner, 'players.list', { page_token: firstSessionsPage.next_page_token }), 400, 'invalid_page_token');
  });
});

// Intent (POB-28): HTTP guards, idempotency, and strict per-banker isolation on POST /api/ops/:op.
describe('POST /api/ops/:op security boundaries and cross-banker isolation', () => {
  it('enforces auth, expected banker, origin, JSON, idempotency, unknown op, and cross-banker 404 isolation', async () => {
    const a = await signup(), b = await signup();
    const gameA = await opOk<SessionState>(a, 'sessions.create', { name: 'Banker A', played_on: '2026-11-10', currency: 'USD' });
    const seatedA = await opOk<SessionState>(a, 'seats.add', { session_id: gameA.session.id, new_player_name: 'Alice' });
    const playerA = seatedA.players[0]!.id;
    const entryA = (await opOk<SessionState>(a, 'entries.add', { session_id: gameA.session.id, player_id: playerA, kind: 'buy_in', amount_minor: '1000', paid_now: false })).entries[0]!.id;
    await opFail(await callOp(null, 'sessions.list', {}), 401, 'unauthorized');
    await opFail(await callOp(a, 'sessions.list', {}, { origin: 'https://evil.test' }), 403, 'invalid_origin');
    await opFail(await callOp(a, 'sessions.list', {}, { 'content-type': 'text/plain' }), 415, 'json_required');
    await opFail(await callOp(a, 'sessions.list', {}, { 'X-PB-Expected-Banker-ID': b.id }), 409, 'account_changed');
    await opFail(await callOp(a, 'nonexistent.op', {}), 404, 'unknown_operation');
    await opFail(await callOp(a, 'sessions.list', '[]'), 400, 'invalid_request');
    await opFail(await callOp(a, 'sessions.list', { banker_id: b.id }), 400, 'invalid_request');
    await opFail(await callOp(a, 'sessions.list', { source: 'assistant' }), 400, 'invalid_request');
    const opId = randomUUID();
    const first = await opOk<SessionState>(a, 'sessions.create', { op_id: opId, name: 'Idem', played_on: '2026-11-10', currency: 'USD' });
    expect((await opOk<SessionState>(a, 'sessions.create', { op_id: opId, name: 'Idem', played_on: '2026-11-10', currency: 'USD' })).session.id).toBe(first.session.id);
    await opFail(await callOp(a, 'sessions.create', { op_id: opId, name: 'Changed', played_on: '2026-11-10', currency: 'USD' }), 409, 'idempotency_mismatch');
    await opFail(await callOp(a, 'players.create', { op_id: opId, display_name: 'CrossOp' }), 409, 'idempotency_mismatch');
    const crossCalls: [OpName, unknown][] = [
      ['sessions.get', { id: gameA.session.id }], ['sessions.update', { id: gameA.session.id, name: 'Stolen' }],
      ['sessions.delete', { id: gameA.session.id }], ['entries.list', { session_id: gameA.session.id }],
      ['entries.add', { session_id: gameA.session.id, player_id: playerA, kind: 'buy_in', amount_minor: '100', paid_now: false }],
      ['entries.delete', { session_id: gameA.session.id, entry_id: entryA }], ['seats.remove', { session_id: gameA.session.id, player_id: playerA }],
      ['players.get', { id: playerA }], ['players.report', { id: playerA }], ['players.rename', { id: playerA, display_name: 'Stolen' }],
    ];
    for (const [op, payload] of crossCalls) await opFail(await callOp(b, op, payload), 404, 'not_found');
    expect((await opOk<{ total: number }>(b, 'sessions.list', {})).total).toBe(0);
    expect((await opOk<{ total: number }>(b, 'players.list', {})).total).toBe(0);
  });
});

// Intent (POB-28 / POB-25): source='assistant' refuses every mutating op except proposals.create, runs reads in REPEATABLE READ READ ONLY, and strips share_token.
describe('assistant enforcement in runOp', () => {
  it('refuses source=assistant on every mutating operation except proposals.create with zero DB side effects', async () => {
    const owner = await signup();
    const mutations = listOps({ kind: 'mutation' });
    expect(mutations).toHaveLength(25);
    const allowed = mutations.filter(op => op.assistant === 'create_proposal');
    expect(allowed.map(op => op.name)).toEqual(['proposals.create']);
    for (const op of mutations.filter(op => op.assistant !== 'create_proposal')) {
      await expect(runOp({ pool: database.pool, bankerId: owner.id, source: 'assistant' }, op.name as OpName, {}))
        .rejects.toMatchObject({ status: 403, code: 'assistant_write_forbidden' });
    }
    expect((await database.pool.query('SELECT count(*)::int AS c FROM game_sessions WHERE banker_id = $1', [owner.id])).rows[0].c).toBe(0);
    expect((await database.pool.query('SELECT count(*)::int AS c FROM players WHERE banker_id = $1', [owner.id])).rows[0].c).toBe(0);
  });

  it('runs assistant reads in REPEATABLE READ READ ONLY transactions and strips share_token into sharing_enabled', async () => {
    const owner = await signup();
    let shared = await opOk<SessionState>(owner, 'sessions.create', { name: 'Shared Game', played_on: '2026-11-10', currency: 'USD' });
    shared = await opOk<SessionState>(owner, 'seats.add', { session_id: shared.session.id, new_player_name: 'June' });
    shared = await opOk<SessionState>(owner, 'sessions.share', { id: shared.session.id, action: 'enable' });
    const unshared = await opOk<SessionState>(owner, 'sessions.create', { name: 'Private Game', played_on: '2026-11-10', currency: 'USD' });
    const playerId = shared.players[0]!.id;
    await opOk(owner, 'seats.add', { session_id: unshared.session.id, player_id: playerId });
    const secretToken = shared.session.share_token!;
    const sqls: string[] = [];
    const origQuery = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: Parameters<typeof origQuery>) {
      if (typeof args[0] === 'string') sqls.push(args[0]);
      return origQuery.apply(this, args);
    } as typeof origQuery);
    let assistantShared: unknown, assistantUnshared: unknown, assistantPlayer: unknown;
    try {
      assistantShared = await runOp({ pool: database.pool, bankerId: owner.id, source: 'assistant' }, 'sessions.get', { id: shared.session.id });
      assistantUnshared = await runOp({ pool: database.pool, bankerId: owner.id, source: 'assistant' }, 'sessions.get', { id: unshared.session.id });
      assistantPlayer = await runOp({ pool: database.pool, bankerId: owner.id, source: 'assistant' }, 'players.get', { id: playerId });
      await runOp({ pool: database.pool, bankerId: owner.id, source: 'assistant' }, 'suggestions.list', {});
    } finally { spy.mockRestore(); }
    expect(sqls.filter(sql => sql.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'))).toHaveLength(4);
    const client = await database.pool.connect();
    try {
      await expect(runOp({ pool: database.pool, db: client, bankerId: owner.id, source: 'assistant' }, 'suggestions.list', {})).rejects.toBeInstanceOf(ApiError);
    } finally { client.release(); }
    const sharedSession = (assistantShared as { session: Record<string, unknown> }).session;
    expect('share_token' in sharedSession).toBe(false);
    expect(sharedSession.sharing_enabled).toBe(true);
    expect(JSON.stringify(assistantShared)).not.toContain(secretToken);
    const unsharedSession = (assistantUnshared as { session: Record<string, unknown> }).session;
    expect('share_token' in unsharedSession).toBe(false);
    expect(unsharedSession.sharing_enabled).toBe(false);
    const playerSessionsList = (assistantPlayer as { sessions: { session: Record<string, unknown> }[] }).sessions;
    expect(JSON.stringify(assistantPlayer)).not.toContain(secretToken);
    expect(playerSessionsList.every(item => !('share_token' in item.session))).toBe(true);
    expect(playerSessionsList.find(item => item.session.id === shared.session.id)!.session.sharing_enabled).toBe(true);
    expect(playerSessionsList.find(item => item.session.id === unshared.session.id)!.session.sharing_enabled).toBe(false);
  });
});

// Intent (POB-37 / POB-26 Repair 6): a nine-player game takes one request and one transaction;
// a failed seat saves nothing; a retry never creates a second game.
describe('atomic multi-player session creation via sessions.create and POST /api/sessions', () => {
  const postSession = (account: Account, body: unknown, targetApp = app) =>
    targetApp.request(`${origin}/api/sessions`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie: account.cookie, 'X-PB-Expected-Banker-ID': account.id },
      body: JSON.stringify(body),
    });

  async function counts(bankerId: string) {
    return (await database.pool.query<{ sessions: number; players: number; seats: number; events: number; idempotency: number }>(
      `SELECT (SELECT count(*)::int FROM game_sessions WHERE banker_id = $1) AS sessions,
        (SELECT count(*)::int FROM players WHERE banker_id = $1) AS players,
        (SELECT count(*)::int FROM session_players WHERE banker_id = $1) AS seats,
        (SELECT count(*)::int FROM session_events WHERE banker_id = $1) AS events,
        (SELECT count(*)::int FROM idempotency_keys WHERE banker_id = $1) AS idempotency`, [bankerId],
    )).rows[0]!;
  }

  it('seats nine existing and new players in one request with preserved order, zero entries, and shared-op parity', async () => {
    const owner = await signup();
    const savedIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const created = await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: `Player ${String(i).padStart(2, '0')}` });
      savedIds.push(created.player.id);
    }

    const httpRes = await postSession(owner, {
      op_id: randomUUID(), name: 'Friday 9-Handed', played_on: '2026-11-14', currency: 'USD',
      location: 'Home', game: 'NLH', big_blind_minor: '200',
      player_ids: savedIds, new_player_names: ['Nora', 'Nora'],
    });
    const httpState = await httpRes.json() as SessionState;
    expect(httpRes.status, JSON.stringify(httpState)).toBe(200);
    expect(httpState.revision).toBe('1');
    expect(httpState.session).toMatchObject({ name: 'Friday 9-Handed', played_on: '2026-11-14', currency: 'USD', location: 'Home', game: 'NLH', big_blind_minor: '200', started_at: null });
    expect(httpState.players).toHaveLength(9);
    expect(httpState.players.map(p => p.display_name)).toEqual(['Player 01', 'Player 02', 'Player 03', 'Player 04', 'Player 05', 'Player 06', 'Player 07', 'Nora', 'Nora']);
    expect(httpState.players.slice(0, 7).map(p => p.id)).toEqual(savedIds);
    expect(new Set(httpState.players.map(p => p.id)).size).toBe(9);
    expect(httpState.entries).toEqual([]);
    expect(httpState.totals.total_in_minor).toBe('0');
    expect(httpState.events.map(ev => ev.kind)).toEqual(['created']);

    const opsState = await opOk<SessionState>(owner, 'sessions.create', {
      op_id: randomUUID(), name: 'Ops 9-Handed', played_on: '2026-11-15', currency: 'JPY',
      player_ids: savedIds, new_player_names: ['Sam', 'Kai'],
    });
    expect(opsState.revision).toBe('1');
    expect(opsState.players).toHaveLength(9);
    expect(opsState.players.map(p => p.display_name)).toEqual(['Player 01', 'Player 02', 'Player 03', 'Player 04', 'Player 05', 'Player 06', 'Player 07', 'Sam', 'Kai']);
    expect(opsState.entries).toEqual([]);
    expect((await opOk<{ total: number }>(owner, 'players.list', {})).total).toBe(11);
  });

  it('rolls back the entire transaction and saves nothing when any seat fails', async () => {
    const owner = await signup();
    const foreign = await signup();
    const active = (await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: 'Maya' })).player.id;
    const deleted = (await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: 'Gone' })).player.id;
    await opOk(owner, 'players.delete', { id: deleted });
    const foreignPlayer = (await opOk<{ player: { id: string } }>(foreign, 'players.create', { display_name: 'Other' })).player.id;
    const before = await counts(owner.id);

    const cases: [string, Record<string, unknown>, number, string][] = [
      ['missing player', { player_ids: [active, randomUUID()], new_player_names: ['NoSave1'] }, 404, 'not_found'],
      ['deleted player', { player_ids: [active, deleted], new_player_names: ['NoSave2'] }, 404, 'not_found'],
      ['foreign player', { player_ids: [active, foreignPlayer], new_player_names: ['NoSave3'] }, 404, 'not_found'],
      ['duplicate player_ids', { player_ids: [active, active], new_player_names: ['NoSave4'] }, 409, 'already_seated'],
      ['blank new player name', { player_ids: [active], new_player_names: ['ValidNew', '   '] }, 400, 'invalid_request'],
    ];
    for (const [label, extra, status, code] of cases) {
      await opFail(await postSession(owner, { op_id: randomUUID(), name: `Fail ${label}`, played_on: '2026-11-14', currency: 'USD', ...extra }), status, code);
      expect(await counts(owner.id), label).toEqual(before);
    }

    // Even a database failure after INSERT INTO game_sessions and INSERT INTO players rolls back every row.
    const quietApp = createApp(database.pool, { origin, onError: () => {} });
    const origQuery = pg.Client.prototype.query;
    let failOnce = true;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: Parameters<typeof origQuery>) {
      if (failOnce && typeof args[0] === 'string' && args[0].includes('INSERT INTO session_players')) {
        failOnce = false;
        return Promise.reject(new Error('simulated seat write failure'));
      }
      return origQuery.apply(this, args);
    } as typeof origQuery);
    try {
      const res = await postSession(owner, {
        op_id: randomUUID(), name: 'DB Seat Failure', played_on: '2026-11-14', currency: 'USD',
        player_ids: [active], new_player_names: ['ShouldRollback'],
      }, quietApp);
      await opFail(res, 500, 'internal_error');
    } finally { spy.mockRestore(); }
    expect(failOnce).toBe(false);
    expect(await counts(owner.id)).toEqual(before);
  });

  it('replays retries idempotently across sequential, concurrent, and /api/ops calls without creating a second game or duplicate players', async () => {
    const owner = await signup();
    const savedIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      savedIds.push((await opOk<{ player: { id: string } }>(owner, 'players.create', { display_name: `Seat ${i}` })).player.id);
    }

    const opId = randomUUID();
    const payload = {
      op_id: opId, name: 'Retry 9-Handed', played_on: '2026-11-14', currency: 'USD',
      player_ids: savedIds, new_player_names: ['Nora', 'Sam'],
    };
    const [firstRes, secondRes] = await Promise.all([postSession(owner, payload), postSession(owner, payload)]);
    const firstText = await firstRes.text();
    const secondText = await secondRes.text();
    expect(firstRes.status, firstText).toBe(200);
    expect(secondRes.status, secondText).toBe(200);
    expect(secondText).toBe(firstText);

    const replayRes = await postSession(owner, payload);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.text()).toBe(firstText);
    const created = JSON.parse(firstText) as SessionState;
    expect(created.players).toHaveLength(9);

    await opFail(await postSession(owner, { ...payload, new_player_names: ['Nora', 'Different'] }), 409, 'idempotency_mismatch');
    expect(await counts(owner.id)).toEqual({ sessions: 1, players: 9, seats: 9, events: 1, idempotency: 1 });

    const opsOpId = randomUUID();
    const opsPayload = { op_id: opsOpId, name: 'Ops Retry', played_on: '2026-11-15', currency: 'USD', player_ids: savedIds, new_player_names: ['Alex', 'June'] };
    const opsFirst = await opOk<SessionState>(owner, 'sessions.create', opsPayload);
    const opsSecond = await opOk<SessionState>(owner, 'sessions.create', opsPayload);
    expect(opsSecond).toEqual(opsFirst);
    expect(opsFirst.players).toHaveLength(9);
    await opFail(await callOp(owner, 'sessions.create', { ...opsPayload, player_ids: savedIds.slice(0, 6) }), 409, 'idempotency_mismatch');
    expect(await counts(owner.id)).toEqual({ sessions: 2, players: 11, seats: 18, events: 2, idempotency: 2 });
  });
});
