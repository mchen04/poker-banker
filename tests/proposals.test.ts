import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../scripts/migrate';
import { withShutdownDeadline } from '../scripts/owned-process';
import type { SessionState } from '../src/domain/session';
import { createApp } from '../src/server/app';
import { runOp, type OpName, type ProposalApprovalResult, type ProposalRecord, type ProposalSummary } from '../src/server/ops/index';
import { testDatabase } from './database';

type Account = { id: string; username: string; cookie: string };
type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };
let database: Awaited<ReturnType<typeof testDatabase>>;
let app: ReturnType<typeof createApp>;
const origin = 'https://proposals.test';
const errors: unknown[] = [];

beforeAll(async () => { database = await testDatabase(); app = createApp(database.pool, { origin, onError: error => errors.push(error) }); });
afterAll(async () => { await database?.stop(); expect(errors).toEqual([]); });

async function signup(targetApp = app): Promise<Account> {
  const res = await targetApp.request(`${origin}/api/auth/signup`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: `prop-${randomUUID().slice(0, 14)}`, password: randomUUID() }),
  });
  const body = await res.json() as { banker: { id: string; username: string } };
  expect(res.status, JSON.stringify(body)).toBe(200);
  return { ...body.banker, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}
const callOp = (account: Account | null, op: string, body: unknown = {}, headers: Record<string, string> = {}, targetApp = app) =>
  targetApp.request(`${origin}/api/ops/${op}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(account ? { cookie: account.cookie, 'X-PB-Expected-Banker-ID': account.id } : {}), ...headers },
    body: JSON.stringify(body),
  });
async function opOk<T>(account: Account, op: OpName, body: unknown = {}, targetApp = app): Promise<T> {
  const res = await callOp(account, op, body, {}, targetApp);
  const parsed: unknown = await res.json();
  expect(res.status, `${op}: ${JSON.stringify(parsed)}`).toBe(200);
  return parsed as T;
}
async function opFail(res: Response, status: number, code?: string): Promise<ErrorBody> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  const body = JSON.parse(text) as ErrorBody;
  if (code) expect(body.error.code).toBe(code);
  return body;
}
async function domainCounts(pool: pg.Pool, bankerId: string) {
  return (await pool.query<{ sessions: number; players: number; seats: number; entries: number; events: number }>(
    `SELECT (SELECT count(*)::int FROM game_sessions WHERE banker_id = $1) AS sessions,
      (SELECT count(*)::int FROM players WHERE banker_id = $1) AS players,
      (SELECT count(*)::int FROM session_players WHERE banker_id = $1) AS seats,
      (SELECT count(*)::int FROM ledger_entries WHERE banker_id = $1) AS entries,
      (SELECT count(*)::int FROM session_events WHERE banker_id = $1) AS events`, [bankerId],
  )).rows[0]!;
}

// Intent (approved proposals): rehearsing step refs saves 0 rows before approve, uses frozen proposal_now, and commits all atomically.
describe('rehearsal, step references, warnings, and atomic approval', () => {
  it('rehearses create-session + seat new player + paid buy-in + payment edit + frozen proposal_now timer start, then commits atomically', async () => {
    const banker = await signup();
    const proposalTime = '2026-11-10T18:00:00.000Z', laterTime = '2026-11-10T20:00:00.000Z';
    const created = await runOp({ pool: database.pool, bankerId: banker.id, source: 'http', now: proposalTime }, 'proposals.create', {
      title: 'Start Friday Night with Maya', answer: 'Maya has no prior balance.',
      steps: [
        { name: 'game', op: 'sessions.create', input: { name: 'Friday Night', played_on: '2026-11-10', currency: 'USD', location: 'Mikes', game: 'NLH', big_blind_minor: '200' } },
        { name: 'seat_maya', op: 'seats.add', input: { session_id: { step: 'game' }, new_player_name: 'Maya' } },
        { name: 'buyin_maya', op: 'entries.add', input: { session_id: { step: 'game' }, player_id: { step: 'seat_maya' }, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'venmo', occurred_at: proposalTime } },
        { name: 'fix_method', op: 'entries.edit', input: { session_id: { step: 'game' }, entry_id: { step: 'buyin_maya', field: 'payment_entry_id' }, replacement_method: 'cash' } },
        { name: 'second_game', op: 'sessions.create', input: { name: 'Late Game', played_on: '2026-11-10', currency: 'USD' } },
        { op: 'sessions.start', input: { id: { step: 'second_game' } } },
      ],
    });
    const p = created.proposal;
    expect(p).toMatchObject({ status: 'waiting', answer: 'Maya has no prior balance.', proposal_now: proposalTime });
    expect(p.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(p.expires_at) - Date.parse(p.proposal_now)).toBe(24 * 60 * 60 * 1000);
    expect(p.preview.note).toMatch(/never moves real money/i);
    expect(p.preview.steps[2]!.amounts).toMatchObject({ kind: 'buy_in', amount_minor: '10000', direction: 'chips_to_player', paid_now: true, method: 'venmo', paired_payment_kind: 'payment_in' });
    expect(p.preview.steps[2]!.balance_delta).toMatchObject({ before_balance_minor: '0', after_balance_minor: '0', before_state: 'seated', after_state: 'playing' });
    expect(p.warnings.map(w => w.code)).toEqual(['timer_auto_start']);
    expect(await domainCounts(database.pool, banker.id)).toEqual({ sessions: 0, players: 0, seats: 0, entries: 0, events: 0 });

    // Approving two hours later still commits using frozen proposal_now so started_at matches preview.
    const approved = await runOp({ pool: database.pool, bankerId: banker.id, source: 'http', now: laterTime }, 'proposals.approve', { id: p.id, fingerprint: p.fingerprint, op_id: randomUUID() });
    expect(approved.proposal.status).toBe('approved');
    expect(approved.touched_sessions).toHaveLength(2);
    const state = await opOk<SessionState>(banker, 'sessions.get', { id: approved.step_results[0]!.session_id! });
    const lateGame = await opOk<SessionState>(banker, 'sessions.get', { id: approved.step_results[4]!.session_id! });
    expect(state.session).toMatchObject({ name: 'Friday Night', started_at: proposalTime });
    expect(lateGame.session.started_at).toBe(proposalTime);
    expect(state.players[0]).toMatchObject({ id: approved.step_results[1]!.player_id!, display_name: 'Maya', bought_in_minor: '10000', payment_in_minor: '10000', balance_minor: '0', state: 'playing' });
    expect(state.entries.find(e => e.kind === 'payment_in' && e.voids_entry_id === null && !state.entries.some(v => v.voids_entry_id === e.id))?.method).toBe('cash');
  });

  it('rejects invalid step references, duplicate names, disallowed ops, and out-of-range step counts with 0 writes', async () => {
    const banker = await signup();
    await opFail(await callOp(banker, 'proposals.create', { title: 'Empty', steps: [] }), 400, 'invalid_request');
    await opFail(await callOp(banker, 'proposals.create', { title: 'Too many', steps: Array.from({ length: 101 }, (_, i) => ({ op: 'players.create', input: { display_name: `P${i}` } })) }), 400, 'invalid_request');
    await opFail(await callOp(banker, 'proposals.create', { title: 'Denied op', steps: [{ op: 'entries.undo', input: {} }] }), 400, 'invalid_request');
    await opFail(await callOp(banker, 'proposals.create', { title: 'Self approve', steps: [{ op: 'proposals.approve', input: {} }] }), 400, 'invalid_request');
    await opFail(await callOp(banker, 'proposals.create', { title: 'Dup', steps: [{ name: 'a', op: 'players.create', input: { display_name: 'A' } }, { name: 'a', op: 'players.create', input: { display_name: 'B' } }] }), 400, 'duplicate_step_name');
    await opFail(await callOp(banker, 'proposals.create', { title: 'Forward', steps: [{ op: 'seats.add', input: { session_id: { step: 'later' }, new_player_name: 'A' } }, { name: 'later', op: 'sessions.create', input: { name: 'G', played_on: '2026-11-10', currency: 'USD' } }] }), 400, 'invalid_step_ref');
    await opFail(await callOp(banker, 'proposals.create', { title: 'Kind', steps: [{ name: 'g', op: 'sessions.create', input: { name: 'G', played_on: '2026-11-10', currency: 'USD' } }, { op: 'seats.add', input: { session_id: { step: 'g' }, player_id: { step: 'g' } } }] }), 400, 'invalid_step_ref');
    await opFail(await callOp(banker, 'proposals.create', { title: 'No pay', steps: [{ name: 'g', op: 'sessions.create', input: { name: 'G', played_on: '2026-11-10', currency: 'USD' } }, { name: 's', op: 'seats.add', input: { session_id: { step: 'g' }, new_player_name: 'A' } }, { name: 'b', op: 'entries.add', input: { session_id: { step: 'g' }, player_id: { step: 's' }, kind: 'buy_in', amount_minor: '1000', paid_now: false } }, { op: 'entries.delete', input: { session_id: { step: 'g' }, entry_id: { step: 'b', field: 'payment_entry_id' } } }] }), 400, 'invalid_step_ref');
    const protoErr = await opFail(await callOp(banker, 'proposals.create', { title: 'Proto key', steps: [{ name: 'g', op: 'sessions.create', input: { name: 'G', played_on: '2026-11-10', currency: 'USD' } }, { op: 'players.create', input: { display_name: 'A', toString: { step: 'g' } } }] }), 400, 'invalid_step_ref');
    expect(protoErr.error.message).toContain('does not accept a step reference');
    expect(await domainCounts(database.pool, banker.id)).toEqual({ sessions: 0, players: 0, seats: 0, entries: 0, events: 0 });
    expect((await opOk<{ total: number }>(banker, 'proposals.list', {})).total).toBe(0);
  });

  it('computes all five poker warning categories, orders destructive steps first, and never leaks share_token', async () => {
    const banker = await signup();
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Warn Game', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Alex' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Bea' });
    const alexId = game.players.find(p => p.display_name === 'Alex')!.id, beaId = game.players.find(p => p.display_name === 'Bea')!.id;
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: alexId, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: '2026-11-10T18:00:00Z' });
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: beaId, kind: 'buy_in', amount_minor: '5000', paid_now: false, occurred_at: '2026-11-10T18:00:00Z' });
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: alexId, kind: 'cash_out', amount_minor: '8000', paid_now: false, occurred_at: '2026-11-10T19:00:00Z' });
    game = await opOk<SessionState>(banker, 'sessions.share', { id: game.session.id, action: 'enable' });
    const secretToken = game.session.share_token!;

    const p = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Warnings and destructive order',
      steps: [
        { op: 'players.create', input: { display_name: 'Alex' } },
        { op: 'sessions.share', input: { id: game.session.id, action: 'rotate' } },
        { op: 'seats.remove', input: { session_id: game.session.id, player_id: beaId } },
        { op: 'sessions.close', input: { id: game.session.id, expected_revision: String(BigInt(game.revision) + 2n), accept_discrepancy_minor: '-2000' } },
        { op: 'sessions.delete', input: { id: game.session.id } },
      ],
    })).proposal;
    expect(p.preview.destructive_count).toBe(2);
    expect(p.preview.display_order).toEqual([2, 4, 0, 1, 3]);
    expect(new Set(p.warnings.map(w => w.code))).toEqual(new Set(['duplicate_roster_name', 'share_link_change', 'unsettled_debt_remove', 'chip_discrepancy', 'unsettled_debt_close', 'unsettled_debt_delete']));
    expect(p.warnings.find(w => w.code === 'chip_discrepancy')).toMatchObject({ severity: 'danger', amount_minor: '-2000' });
    expect(JSON.stringify(p)).not.toContain(secretToken);
  });

  it('pre-locks players then sessions in sorted order before proposal_rehearsal including step refs to earlier literal IDs', async () => {
    const banker = await signup();
    const g1 = (await opOk<SessionState>(banker, 'sessions.create', { name: 'G1', played_on: '2026-11-10', currency: 'USD' })).session.id;
    const g2 = (await opOk<SessionState>(banker, 'sessions.create', { name: 'G2', played_on: '2026-11-10', currency: 'USD' })).session.id;
    const pid = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'LockMe' })).player.id;
    await opOk(banker, 'seats.add', { session_id: g2, player_id: pid });
    const queries: { sql: string; params: unknown }[] = [];
    const origQuery = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: Parameters<typeof origQuery>) {
      if (typeof args[0] === 'string') queries.push({ sql: args[0], params: args[1] });
      return origQuery.apply(this, args);
    } as typeof origQuery);
    try {
      await opOk(banker, 'proposals.create', {
        title: 'Pre-lock via ref',
        steps: [
          { name: 'seat1', op: 'seats.add', input: { session_id: g1, player_id: pid } },
          { op: 'players.rename', input: { id: { step: 'seat1' }, display_name: 'LockMeRenamed' } },
        ],
      });
    } finally { spy.mockRestore(); }
    const savepointIdx = queries.findIndex(q => q.sql === 'SAVEPOINT proposal_rehearsal');
    const playerLockIdx = queries.findIndex(q => q.sql.includes('pg_advisory_xact_lock') && Array.isArray(q.params) && q.params[0] === `player:${banker.id}/${pid}`);
    const sessionLockIdx = queries.findIndex(q => q.sql.includes('FROM game_sessions') && q.sql.includes('ORDER BY id FOR UPDATE'));
    expect(savepointIdx).toBeGreaterThan(0);
    expect(playerLockIdx).toBeGreaterThanOrEqual(0);
    expect(sessionLockIdx).toBeGreaterThan(playerLockIdx);
    expect(sessionLockIdx).toBeLessThan(savepointIdx);
    expect(queries[sessionLockIdx]!.params).toEqual([banker.id, [g1, g2].sort()]);
  });

  // Intent (POB-37): proposals.create and proposals.approve support sessions.create initial seating
  // with step refs, player pre-locking, deterministic fingerprints, duplicate-name warnings, and stale refresh.
  it('stages, pre-locks, warns, detects staleness, and atomically approves sessions.create with player_ids and new_player_names', async () => {
    const banker = await signup();
    const existing = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'Maya' })).player.id;
    await opOk(banker, 'players.create', { display_name: 'DupName' });
    const beforeCounts = await domainCounts(database.pool, banker.id);

    const queries: { sql: string; params: unknown }[] = [];
    const origQuery = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: Parameters<typeof origQuery>) {
      if (typeof args[0] === 'string') queries.push({ sql: args[0], params: args[1] });
      return origQuery.apply(this, args);
    } as typeof origQuery);
    let staged!: ProposalRecord;
    try {
      staged = (await runOp({ pool: database.pool, bankerId: banker.id, source: 'http', now: '2026-11-10T18:00:00.000Z' }, 'proposals.create', {
        title: 'Start game with roster and new players',
        steps: [
          { name: 'alice', op: 'players.create', input: { display_name: 'Alice' } },
          { name: 'game', op: 'sessions.create', input: { name: 'Atomic Night', played_on: '2026-11-10', currency: 'USD', player_ids: [{ step: 'alice' }, existing], new_player_names: ['DupName', 'Bob'] } },
        ],
      })).proposal;
    } finally { spy.mockRestore(); }

    const savepointIdx = queries.findIndex(q => q.sql === 'SAVEPOINT proposal_rehearsal');
    const lockIdx = queries.findIndex(q => q.sql.includes('pg_advisory_xact_lock') && Array.isArray(q.params) && q.params[0] === `player:${banker.id}/${existing}`);
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(lockIdx).toBeLessThan(savepointIdx);
    expect(await domainCounts(database.pool, banker.id)).toEqual(beforeCounts);
    expect(staged.preview.steps[1]!.amounts).toMatchObject({ seated_player_count: 4 });
    expect(staged.warnings.map(w => w.code)).toEqual(['duplicate_roster_name']);
    expect(staged.warnings[0]!.player_id).toBe('new:player:1:0');

    const approved = await runOp({ pool: database.pool, bankerId: banker.id, source: 'http', now: '2026-11-10T20:00:00.000Z' }, 'proposals.approve', {
      id: staged.id, fingerprint: staged.fingerprint, op_id: randomUUID(),
    });
    const session = await opOk<SessionState>(banker, 'sessions.get', { id: approved.step_results[1]!.session_id! });
    expect(session.players.map(p => p.display_name)).toEqual(['Alice', 'Maya', 'DupName', 'Bob']);

    await opFail(await callOp(banker, 'proposals.create', {
      title: 'Ref rejected in new_player_names',
      steps: [
        { name: 'p', op: 'players.create', input: { display_name: 'P' } },
        { op: 'sessions.create', input: { name: 'Bad', played_on: '2026-11-10', currency: 'USD', new_player_names: [{ step: 'p' }] } },
      ],
    }), 400, 'invalid_step_ref');

    const staleTarget = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Check stale player_ids',
      steps: [{ op: 'sessions.create', input: { name: 'Stale Check', played_on: '2026-11-10', currency: 'USD', player_ids: [existing] } }],
    })).proposal;
    await opOk(banker, 'players.rename', { id: existing, display_name: 'Maya Renamed' });
    const staleRes = await opFail(await callOp(banker, 'proposals.approve', { id: staleTarget.id, fingerprint: staleTarget.fingerprint, op_id: randomUUID() }), 409, 'proposal_stale');
    expect((staleRes.error.details?.refreshed_proposal as ProposalRecord).id).not.toBe(staleTarget.id);
  });
});

// Intent (approved proposals): 4th-step failure at rehearsal OR approve rolls back all prior steps and saves 0 rows.
describe('4th-step failure rollback', () => {
  it('saves 0 rows when step 4 fails during rehearsal and when step 4 fails at approval time', async () => {
    const banker = await signup();
    const failCreate = await opFail(await callOp(banker, 'proposals.create', {
      title: 'Fails step 4 at rehearsal',
      steps: [
        { name: 'g', op: 'sessions.create', input: { name: 'Bad Rehearsal', played_on: '2026-11-10', currency: 'USD' } },
        { name: 's', op: 'seats.add', input: { session_id: { step: 'g' }, new_player_name: 'Leo' } },
        { op: 'entries.add', input: { session_id: { step: 'g' }, player_id: { step: 's' }, kind: 'buy_in', amount_minor: '5000', paid_now: false } },
        { name: 'bad_close', op: 'sessions.close', input: { id: { step: 'g' }, expected_revision: '3' } },
      ],
    }), 409, 'players_active');
    expect(failCreate.error.details?.failed_step).toMatchObject({ index: 3, step_number: 4, name: 'bad_close', op: 'sessions.close', code: 'players_active' });
    expect(await domainCounts(database.pool, banker.id)).toEqual({ sessions: 0, players: 0, seats: 0, entries: 0, events: 0 });

    let existing = await opOk<SessionState>(banker, 'sessions.create', { name: 'Existing', played_on: '2026-11-10', currency: 'USD' });
    existing = await opOk<SessionState>(banker, 'seats.add', { session_id: existing.session.id, new_player_name: 'June' });
    existing = await opOk<SessionState>(banker, 'entries.add', { session_id: existing.session.id, player_id: existing.players[0]!.id, kind: 'buy_in', amount_minor: '4000', paid_now: false });
    const entryId = existing.entries[0]!.id;

    const staged = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Fails step 4 at approve',
      steps: [
        { name: 'g2', op: 'sessions.create', input: { name: 'Should Rollback', played_on: '2026-11-10', currency: 'USD' } },
        { name: 's2', op: 'seats.add', input: { session_id: { step: 'g2' }, new_player_name: 'Ghost' } },
        { op: 'entries.add', input: { session_id: { step: 'g2' }, player_id: { step: 's2' }, kind: 'buy_in', amount_minor: '2500', paid_now: true, method: 'cash' } },
        { name: 'edit_june', op: 'entries.edit', input: { session_id: existing.session.id, entry_id: entryId, replacement_amount_minor: '6000' } },
      ],
    })).proposal;
    await opOk(banker, 'entries.delete', { session_id: existing.session.id, entry_id: entryId });
    const beforeCounts = await domainCounts(database.pool, banker.id);

    const failApprove = await opFail(await callOp(banker, 'proposals.approve', { id: staged.id, fingerprint: staged.fingerprint, op_id: randomUUID() }), 409, 'proposal_step_failed');
    expect(failApprove.error.message).toContain('Step 4');
    expect(failApprove.error.details?.failed_step).toMatchObject({ index: 3, step_number: 4, name: 'edit_june', op: 'entries.edit', code: 'already_voided' });
    expect(failApprove.error.details?.refreshed_proposal).toBeNull();
    expect(await domainCounts(database.pool, banker.id)).toEqual(beforeCounts);
  });
});

// Intent (approved proposals): intervening edit returns 409 + refreshed proposal; revision change invalidates discrepancy-close consent.
describe('stale record refresh and discrepancy-close invalidation', () => {
  it('returns 409 and a refreshed proposal after an intervening edit and commits only the refreshed approval', async () => {
    const banker = await signup();
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Friday Night', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Maya' });
    const mayaId = game.players[0]!.id;
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: mayaId, kind: 'buy_in', amount_minor: '10000', paid_now: false });

    const p1 = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Cash out Maya',
      steps: [{ op: 'entries.add', input: { session_id: game.session.id, player_id: mayaId, kind: 'cash_out', amount_minor: '12000', paid_now: false } }],
    })).proposal;
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: mayaId, kind: 'buy_in', amount_minor: '5000', paid_now: false });
    const countsBefore = await domainCounts(database.pool, banker.id);

    const stale = await opFail(await callOp(banker, 'proposals.approve', { id: p1.id, fingerprint: p1.fingerprint, op_id: randomUUID() }), 409, 'proposal_stale');
    expect(await domainCounts(database.pool, banker.id)).toEqual(countsBefore);
    const refreshed = stale.error.details?.refreshed_proposal as ProposalRecord;
    expect(refreshed.id).not.toBe(p1.id);
    expect(refreshed.fingerprint).not.toBe(p1.fingerprint);
    expect(refreshed.preview.steps[0]!.balance_delta).toMatchObject({ before_balance_minor: '15000', after_balance_minor: '3000' });

    await opFail(await callOp(banker, 'proposals.approve', { id: p1.id, fingerprint: p1.fingerprint, op_id: randomUUID() }), 409, 'proposal_replaced');
    await opFail(await callOp(banker, 'proposals.approve', { id: refreshed.id, fingerprint: p1.fingerprint, op_id: randomUUID() }), 409, 'fingerprint_mismatch');
    await opOk<ProposalApprovalResult>(banker, 'proposals.approve', { id: refreshed.id, fingerprint: refreshed.fingerprint, op_id: randomUUID() });
    expect((await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id })).players[0]!.balance_minor).toBe('3000');
  });

  it('invalidates discrepancy-close consent on any revision change (unchanged or altered discrepancy)', async () => {
    const banker = await signup();
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Shortfall Game', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Theo' });
    const theoId = game.players[0]!.id;
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: theoId, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash' });
    game = await opOk<SessionState>(banker, 'entries.add', { session_id: game.session.id, player_id: theoId, kind: 'cash_out', amount_minor: '8000', paid_now: true, method: 'cash' });

    const p1 = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Close with $20 shortfall',
      steps: [{ op: 'sessions.close', input: { id: game.session.id, expected_revision: game.revision, accept_discrepancy_minor: '-2000' } }],
    })).proposal;
    const updated = await opOk<SessionState>(banker, 'sessions.update', { id: game.session.id, location: 'Back room' });
    const stale1 = await opFail(await callOp(banker, 'proposals.approve', { id: p1.id, fingerprint: p1.fingerprint, op_id: randomUUID() }), 409, 'proposal_stale');
    expect((await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id })).session.status).toBe('open');
    const p2 = stale1.error.details?.refreshed_proposal as ProposalRecord;
    expect(p2.fingerprint).not.toBe(p1.fingerprint);
    expect(p2.steps[0]!.input.expected_revision).toBe(updated.revision);

    const cashOutEntry = updated.entries.find(e => e.kind === 'cash_out')!;
    await opOk(banker, 'entries.edit', { session_id: game.session.id, entry_id: cashOutEntry.id, replacement_amount_minor: '7000' });
    const stale2 = await opFail(await callOp(banker, 'proposals.approve', { id: p2.id, fingerprint: p2.fingerprint, op_id: randomUUID() }), 409, 'proposal_stale');
    expect((await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id })).session.status).toBe('open');
    const p3 = stale2.error.details?.refreshed_proposal as ProposalRecord;
    expect(p3.warnings.find(w => w.code === 'chip_discrepancy')?.amount_minor).toBe('-3000');

    await opOk<ProposalApprovalResult>(banker, 'proposals.approve', { id: p3.id, fingerprint: p3.fingerprint, op_id: randomUUID() });
    const closed = await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id });
    expect(closed.session).toMatchObject({ status: 'closed', closed_balanced: false });
    expect(closed.totals.discrepancy_minor).toBe('-3000');
  });
});

// Intent (approved proposals): repeat and concurrent approves save once; same op_id returns first result idempotently.
describe('concurrent and repeat approve idempotency', () => {
  it('returns the exact first result on sequential and concurrent same-op_id replays and saves once under distinct-op_id races', async () => {
    const banker = await signup();
    const p1 = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Concurrent same op_id',
      steps: [{ name: 'g', op: 'sessions.create', input: { name: 'Race 1', played_on: '2026-11-10', currency: 'USD' } }, { op: 'seats.add', input: { session_id: { step: 'g' }, new_player_name: 'Sam' } }],
    })).proposal;
    const sharedOpId = randomUUID();
    const concurrentSame = await Promise.all(Array.from({ length: 4 }, () => callOp(banker, 'proposals.approve', { id: p1.id, fingerprint: p1.fingerprint, op_id: sharedOpId })));
    const bodies = await Promise.all(concurrentSame.map(async res => { expect(res.status).toBe(200); return await res.json() as ProposalApprovalResult; }));
    for (const body of bodies) expect(body).toEqual(bodies[0]);
    expect(await opOk<ProposalApprovalResult>(banker, 'proposals.approve', { id: p1.id, fingerprint: p1.fingerprint, op_id: sharedOpId })).toEqual(bodies[0]);
    expect(await domainCounts(database.pool, banker.id)).toEqual({ sessions: 1, players: 1, seats: 1, entries: 0, events: 1 });
    await opFail(await callOp(banker, 'proposals.approve', { id: p1.id, fingerprint: '0'.repeat(64), op_id: sharedOpId }), 409, 'idempotency_mismatch');

    const p2 = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', { title: 'Race distinct', steps: [{ op: 'players.create', input: { display_name: 'Unique Once' } }] })).proposal;
    await opFail(await callOp(banker, 'proposals.approve', { id: p2.id, fingerprint: p2.fingerprint, op_id: sharedOpId }), 409, 'idempotency_mismatch');
    const race = await Promise.all(Array.from({ length: 3 }, () => callOp(banker, 'proposals.approve', { id: p2.id, fingerprint: p2.fingerprint, op_id: randomUUID() })));
    expect(race.map(r => r.status).sort()).toEqual([200, 409, 409]);
    for (const res of race.filter(r => r.status === 409)) expect(((await res.json()) as ErrorBody).error.code).toBe('proposal_already_approved');
    expect((await domainCounts(database.pool, banker.id)).players).toBe(2);
  });
});

// Intent (approved proposals): enforce forged fingerprint refusal, cross-banker isolation, assistant boundaries, lifecycle, expiry, and paging.
describe('security boundaries, assistant rules, lifecycle, and paging', () => {
  it('enforces forged fingerprint, cross-banker isolation, assistant restrictions, cancel, replacement, 24h expiry, and paging', async () => {
    const a = await signup(), b = await signup();
    const first = (await runOp({ pool: database.pool, bankerId: a.id, source: 'assistant', now: '2026-11-10T10:00:00.000Z' }, 'proposals.create', {
      title: 'Assistant proposal 1', steps: [{ op: 'players.create', input: { display_name: 'Rory' } }],
    })).proposal;
    expect(first.created_by_source).toBe('assistant');
    expect((await domainCounts(database.pool, a.id)).players).toBe(0);

    const sqls: string[] = [];
    const origQuery = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: Parameters<typeof origQuery>) {
      if (typeof args[0] === 'string') sqls.push(args[0]);
      return origQuery.apply(this, args);
    } as typeof origQuery);
    try {
      expect((await runOp({ pool: database.pool, bankerId: a.id, source: 'assistant' }, 'proposals.show', { id: first.id })).proposal.id).toBe(first.id);
      expect((await runOp({ pool: database.pool, bankerId: a.id, source: 'assistant' }, 'proposals.list', {})).total).toBe(1);
    } finally { spy.mockRestore(); }
    expect(sqls.filter(sql => sql.includes('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'))).toHaveLength(2);
    await expect(runOp({ pool: database.pool, bankerId: a.id, source: 'assistant' }, 'proposals.approve', { id: first.id, fingerprint: first.fingerprint, op_id: randomUUID() })).rejects.toMatchObject({ status: 403, code: 'assistant_write_forbidden' });
    await expect(runOp({ pool: database.pool, bankerId: a.id, source: 'assistant' }, 'proposals.cancel', { id: first.id })).rejects.toMatchObject({ status: 403, code: 'assistant_write_forbidden' });

    await opFail(await callOp(null, 'proposals.list', {}), 401, 'unauthorized');
    await opFail(await callOp(null, 'proposals.approve', { id: first.id, fingerprint: first.fingerprint, op_id: randomUUID() }), 401, 'unauthorized');
    await opFail(await callOp(a, 'proposals.approve', { id: first.id, fingerprint: first.fingerprint, op_id: randomUUID() }, { 'X-PB-Expected-Banker-ID': b.id }), 409, 'account_changed');
    await opFail(await callOp(a, 'proposals.approve', { id: first.id, fingerprint: 'f'.repeat(64), op_id: randomUUID() }), 409, 'fingerprint_mismatch');
    expect((await opOk<{ total: number }>(b, 'proposals.list', {})).total).toBe(0);
    await opFail(await callOp(b, 'proposals.show', { id: first.id }), 404, 'not_found');
    await opFail(await callOp(b, 'proposals.cancel', { id: first.id }), 404, 'not_found');
    await opFail(await callOp(b, 'proposals.approve', { id: first.id, fingerprint: first.fingerprint, op_id: randomUUID() }), 404, 'not_found');

    const expiredAt = '2026-11-11T10:00:00.000Z';
    expect((await runOp({ pool: database.pool, bankerId: a.id, source: 'cli', now: expiredAt }, 'proposals.show', { id: first.id })).proposal.is_expired).toBe(true);
    await expect(runOp({ pool: database.pool, bankerId: a.id, source: 'cli', now: expiredAt }, 'proposals.approve', { id: first.id, fingerprint: first.fingerprint, op_id: randomUUID() })).rejects.toMatchObject({ status: 409, code: 'proposal_expired' });

    const second = (await opOk<{ proposal: ProposalRecord }>(a, 'proposals.create', { title: 'Replacement', steps: [{ op: 'players.create', input: { display_name: 'Nora' } }] })).proposal;
    expect((await opOk<{ proposal: ProposalRecord }>(a, 'proposals.show', { id: first.id })).proposal).toMatchObject({ status: 'replaced', replaced_by_id: second.id });
    await expect(database.pool.query(
      `INSERT INTO proposals(id,banker_id,title,status,proposal_now,steps,preview,warnings,fingerprint,expires_at)
       VALUES ($1,$2,'Dup','waiting',now(),'[{"op":"players.create","input":{"display_name":"X"}}]'::jsonb,'{}'::jsonb,'[]'::jsonb,$3,now() + interval '1 day')`,
      [randomUUID(), a.id, 'a'.repeat(64)],
    )).rejects.toMatchObject({ code: '23505' });
    const bProp = (await opOk<{ proposal: ProposalRecord }>(b, 'proposals.create', { title: 'Banker B', steps: [{ op: 'players.create', input: { display_name: 'Zoe' } }] })).proposal;
    await expect(database.pool.query('UPDATE proposals SET replaced_by_id = $1 WHERE id = $2', [bProp.id, first.id])).rejects.toMatchObject({ code: '23503' });

    const cancelled = (await opOk<{ proposal: ProposalRecord }>(a, 'proposals.cancel', { id: second.id })).proposal;
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect(cancelled.cancelled_at).not.toBeNull();
    await opFail(await callOp(a, 'proposals.approve', { id: second.id, fingerprint: second.fingerprint, op_id: randomUUID() }), 409, 'proposal_cancelled');
    await opFail(await callOp(a, 'proposals.cancel', { id: second.id }), 409, 'proposal_not_waiting');

    const extraIds = [first.id, second.id];
    for (let i = 0; i < 3; i++) extraIds.push((await opOk<{ proposal: ProposalRecord }>(a, 'proposals.create', { title: `Paged ${i}`, steps: [{ op: 'players.create', input: { display_name: `P${i}` } }] })).proposal.id);
    const walked: string[] = [];
    let pageToken: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await opOk<{ proposals: ProposalSummary[]; total: number; has_more: boolean; next_page_token: string | null }>(a, 'proposals.list', { limit: 2, ...(pageToken ? { page_token: pageToken } : {}) });
      expect(page.total).toBe(5);
      walked.push(...page.proposals.map(item => item.id));
      if (!page.has_more) break;
      pageToken = page.next_page_token!;
    }
    expect(new Set(walked)).toEqual(new Set(extraIds));
    expect(walked).toHaveLength(5);
    expect((await opOk<{ total: number }>(a, 'proposals.list', { status: 'waiting' })).total).toBe(1);
  });
});

// Intent (approved proposals): existing routes work before and after strictly additive migration 0004_proposals.sql.
describe('pre-migration compatibility before and after 0004_proposals.sql', () => {
  let compatDb: Awaited<ReturnType<typeof testDatabase>>;
  let preDir: string;
  beforeAll(async () => {
    await mkdir('.cache', { recursive: true });
    preDir = await mkdtemp(resolve('.cache/migrations-pre0004-'));
    for (const file of ['0001_foundation.sql', '0002_deletions.sql', '0003_perf_indexes.sql']) await copyFile(resolve('migrations', file), resolve(preDir, file));
    compatDb = await testDatabase({ migrationDirectory: preDir });
  });
  afterAll(async () => { await compatDb?.stop(); await withShutdownDeadline('Pre-0004 fixture cleanup', () => rm(preDir, { recursive: true, force: true })); });

  it('serves existing routes before migration 0004 and preserves data and routes after applying 0004', async () => {
    const compatApp = createApp(compatDb.pool, { origin });
    const banker = await signup(compatApp);
    expect((await compatDb.pool.query("SELECT to_regclass('public.proposals') AS t")).rows[0]!.t).toBeNull();
    const createRes = await compatApp.request(`${origin}/api/sessions`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', cookie: banker.cookie },
      body: JSON.stringify({ op_id: randomUUID(), name: 'Pre-0004 Game', played_on: '2026-11-10', currency: 'USD' }),
    });
    expect(createRes.status).toBe(200);
    const created = await createRes.json() as SessionState;
    const kaiId = (await opOk<SessionState>(banker, 'seats.add', { session_id: created.session.id, new_player_name: 'Kai' }, compatApp)).players[0]!.id;
    await opOk(banker, 'entries.add', { session_id: created.session.id, player_id: kaiId, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'cash' }, compatApp);

    await migrate(compatDb.pool);
    expect((await compatDb.pool.query("SELECT to_regclass('public.proposals') AS t")).rows[0]!.t).toBe('proposals');
    expect((await opOk<SessionState>(banker, 'sessions.get', { id: created.session.id }, compatApp)).players[0]).toMatchObject({ id: kaiId, bought_in_minor: '5000', payment_in_minor: '5000', balance_minor: '0' });
    const staged = (await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', {
      title: 'Post-0004 cash out', steps: [{ op: 'entries.add', input: { session_id: created.session.id, player_id: kaiId, kind: 'cash_out', amount_minor: '7500', paid_now: false } }],
    }, compatApp)).proposal;
    await opOk<ProposalApprovalResult>(banker, 'proposals.approve', { id: staged.id, fingerprint: staged.fingerprint, op_id: randomUUID() }, compatApp);
    expect((await opOk<SessionState>(banker, 'sessions.get', { id: created.session.id }, compatApp)).players[0]!.cashed_out_minor).toBe('7500');
  });
});
