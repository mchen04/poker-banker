import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate';
import { withShutdownDeadline } from '../scripts/owned-process';
import type { SessionState } from '../src/domain/session';
import { createApp } from '../src/server/app';
import {
  runOp, type OpName, type ProposalApprovalResult, type ProposalRecord,
  type ProposalStep, type ProposalUndoResult,
} from '../src/server/ops/index';
import { testDatabase } from './database';

type Account = { id: string; username: string; cookie: string };
type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };
let database: Awaited<ReturnType<typeof testDatabase>>;
let app: ReturnType<typeof createApp>;
const origin = 'https://proposal-undo.test';
const errors: unknown[] = [];

beforeAll(async () => { database = await testDatabase(); app = createApp(database.pool, { origin, onError: error => errors.push(error) }); });
afterAll(async () => { await database?.stop(); expect(errors).toEqual([]); });

async function signup(targetApp = app): Promise<Account> {
  const res = await targetApp.request(`${origin}/api/auth/signup`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: `undo-${randomUUID().slice(0, 14)}`, password: randomUUID() }),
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
async function stageAndApprove(banker: Account, title: string, steps: ProposalStep[], now?: string, targetApp = app) {
  const created = now
    ? await runOp({ pool: database.pool, bankerId: banker.id, source: 'http', now }, 'proposals.create', { title, steps })
    : await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.create', { title, steps }, targetApp);
  return now
    ? runOp({ pool: database.pool, bankerId: banker.id, source: 'http', now }, 'proposals.approve', { id: created.proposal.id, fingerprint: created.proposal.fingerprint, op_id: randomUUID() })
    : opOk<ProposalApprovalResult>(banker, 'proposals.approve', { id: created.proposal.id, fingerprint: created.proposal.fingerprint, op_id: randomUUID() }, targetApp);
}
function derivedSession(state: SessionState, opts: { ignoreShare?: boolean; ignoreRemoved?: boolean } = {}) {
  const { updated_at: _u, created_at: _c, share_token, ...session } = state.session;
  return {
    session: opts.ignoreShare ? session : { ...session, share_token },
    timing: { started_at: state.timing.started_at, ended_at: state.timing.ended_at },
    totals: state.totals,
    // Omit wall-clock-dependent duration_ms only when an open interval is actively ticking against server_now.
    players: state.players.map(({ performance: _p, duration_ms, ...player }) => ({
      ...player,
      ...(player.intervals.some(iv => iv.ended_at === null) ? {} : { duration_ms }),
    })),
    ...(opts.ignoreRemoved ? {} : { removed_players: state.removed_players.map(({ id, display_name }) => ({ id, display_name })) }),
  };
}
async function assertAppendOnlyIntact(pool: pg.Pool, bankerId: string) {
  const sample = await pool.query<{ id: string }>('SELECT id FROM ledger_entries WHERE banker_id = $1 LIMIT 1', [bankerId]);
  if (sample.rows[0]) {
    await expect(pool.query('UPDATE ledger_entries SET amount_minor = amount_minor + 1 WHERE id = $1', [sample.rows[0].id])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query('DELETE FROM ledger_entries WHERE id = $1', [sample.rows[0].id])).rejects.toMatchObject({ code: '23514' });
  }
  expect((await pool.query("SELECT tgname FROM pg_trigger WHERE tgname = 'ledger_append_only' AND NOT tgisinternal")).rows)
    .toEqual([{ tgname: 'ledger_append_only' }]);
}
async function rowSnapshot(pool: pg.Pool, bankerId: string) {
  return (await pool.query<{ sessions: number; players: number; seats: number; entries: number; events: number; removals: number; undo_records: number }>(
    `SELECT (SELECT count(*)::int FROM game_sessions WHERE banker_id = $1) AS sessions,
      (SELECT count(*)::int FROM players WHERE banker_id = $1) AS players,
      (SELECT count(*)::int FROM session_players WHERE banker_id = $1) AS seats,
      (SELECT count(*)::int FROM ledger_entries WHERE banker_id = $1) AS entries,
      (SELECT count(*)::int FROM session_events WHERE banker_id = $1) AS events,
      (SELECT count(*)::int FROM session_player_removals WHERE banker_id = $1) AS removals,
      (SELECT count(*)::int FROM proposal_undo_records WHERE banker_id = $1) AS undo_records`, [bankerId],
  )).rows[0]!;
}

describe('every mutating op applies and undoes to identical derived state', () => {
  it('verifies all 20 proposable mutating ops, --dry-run (0 writes), and append-only trigger enforcement', async () => {
    const banker = await signup();
    const t0 = '2026-11-10T18:00:00.000Z', t1 = '2026-11-10T19:00:00.000Z', t2 = '2026-11-10T20:00:00.000Z';

    const expectApplyAndUndoSession = async (
      sid: string, playerId: string, title: string, steps: ProposalStep[],
      opts: { ignoreShare?: boolean; afterApproveCheck?: () => Promise<void> } = {},
    ) => {
      const beforeS = await opOk<SessionState>(banker, 'sessions.get', { id: sid });
      const beforeP = await opOk<{ cumulative: unknown; outstanding: unknown }>(banker, 'players.get', { id: playerId });
      const beforeR = await opOk(banker, 'players.report', { id: playerId, group: 'overall' });
      const beforeRoster = await opOk<{ players: unknown[] }>(banker, 'players.list', {});
      const approved = await stageAndApprove(banker, title, steps);
      if (opts.afterApproveCheck) await opts.afterApproveCheck();
      const countsBeforeDry = await rowSnapshot(database.pool, banker.id);
      const revBeforeDry = (await opOk<SessionState>(banker, 'sessions.get', { id: sid }).catch(() => null))?.revision ?? null;
      const dry = await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: approved.proposal.id, dry_run: true });
      expect(dry).toMatchObject({ dry_run: true, already_undone: false });
      expect(dry.actions).toHaveLength(steps.length);
      expect(await rowSnapshot(database.pool, banker.id)).toEqual(countsBeforeDry);
      if (revBeforeDry !== null) expect((await opOk<SessionState>(banker, 'sessions.get', { id: sid })).revision).toBe(revBeforeDry);
      expect((await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.show', { id: approved.proposal.id })).proposal.status).toBe('approved');

      const undone = await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: approved.proposal.id });
      expect(undone).toMatchObject({ dry_run: false, already_undone: false });
      expect(undone.proposal).toMatchObject({ status: 'undone', can_undo: false });
      const afterS = await opOk<SessionState>(banker, 'sessions.get', { id: sid });
      expect(BigInt(afterS.revision)).toBeGreaterThan(BigInt(approved.touched_sessions.find(s => s.id === sid)!.after_revision));
      expect(derivedSession(afterS, { ignoreShare: opts.ignoreShare })).toEqual(derivedSession(beforeS, { ignoreShare: opts.ignoreShare }));
      expect(await opOk(banker, 'players.report', { id: playerId, group: 'overall' })).toEqual(beforeR);
      expect((await opOk<{ players: unknown[] }>(banker, 'players.list', {})).players).toEqual(beforeRoster.players);
      const afterP = await opOk<{ cumulative: unknown; outstanding: unknown }>(banker, 'players.get', { id: playerId });
      expect({ cumulative: afterP.cumulative, outstanding: afterP.outstanding }).toEqual({ cumulative: beforeP.cumulative, outstanding: beforeP.outstanding });
      return { afterS, undone };
    };

    const pCreate = await stageAndApprove(banker, 'Create Bob', [{ op: 'players.create', input: { display_name: 'Bob' } }]);
    await opOk(banker, 'proposals.undo', { id: pCreate.proposal.id });
    await opFail(await callOp(banker, 'players.get', { id: pCreate.step_results[0]!.player_id! }), 404, 'not_found');
    expect((await opOk<{ players: unknown[] }>(banker, 'players.list', {})).players).toEqual([]);

    const sCreate = await stageAndApprove(banker, 'Create Temp', [{ op: 'sessions.create', input: { name: 'Temp Game', played_on: '2026-11-10', currency: 'USD', location: 'Den', game: 'PLO' } }]);
    await opOk(banker, 'proposals.undo', { id: sCreate.proposal.id });
    await opFail(await callOp(banker, 'sessions.get', { id: sCreate.step_results[0]!.session_id! }), 404, 'not_found');
    expect(await opOk(banker, 'suggestions.list', {})).toEqual({ locations: [], games: [] });

    // Intent (POB-37): undoing sessions.create with initial players soft-deletes the session and newly created players while keeping existing players intact and blocking conflicts.
    const existingForBatch = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'KeepMe' })).player;
    const rosterBeforeBatch = (await opOk<{ players: unknown[] }>(banker, 'players.list', {})).players;
    const batchCreate = await stageAndApprove(banker, 'Create 3-player game', [{
      op: 'sessions.create',
      input: { name: 'Batch Undo Game', played_on: '2026-11-10', currency: 'USD', player_ids: [existingForBatch.id], new_player_names: ['UndoNewA', 'UndoNewB'] },
    }]);
    const batchSession = await opOk<SessionState>(banker, 'sessions.get', { id: batchCreate.step_results[0]!.session_id! });
    const createdBatchPlayerIds = batchSession.players.filter(p => p.id !== existingForBatch.id).map(p => p.id);
    expect(createdBatchPlayerIds).toHaveLength(2);
    const batchDry = await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: batchCreate.proposal.id, dry_run: true });
    expect(batchDry.actions[0]!.details).toEqual({ soft_deleted_new_player_ids: createdBatchPlayerIds });
    await opOk(banker, 'proposals.undo', { id: batchCreate.proposal.id });
    await opFail(await callOp(banker, 'sessions.get', { id: batchSession.session.id }), 404, 'not_found');
    for (const pid of createdBatchPlayerIds) await opFail(await callOp(banker, 'players.get', { id: pid }), 404, 'not_found');
    expect((await opOk<{ players: unknown[] }>(banker, 'players.list', {})).players).toEqual(rosterBeforeBatch);

    const conflictBatch = await stageAndApprove(banker, 'Create game with later-used player', [{
      op: 'sessions.create', input: { name: 'Conflict Batch Game', played_on: '2026-11-10', currency: 'USD', new_player_names: ['BusyNew'] },
    }]);
    const busyNewId = (await opOk<SessionState>(banker, 'sessions.get', { id: conflictBatch.step_results[0]!.session_id! })).players[0]!.id;
    const otherGame = await opOk<SessionState>(banker, 'sessions.create', { name: 'Later Active Game', played_on: '2026-11-11', currency: 'USD', player_ids: [busyNewId] });
    const conflictRes = await opFail(await callOp(banker, 'proposals.undo', { id: conflictBatch.proposal.id }), 409, 'proposal_undo_conflict');
    expect(JSON.stringify(conflictRes.error.details?.changed_since)).toContain(otherGame.session.id);
    await opOk(banker, 'sessions.delete', { id: otherGame.session.id });
    await opOk(banker, 'proposals.undo', { id: conflictBatch.proposal.id });
    await opOk(banker, 'players.delete', { id: existingForBatch.id });

    const maya = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'Maya' })).player;
    const leo = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'Leo' })).player;
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Main Game', played_on: '2026-11-10', currency: 'USD', location: 'Mikes', game: 'NLH', big_blind_minor: '200' });
    const sid = game.session.id;
    await opOk(banker, 'seats.add', { session_id: sid, player_id: maya.id });

    const { afterS: afterUpdate } = await expectApplyAndUndoSession(sid, maya.id, 'Update details', [
      { op: 'sessions.update', input: { id: sid, name: 'Renamed Night', played_on: '2026-11-11', location: 'Club', game: 'PLO', big_blind_minor: '500' } },
    ]);
    expect(afterUpdate.events[0]).toMatchObject({ kind: 'details_changed' });

    const { afterS: afterStart } = await expectApplyAndUndoSession(sid, maya.id, 'Start timer', [{ op: 'sessions.start', input: { id: sid } }]);
    expect(afterStart.session.started_at).toBeNull();
    expect(afterStart.events[0]).toMatchObject({ kind: 'timing_corrected' });

    const { afterS: afterAutoBuyIn } = await expectApplyAndUndoSession(sid, maya.id, 'Auto-start buy-in', [
      { op: 'entries.add', input: { session_id: sid, player_id: maya.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'venmo', occurred_at: t0 } },
    ], {
      afterApproveCheck: async () => { expect((await opOk<SessionState>(banker, 'sessions.get', { id: sid })).session.started_at).toBe(t0); },
    });
    expect(afterAutoBuyIn.session.started_at).toBeNull();

    await opOk(banker, 'entries.add', { session_id: sid, player_id: maya.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'venmo', occurred_at: t0 });
    game = await opOk<SessionState>(banker, 'entries.add', { session_id: sid, player_id: maya.id, kind: 'cash_out', amount_minor: '14000', paid_now: false, occurred_at: t1 });
    const cashOutId = game.entries.find(e => e.kind === 'cash_out')!.id;
    const payInId = game.entries.find(e => e.kind === 'payment_in')!.id;

    await expectApplyAndUndoSession(sid, maya.id, 'Timing tweak', [{ op: 'sessions.timing', input: { id: sid, started_at: '2026-11-10T17:30:00Z', ended_at: t2 } }]);
    await expectApplyAndUndoSession(sid, maya.id, 'Zero cash-out + payment + expense', [
      { op: 'entries.add', input: { session_id: sid, player_id: maya.id, kind: 'cash_out', amount_minor: '0', paid_now: false, occurred_at: t2 } },
      { op: 'entries.add', input: { session_id: sid, player_id: maya.id, kind: 'payment_out', amount_minor: '4000', method: 'zelle' } },
      { op: 'entries.add', input: { session_id: sid, player_id: maya.id, kind: 'expense', amount_minor: '1500', note: 'Pizza' } },
    ]);
    await expectApplyAndUndoSession(sid, maya.id, 'Edit cash_out & payment', [
      { op: 'entries.edit', input: { session_id: sid, entry_id: cashOutId, replacement_amount_minor: '16000', replacement_occurred_at: '2026-11-10T19:30:00Z' } },
      { op: 'entries.edit', input: { session_id: sid, entry_id: payInId, replacement_method: 'cash' } },
    ]);

    game = await opOk<SessionState>(banker, 'sessions.get', { id: sid });
    const livePayInId = game.entries.find(e => e.kind === 'payment_in' && e.voids_entry_id === null && !game.entries.some(v => v.voids_entry_id === e.id))!.id;
    await expectApplyAndUndoSession(sid, maya.id, 'Delete entry', [{ op: 'entries.delete', input: { session_id: sid, entry_id: livePayInId } }]);

    const expState = await opOk<SessionState>(banker, 'entries.add', { session_id: sid, player_id: maya.id, kind: 'expense', amount_minor: '500', note: 'Water' });
    const expId = expState.entries.find(e => e.kind === 'expense')!.id;
    await opOk(banker, 'entries.delete', { session_id: sid, entry_id: expId });
    await expectApplyAndUndoSession(sid, maya.id, 'Restore entry', [{ op: 'entries.restore', input: { session_id: sid, entry_id: expId } }]);

    await expectApplyAndUndoSession(sid, maya.id, 'Seat existing Leo', [{ op: 'seats.add', input: { session_id: sid, player_id: leo.id } }]);
    const newSeat = await expectApplyAndUndoSession(sid, maya.id, 'Seat new Sam', [{ op: 'seats.add', input: { session_id: sid, new_player_name: 'Sam' } }]);
    await opFail(await callOp(banker, 'players.get', { id: newSeat.undone.actions[0]!.player_id! }), 404, 'not_found');
    await expectApplyAndUndoSession(sid, maya.id, 'Remove Maya', [{ op: 'seats.remove', input: { session_id: sid, player_id: maya.id } }]);

    // seats.restore on a soft-deleted removed player undoes both seat and auto-restored player deletion, while keeping future manual restore intact.
    await opOk(banker, 'seats.add', { session_id: sid, player_id: leo.id });
    await opOk(banker, 'entries.add', { session_id: sid, player_id: leo.id, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'cash', occurred_at: t0 });
    await opOk(banker, 'seats.remove', { session_id: sid, player_id: leo.id });
    await opOk(banker, 'players.delete', { id: leo.id });
    const beforeSeatRestore = await opOk<SessionState>(banker, 'sessions.get', { id: sid });
    const srApp = await stageAndApprove(banker, 'Restore Leo seat', [{ op: 'seats.restore', input: { session_id: sid, player_id: leo.id } }]);
    await opOk(banker, 'proposals.undo', { id: srApp.proposal.id });
    expect(derivedSession(await opOk<SessionState>(banker, 'sessions.get', { id: sid }))).toEqual(derivedSession(beforeSeatRestore));
    await opFail(await callOp(banker, 'players.get', { id: leo.id }), 404, 'not_found');
    const reRestored = await opOk<SessionState>(banker, 'seats.restore', { session_id: sid, player_id: leo.id });
    expect(reRestored.players.find(p => p.id === leo.id)).toMatchObject({ bought_in_minor: '5000', payment_in_minor: '5000', balance_minor: '0' });
    await opOk(banker, 'entries.add', { session_id: sid, player_id: leo.id, kind: 'cash_out', amount_minor: '1000', paid_now: false, occurred_at: t1 });

    expect((await expectApplyAndUndoSession(sid, maya.id, 'Share enable', [{ op: 'sessions.share', input: { id: sid, action: 'enable' } }])).afterS.session.share_token).toBeNull();
    game = await opOk<SessionState>(banker, 'sessions.share', { id: sid, action: 'enable' });
    const tok1 = game.session.share_token!;
    let tok2 = '';
    const rotUndo = await expectApplyAndUndoSession(sid, maya.id, 'Share rotate', [{ op: 'sessions.share', input: { id: sid, action: 'rotate' } }], {
      afterApproveCheck: async () => { tok2 = (await opOk<SessionState>(banker, 'sessions.get', { id: sid })).session.share_token!; expect(tok2).not.toBe(tok1); },
    });
    expect(JSON.stringify(rotUndo.undone)).not.toContain(tok1);
    expect(JSON.stringify(rotUndo.undone)).not.toContain(tok2);
    expect((await app.request(`${origin}/api/view/${tok1}`)).status).toBe(200);
    expect((await app.request(`${origin}/api/view/${tok2}`)).status).toBe(404);
    await expectApplyAndUndoSession(sid, maya.id, 'Share disable', [{ op: 'sessions.share', input: { id: sid, action: 'disable' } }]);
    expect((await app.request(`${origin}/api/view/${tok1}`)).status).toBe(200);

    const { afterS: afterRename } = await expectApplyAndUndoSession(sid, maya.id, 'Rename Maya', [{ op: 'players.rename', input: { id: maya.id, display_name: 'Maya K' } }]);
    expect(afterRename.events[0]).toMatchObject({ kind: 'renamed', detail: { player_id: maya.id, display_name: 'Maya' } });

    game = await opOk<SessionState>(banker, 'sessions.get', { id: sid });
    await expectApplyAndUndoSession(sid, maya.id, 'Close balanced', [{ op: 'sessions.close', input: { id: sid, expected_revision: game.revision } }]);
    game = await opOk<SessionState>(banker, 'sessions.get', { id: sid });
    await opOk(banker, 'sessions.close', { id: sid, expected_revision: game.revision });
    await expectApplyAndUndoSession(sid, maya.id, 'Reopen closed', [{ op: 'sessions.reopen', input: { id: sid, reason: 'Check chips' } }]);

    const { afterS: afterDelUndo } = await expectApplyAndUndoSession(sid, maya.id, 'Delete game', [{ op: 'sessions.delete', input: { id: sid } }], { ignoreShare: true });
    expect(afterDelUndo.session.share_token).toBeNull();
    expect((await app.request(`${origin}/api/view/${tok1}`)).status).toBe(404);

    await opOk(banker, 'sessions.delete', { id: sid });
    await opOk(banker, 'players.delete', { id: maya.id });
    const restSessApp = await stageAndApprove(banker, 'Restore game', [{ op: 'sessions.restore', input: { id: sid } }]);
    await opOk(banker, 'proposals.undo', { id: restSessApp.proposal.id });
    await opFail(await callOp(banker, 'sessions.get', { id: sid }), 404, 'not_found');
    await opFail(await callOp(banker, 'players.get', { id: maya.id }), 404, 'not_found');

    const solo = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'Solo' })).player;
    const pDelApp = await stageAndApprove(banker, 'Delete Solo', [{ op: 'players.delete', input: { id: solo.id } }]);
    await opOk(banker, 'proposals.undo', { id: pDelApp.proposal.id });
    expect((await opOk<{ player: { display_name: string } }>(banker, 'players.get', { id: solo.id })).player.display_name).toBe('Solo');
    await opOk(banker, 'players.delete', { id: solo.id });
    const beforeDelList = await opOk<{ players: { id: string; deleted_at: string }[] }>(banker, 'players.deleted', {});
    const pRestApp = await stageAndApprove(banker, 'Restore Solo', [{ op: 'players.restore', input: { id: solo.id } }]);
    await opOk(banker, 'proposals.undo', { id: pRestApp.proposal.id });
    await opFail(await callOp(banker, 'players.get', { id: solo.id }), 404, 'not_found');
    expect((await opOk<{ players: { id: string; deleted_at: string }[] }>(banker, 'players.deleted', {})).players).toEqual(beforeDelList.players);

    await assertAppendOnlyIntact(database.pool, banker.id);
  });

  it('preserves original chip-order ancestry in timing.ts and playerRosterSummaries after edit/delete/remove Undo', async () => {
    const banker = await signup();
    // Unknown-time buy_in -> cash_out -> buy_in relies solely on originalRevision to remain 'playing'.
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Ancestry Open', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'AncestryP' });
    const pid = game.players[0]!.id;
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: pid, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: null });
    game = await opOk<SessionState>(banker, 'entries.add', { session_id: game.session.id, player_id: pid, kind: 'cash_out', amount_minor: '12000', paid_now: false, occurred_at: null });
    const midCashOutId = game.entries.find(e => e.kind === 'cash_out')!.id;
    game = await opOk<SessionState>(banker, 'entries.add', { session_id: game.session.id, player_id: pid, kind: 'buy_in', amount_minor: '5000', paid_now: false, occurred_at: null });
    expect(game.players[0]!.state).toBe('playing');

    const editApp = await stageAndApprove(banker, 'Edit mid cash-out', [
      { op: 'entries.edit', input: { session_id: game.session.id, entry_id: midCashOutId, replacement_amount_minor: '13000' } },
    ]);
    await opOk(banker, 'proposals.undo', { id: editApp.proposal.id });
    const afterEditUndo = await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id });
    expect(afterEditUndo.players[0]).toMatchObject({ state: 'playing', bought_in_minor: '15000', cashed_out_minor: '12000', balance_minor: '3000' });
    const restoredCashOut = afterEditUndo.entries.find(e => e.restores_entry_id === midCashOutId);
    expect(restoredCashOut).toBeDefined();

    // Also delete the restored middle cash-out and undo (no replacement void at the undo revision, so ONLY restores_entry_id preserves state = playing).
    const delApp = await stageAndApprove(banker, 'Delete mid cash-out', [
      { op: 'entries.delete', input: { session_id: game.session.id, entry_id: restoredCashOut!.id } },
    ]);
    await opOk(banker, 'proposals.undo', { id: delApp.proposal.id });
    const afterDelUndo = await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id });
    expect(afterDelUndo.players[0]).toMatchObject({ state: 'playing', bought_in_minor: '15000', cashed_out_minor: '12000', balance_minor: '3000' });
    expect(afterDelUndo.entries.some(e => e.restores_entry_id === restoredCashOut!.id)).toBe(true);

    // Closed session ancestry through Postgres playerRosterSummaries (players.list): delete + undo buy_in relies purely on restores_entry_id so last_chip stays cash_out.
    let closedGame = await opOk<SessionState>(banker, 'sessions.create', { name: 'Ancestry Closed', played_on: '2026-11-10', currency: 'USD' });
    await opOk(banker, 'seats.add', { session_id: closedGame.session.id, player_id: pid });
    closedGame = await opOk<SessionState>(banker, 'entries.add', { session_id: closedGame.session.id, player_id: pid, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: null });
    const origBuyInId = closedGame.entries.find(e => e.kind === 'buy_in')!.id;
    closedGame = await opOk<SessionState>(banker, 'entries.add', { session_id: closedGame.session.id, player_id: pid, kind: 'cash_out', amount_minor: '18000', paid_now: false, occurred_at: null });
    closedGame = await opOk<SessionState>(banker, 'sessions.close', { id: closedGame.session.id, expected_revision: closedGame.revision, accept_discrepancy_minor: '8000' });

    const reopenDelClose = await stageAndApprove(banker, 'Reopen delete buy-in reclose', [
      { op: 'sessions.reopen', input: { id: closedGame.session.id, reason: 'Check buy-in' } },
      { op: 'entries.delete', input: { session_id: closedGame.session.id, entry_id: origBuyInId } },
      { op: 'sessions.close', input: { id: closedGame.session.id, expected_revision: String(BigInt(closedGame.revision) + 2n), accept_discrepancy_minor: '18000' } },
    ]);
    await opOk(banker, 'proposals.undo', { id: reopenDelClose.proposal.id });
    expect((await opOk<{ players: { cumulative: { currency: string; result_minor: string }[] }[] }>(banker, 'players.list', {})).players[0]!.cumulative)
      .toEqual([{ currency: 'USD', result_minor: '8000' }]);
    const afterClosed = await opOk<SessionState>(banker, 'sessions.get', { id: closedGame.session.id });
    expect(afterClosed.session.status).toBe('closed');
    expect(afterClosed.players[0]).toMatchObject({ state: 'cashed_out', bought_in_minor: '10000', cashed_out_minor: '18000', result_minor: '8000' });
    expect(afterClosed.entries.some(e => e.restores_entry_id === origBuyInId)).toBe(true);
  });
});

describe('mixed 10-step job, multi-step entry chains, and live viewer updates', () => {
  it('undoes a mixed 10-step job atomically in one transaction and wakes live viewers on bumped revisions', async () => {
    const banker = await signup();
    const t0 = '2026-11-10T18:00:00.000Z', t1 = '2026-11-10T19:00:00.000Z';
    const june = (await opOk<{ player: { id: string } }>(banker, 'players.create', { display_name: 'June' })).player;
    let gameA = await opOk<SessionState>(banker, 'sessions.create', { name: 'Friday Night', played_on: '2026-11-10', currency: 'USD', location: 'Mikes', game: 'NLH', big_blind_minor: '200' });
    gameA = await opOk<SessionState>(banker, 'seats.add', { session_id: gameA.session.id, new_player_name: 'Maya' });
    gameA = await opOk<SessionState>(banker, 'seats.add', { session_id: gameA.session.id, new_player_name: 'Leo' });
    const mayaId = gameA.players.find(p => p.display_name === 'Maya')!.id;
    const leoId = gameA.players.find(p => p.display_name === 'Leo')!.id;
    await opOk(banker, 'entries.add', { session_id: gameA.session.id, player_id: mayaId, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'venmo', occurred_at: t0 });
    await opOk(banker, 'entries.add', { session_id: gameA.session.id, player_id: leoId, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: t0 });
    gameA = await opOk<SessionState>(banker, 'sessions.share', { id: gameA.session.id, action: 'enable' });
    const viewerToken = gameA.session.share_token!;
    const mayaPayId = gameA.entries.find(e => e.player_id === mayaId && e.kind === 'payment_in')!.id;
    const gameB = await opOk<SessionState>(banker, 'sessions.create', { name: 'Practice Game', played_on: '2026-11-10', currency: 'USD' });

    const beforeA = await opOk<SessionState>(banker, 'sessions.get', { id: gameA.session.id });
    const beforeB = await opOk<SessionState>(banker, 'sessions.get', { id: gameB.session.id });
    const beforeJune = await opOk(banker, 'players.get', { id: june.id });

    const approved = await stageAndApprove(banker, 'Mixed 10-step poker night', [
      { name: 'game_c', op: 'sessions.create', input: { name: 'Late Night', played_on: '2026-11-10', currency: 'USD' } },
      { name: 'seat_theo', op: 'seats.add', input: { session_id: { step: 'game_c' }, new_player_name: 'Theo' } },
      { op: 'entries.add', input: { session_id: { step: 'game_c' }, player_id: { step: 'seat_theo' }, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'cash', occurred_at: t1 } },
      { op: 'sessions.update', input: { id: gameA.session.id, location: 'Back room' } },
      { op: 'seats.add', input: { session_id: gameA.session.id, player_id: june.id } },
      { op: 'entries.add', input: { session_id: gameA.session.id, player_id: june.id, kind: 'buy_in', amount_minor: '8000', paid_now: false, occurred_at: t1 } },
      { op: 'entries.edit', input: { session_id: gameA.session.id, entry_id: mayaPayId, replacement_method: 'cash' } },
      { op: 'seats.remove', input: { session_id: gameA.session.id, player_id: leoId } },
      { op: 'players.rename', input: { id: june.id, display_name: 'June K' } },
      { op: 'sessions.delete', input: { id: gameB.session.id } },
    ]);

    const approvedView = await (await app.request(`${origin}/api/view/${viewerToken}`)).json() as SessionState;
    expect((await app.request(`${origin}/api/view/${viewerToken}?since=${approvedView.revision}`)).status).toBe(304);

    const undone = await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: approved.proposal.id });
    expect(undone.actions.map(a => a.step_index)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);

    const viewerAfterUndo = await app.request(`${origin}/api/view/${viewerToken}?since=${approvedView.revision}`);
    expect(viewerAfterUndo.status).toBe(200);
    const updatedView = await viewerAfterUndo.json() as SessionState;
    expect(BigInt(updatedView.revision)).toBeGreaterThan(BigInt(approvedView.revision));
    expect(updatedView.session.location).toBe('Mikes');
    expect(updatedView.players.map(p => p.display_name)).toEqual(['Maya', 'Leo']);

    const afterA = await opOk<SessionState>(banker, 'sessions.get', { id: gameA.session.id });
    expect(derivedSession(afterA, { ignoreRemoved: true })).toEqual(derivedSession(beforeA, { ignoreRemoved: true }));
    expect(afterA.removed_players.map(p => p.id)).toEqual([june.id]);
    expect(derivedSession(await opOk<SessionState>(banker, 'sessions.get', { id: gameB.session.id }))).toEqual(derivedSession(beforeB));
    await opFail(await callOp(banker, 'sessions.get', { id: approved.step_results[0]!.session_id! }), 404, 'not_found');
    await opFail(await callOp(banker, 'players.get', { id: approved.step_results[1]!.player_id! }), 404, 'not_found');
    expect(await opOk(banker, 'players.get', { id: june.id })).toEqual(beforeJune);
    await assertAppendOnlyIntact(database.pool, banker.id);
  });

  it('undoes multi-step chains touching the same entry (add->edit, delete->restore->edit->delete, seats.restore->add->seats.remove, and edit->remove)', async () => {
    const banker = await signup();
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Chain Game', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Maya' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Leo' });
    const mayaId = game.players.find(p => p.display_name === 'Maya')!.id;
    const leoId = game.players.find(p => p.display_name === 'Leo')!.id;
    game = await opOk<SessionState>(banker, 'entries.add', { session_id: game.session.id, player_id: mayaId, kind: 'buy_in', amount_minor: '10000', paid_now: false });
    const origMayaBuyIn = game.entries[0]!.id;
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: leoId, kind: 'buy_in', amount_minor: '5000', paid_now: false });
    await opOk(banker, 'seats.remove', { session_id: game.session.id, player_id: leoId });
    const before = await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id });

    const approved = await stageAndApprove(banker, 'Multi-step same-entry chains', [
      { name: 'added', op: 'entries.add', input: { session_id: game.session.id, player_id: mayaId, kind: 'expense', amount_minor: '1000' } },
      { op: 'entries.edit', input: { session_id: game.session.id, entry_id: { step: 'added' }, replacement_amount_minor: '1200' } },
      { op: 'entries.delete', input: { session_id: game.session.id, entry_id: origMayaBuyIn } },
      { name: 'restored_maya', op: 'entries.restore', input: { session_id: game.session.id, entry_id: origMayaBuyIn } },
      { name: 'edited_maya', op: 'entries.edit', input: { session_id: game.session.id, entry_id: { step: 'restored_maya' }, replacement_amount_minor: '11000' } },
      { op: 'entries.delete', input: { session_id: game.session.id, entry_id: { step: 'edited_maya' } } },
      { op: 'seats.restore', input: { session_id: game.session.id, player_id: leoId } },
      { op: 'entries.add', input: { session_id: game.session.id, player_id: leoId, kind: 'buy_in', amount_minor: '2500', paid_now: false } },
      { op: 'seats.remove', input: { session_id: game.session.id, player_id: leoId } },
    ]);
    await opOk(banker, 'proposals.undo', { id: approved.proposal.id });
    expect(derivedSession(await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id }))).toEqual(derivedSession(before));
    // Manual seats.restore after undoing seats.restore -> entries.add -> seats.remove brings back only the original $50 buy-in.
    const leoRestored = await opOk<SessionState>(banker, 'seats.restore', { session_id: game.session.id, player_id: leoId });
    expect(leoRestored.players.find(p => p.id === leoId)!.bought_in_minor).toBe('5000');
    const leoLiveBuyIn = leoRestored.entries.find(e => e.player_id === leoId && e.voids_entry_id === null && !leoRestored.entries.some(v => v.voids_entry_id === e.id))!.id;
    const before2 = await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id });
    const editThenRemove = await stageAndApprove(banker, 'Edit then remove Leo', [
      { op: 'entries.edit', input: { session_id: game.session.id, entry_id: leoLiveBuyIn, replacement_amount_minor: '7500' } },
      { op: 'seats.remove', input: { session_id: game.session.id, player_id: leoId } },
    ]);
    await opOk(banker, 'proposals.undo', { id: editThenRemove.proposal.id });
    expect(derivedSession(await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id }))).toEqual(derivedSession(before2));
  });
});

describe('intervening edits block Undo and name what changed', () => {
  it('refuses Undo (real and --dry-run) with 409 details.changed_since and 0 writes on session advance, player edit/delete, deleted-session player change, or new active seat', async () => {
    const banker = await signup();
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Conflict Game', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Maya' });
    const mayaId = game.players[0]!.id;

    const app1 = await stageAndApprove(banker, 'Add Maya buy-in', [
      { op: 'entries.add', input: { session_id: game.session.id, player_id: mayaId, kind: 'buy_in', amount_minor: '10000', paid_now: false } },
    ]);
    await opOk(banker, 'entries.add', { session_id: game.session.id, player_id: mayaId, kind: 'expense', amount_minor: '500' });
    const counts1 = await rowSnapshot(database.pool, banker.id);
    for (const dry_run of [true, false]) {
      const err = await opFail(await callOp(banker, 'proposals.undo', { id: app1.proposal.id, dry_run }), 409, 'proposal_undo_conflict');
      expect(err.error.message).toContain('Conflict Game');
      expect(err.error.details?.changed_since).toEqual([expect.objectContaining({ kind: 'session', id: game.session.id, name: 'Conflict Game' })]);
    }
    expect(await rowSnapshot(database.pool, banker.id)).toEqual(counts1);

    // Deleting a player after seats.remove does not bump session revision, so touched_players check catches it.
    const remApp = await stageAndApprove(banker, 'Remove Maya', [{ op: 'seats.remove', input: { session_id: game.session.id, player_id: mayaId } }]);
    await opOk(banker, 'players.delete', { id: mayaId });
    const countsDel = await rowSnapshot(database.pool, banker.id);
    const errDel = await opFail(await callOp(banker, 'proposals.undo', { id: remApp.proposal.id }), 409, 'proposal_undo_conflict');
    expect(errDel.error.details?.changed_since).toEqual([expect.objectContaining({ kind: 'player', id: mayaId, expected_deleted: false, current_deleted: true })]);
    expect(await rowSnapshot(database.pool, banker.id)).toEqual(countsDel);

    const pApp = await stageAndApprove(banker, 'Create Nora', [{ op: 'players.create', input: { display_name: 'Nora' } }]);
    const noraId = pApp.step_results[0]!.player_id!;
    await opOk(banker, 'players.rename', { id: noraId, display_name: 'Nora B' });
    const err2 = await opFail(await callOp(banker, 'proposals.undo', { id: pApp.proposal.id }), 409, 'proposal_undo_conflict');
    expect(err2.error.details?.changed_since).toEqual([expect.objectContaining({ kind: 'player', id: noraId, expected_display_name: 'Nora', display_name: 'Nora B' })]);

    const pApp2 = await stageAndApprove(banker, 'Create Kai', [{ op: 'players.create', input: { display_name: 'Kai' } }]);
    const kaiId = pApp2.step_results[0]!.player_id!;
    const otherGame = await opOk<SessionState>(banker, 'sessions.create', { name: 'Other Table', played_on: '2026-11-10', currency: 'USD' });
    await opOk(banker, 'seats.add', { session_id: otherGame.session.id, player_id: kaiId });
    const err3 = await opFail(await callOp(banker, 'proposals.undo', { id: pApp2.proposal.id }), 409, 'proposal_undo_conflict');
    expect(err3.error.message).toContain('Other Table');
    expect(err3.error.details?.changed_since).toEqual([expect.objectContaining({ kind: 'player', id: kaiId, blocking_session_ids: [otherGame.session.id] })]);

    // Deleting or renaming a seated player after sessions.delete must block Undo so an active session never reappears with a soft-deleted player.
    let delGame = await opOk<SessionState>(banker, 'sessions.create', { name: 'Del Conflict', played_on: '2026-11-10', currency: 'USD' });
    delGame = await opOk<SessionState>(banker, 'seats.add', { session_id: delGame.session.id, new_player_name: 'Zara' });
    const zaraId = delGame.players[0]!.id;
    const delSessApp = await stageAndApprove(banker, 'Delete Del Conflict', [{ op: 'sessions.delete', input: { id: delGame.session.id } }]);
    await opOk(banker, 'players.delete', { id: zaraId });
    const countsDelSess = await rowSnapshot(database.pool, banker.id);
    for (const dry_run of [true, false]) {
      const errDelSess = await opFail(await callOp(banker, 'proposals.undo', { id: delSessApp.proposal.id, dry_run }), 409, 'proposal_undo_conflict');
      expect(errDelSess.error.details?.changed_since).toEqual([expect.objectContaining({ kind: 'player', id: zaraId, expected_deleted: false, current_deleted: true })]);
    }
    expect(await rowSnapshot(database.pool, banker.id)).toEqual(countsDelSess);
    await opFail(await callOp(banker, 'sessions.get', { id: delGame.session.id }), 404, 'not_found');

    let renGame = await opOk<SessionState>(banker, 'sessions.create', { name: 'Ren Conflict', played_on: '2026-11-10', currency: 'USD' });
    renGame = await opOk<SessionState>(banker, 'seats.add', { session_id: renGame.session.id, new_player_name: 'Omar' });
    const omarId = renGame.players[0]!.id;
    const renSessApp = await stageAndApprove(banker, 'Delete Ren Conflict', [{ op: 'sessions.delete', input: { id: renGame.session.id } }]);
    await opOk(banker, 'players.rename', { id: omarId, display_name: 'Omar B' });
    const errRenSess = await opFail(await callOp(banker, 'proposals.undo', { id: renSessApp.proposal.id }), 409, 'proposal_undo_conflict');
    expect(errRenSess.error.details?.changed_since).toEqual([expect.objectContaining({ kind: 'player', id: omarId, expected_display_name: 'Omar', display_name: 'Omar B' })]);
  });
});

describe('concurrent and sequential repeat Undo safety', () => {
  it('returns the exact first result on 4 concurrent calls and sequential repeats with once-only writes', async () => {
    const banker = await signup();
    let game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Race Game', played_on: '2026-11-10', currency: 'USD' });
    game = await opOk<SessionState>(banker, 'seats.add', { session_id: game.session.id, new_player_name: 'Sam' });
    const approved = await stageAndApprove(banker, 'Race buy-in', [
      { op: 'entries.add', input: { session_id: game.session.id, player_id: game.players[0]!.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash' } },
    ]);
    const sharedOpId = randomUUID();
    const responses = await Promise.all([
      callOp(banker, 'proposals.undo', { id: approved.proposal.id, op_id: sharedOpId }),
      callOp(banker, 'proposals.undo', { id: approved.proposal.id, op_id: sharedOpId }),
      callOp(banker, 'proposals.undo', { id: approved.proposal.id, op_id: randomUUID() }),
      callOp(banker, 'proposals.undo', { id: approved.proposal.id }),
    ]);
    const bodies = await Promise.all(responses.map(async res => { expect(res.status).toBe(200); return await res.json() as ProposalUndoResult; }));
    for (const body of bodies) expect(body).toEqual(bodies[0]);

    const countsAfter = await rowSnapshot(database.pool, banker.id);
    expect(await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: approved.proposal.id })).toEqual(bodies[0]);
    expect(await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: approved.proposal.id, dry_run: true })).toEqual({ ...bodies[0], dry_run: true, already_undone: true });
    expect(await rowSnapshot(database.pool, banker.id)).toEqual(countsAfter);

    const other = await stageAndApprove(banker, 'Other player', [{ op: 'players.create', input: { display_name: 'Other' } }]);
    await opFail(await callOp(banker, 'proposals.undo', { id: other.proposal.id, op_id: sharedOpId }), 409, 'idempotency_mismatch');
  });
});

describe('7-day expiry and banker-scoped purge of expired undo records', () => {
  it('allows Undo before 7 days, refuses at 7 days, purges expired records on later writes per banker, and keeps repeat Undo intact', async () => {
    const a = await signup(), b = await signup();
    const t0 = '2026-11-10T12:00:00.000Z', before7d = '2026-11-17T11:59:59.999Z', at7d = '2026-11-17T12:00:00.000Z', after7d = '2026-11-17T12:00:01.000Z';
    const aUndoneEarly = await stageAndApprove(a, 'A undone before 7d', [{ op: 'players.create', input: { display_name: 'A1' } }], t0);
    const aExpired = await stageAndApprove(a, 'A expires at 7d', [{ op: 'players.create', input: { display_name: 'A2' } }], t0);
    const aFresh = await stageAndApprove(a, 'A stays fresh', [{ op: 'players.create', input: { display_name: 'A3' } }], '2026-11-12T12:00:00.000Z');
    const bExpired = await stageAndApprove(b, 'B expires at 7d', [{ op: 'players.create', input: { display_name: 'B1' } }], t0);
    expect(Date.parse(aExpired.proposal.undo_until!) - Date.parse(aExpired.proposal.approved_at!)).toBe(7 * 24 * 60 * 60 * 1000);

    const earlyResult = await runOp({ pool: database.pool, bankerId: a.id, source: 'http', now: before7d }, 'proposals.undo', { id: aUndoneEarly.proposal.id });
    expect(earlyResult.proposal.status).toBe('undone');
    expect((await runOp({ pool: database.pool, bankerId: a.id, source: 'http', now: at7d }, 'proposals.show', { id: aExpired.proposal.id })).proposal.can_undo).toBe(false);
    await expect(runOp({ pool: database.pool, bankerId: a.id, source: 'http', now: at7d }, 'proposals.undo', { id: aExpired.proposal.id }))
      .rejects.toMatchObject({ status: 409, code: 'proposal_undo_expired' });

    await runOp({ pool: database.pool, bankerId: a.id, source: 'http', now: after7d }, 'proposals.create', {
      title: 'Later write triggers purge', steps: [{ op: 'players.create', input: { display_name: 'A4' } }],
    });
    expect((await database.pool.query<{ proposal_id: string }>('SELECT proposal_id FROM proposal_undo_records WHERE banker_id = $1 ORDER BY proposal_id', [a.id])).rows.map(r => r.proposal_id))
      .toEqual([aFresh.proposal.id]);
    expect((await database.pool.query<{ proposal_id: string }>('SELECT proposal_id FROM proposal_undo_records WHERE banker_id = $1', [b.id])).rows.map(r => r.proposal_id))
      .toEqual([bExpired.proposal.id]);
    expect(await runOp({ pool: database.pool, bankerId: a.id, source: 'http', now: after7d }, 'proposals.undo', { id: aUndoneEarly.proposal.id })).toEqual(earlyResult);
  });
});

describe('security boundaries and additive migration 0005 compatibility', () => {
  it('refuses unauthenticated, assistant, cross-banker, account-mismatch, and non-approved Undo plus cross-banker FK inserts', async () => {
    const a = await signup(), b = await signup();
    const waiting = (await opOk<{ proposal: ProposalRecord }>(a, 'proposals.create', { title: 'Waiting', steps: [{ op: 'players.create', input: { display_name: 'W' } }] })).proposal;
    await opFail(await callOp(a, 'proposals.undo', { id: waiting.id }), 409, 'proposal_not_approved');
    const cancelled = (await opOk<{ proposal: ProposalRecord }>(a, 'proposals.cancel', { id: waiting.id })).proposal;
    await opFail(await callOp(a, 'proposals.undo', { id: cancelled.id }), 409, 'proposal_not_approved');

    const approved = await stageAndApprove(a, 'Approved for security checks', [{ op: 'players.create', input: { display_name: 'Sec' } }]);
    await opFail(await callOp(null, 'proposals.undo', { id: approved.proposal.id }), 401, 'unauthorized');
    await opFail(await callOp(a, 'proposals.undo', { id: approved.proposal.id }, { 'X-PB-Expected-Banker-ID': b.id }), 409, 'account_changed');
    await opFail(await callOp(b, 'proposals.undo', { id: approved.proposal.id }), 404, 'not_found');
    await expect(runOp({ pool: database.pool, bankerId: a.id, source: 'assistant' }, 'proposals.undo', { id: approved.proposal.id }))
      .rejects.toMatchObject({ status: 403, code: 'assistant_write_forbidden' });
    await expect(database.pool.query(
      "INSERT INTO proposal_undo_records(proposal_id, banker_id, expires_at, snapshot) VALUES ($1,$2,now() + interval '1 day','{}'::jsonb)",
      [waiting.id, b.id],
    )).rejects.toMatchObject({ code: '23503' });
  });

  it('applies 0005_proposal_undo.sql additively over pre-0005 data without breaking routes or pre-0005 approved proposals', async () => {
    await mkdir('.cache', { recursive: true });
    const preDir = await mkdtemp(resolve('.cache/migrations-pre0005-'));
    for (const file of ['0001_foundation.sql', '0002_deletions.sql', '0003_perf_indexes.sql', '0004_proposals.sql']) {
      await copyFile(resolve('migrations', file), resolve(preDir, file));
    }
    const compatDb = await testDatabase({ migrationDirectory: preDir });
    try {
      const compatApp = createApp(compatDb.pool, { origin });
      const banker = await signup(compatApp);
      expect((await compatDb.pool.query("SELECT to_regclass('public.proposal_undo_records') AS t")).rows[0]!.t).toBeNull();
      const game = await opOk<SessionState>(banker, 'sessions.create', { name: 'Pre-0005 Game', played_on: '2026-11-10', currency: 'USD' }, compatApp);
      const preId = randomUUID();
      await compatDb.pool.query(
        `INSERT INTO proposals(id,banker_id,title,status,proposal_now,steps,preview,warnings,fingerprint,expires_at,approved_at,approved_op_id,approval_result)
         VALUES ($1,$2,'Legacy approved','approved',now(),'[{"op":"players.create","input":{"display_name":"Old"}}]'::jsonb,'{}'::jsonb,'[]'::jsonb,$3,now() + interval '1 day',now(),$4,'{}'::jsonb)`,
        [preId, banker.id, 'a'.repeat(64), randomUUID()],
      );

      await migrate(compatDb.pool);
      expect((await compatDb.pool.query("SELECT to_regclass('public.proposal_undo_records') AS t")).rows[0]!.t).toBe('proposal_undo_records');
      expect((await opOk<{ proposal: ProposalRecord }>(banker, 'proposals.show', { id: preId }, compatApp)).proposal)
        .toMatchObject({ status: 'approved', undo_until: null, can_undo: false });
      await opFail(await callOp(banker, 'proposals.undo', { id: preId }, {}, compatApp), 409, 'proposal_undo_unavailable');

      const postApp = await stageAndApprove(banker, 'Post-0005 update', [{ op: 'sessions.update', input: { id: game.session.id, location: 'Patio' } }], undefined, compatApp);
      await opOk<ProposalUndoResult>(banker, 'proposals.undo', { id: postApp.proposal.id }, compatApp);
      expect((await opOk<SessionState>(banker, 'sessions.get', { id: game.session.id }, compatApp)).session.location).toBeNull();
    } finally {
      await compatDb.stop();
      await withShutdownDeadline('Pre-0005 fixture cleanup', () => rm(preDir, { recursive: true, force: true }));
    }
  });
});
