import { randomUUID } from 'node:crypto';
import type { EntryKind, PaymentMethod } from '../../domain/session.js';
import type { Transaction } from '../db.js';
import { conflict } from '../errors.js';
import { bump, event, isoTime, lockPlayers, recordName } from '../store.js';
import type { ProposableOpName } from './proposal-engine.js';

export type UndoSessionSnapshot = {
  id: string; name: string; before_revision: string | null; after_revision: string; after_deleted: boolean;
};
export type UndoPlayerSnapshot = {
  id: string; before: { display_name: string; deleted: boolean } | null; after: { display_name: string; deleted: boolean };
};
type SessionDetailsFields = { name: string; played_on: string; location: string | null; game: string | null; big_blind_minor: string | null };
type SessionTimingFields = { started_at: string | null; ended_at: string | null };

export type UndoStepRecord =
  | { op: 'sessions.create'; step_index: number; session_id: string; created_player_ids?: string[] }
  | { op: 'sessions.update'; step_index: number; session_id: string; details_changed: boolean; before: SessionDetailsFields; after: SessionDetailsFields }
  | { op: 'sessions.start' | 'sessions.timing'; step_index: number; session_id: string; before: SessionTimingFields; after: SessionTimingFields }
  | { op: 'sessions.close'; step_index: number; session_id: string; before_ended_at: string | null; after_ended_at: string | null }
  | { op: 'sessions.reopen'; step_index: number; session_id: string; before_closed_at: string; before_closed_balanced: boolean; before_ended_at: string | null }
  | { op: 'sessions.share'; step_index: number; session_id: string; before_share_token: string | null; action: 'enable' | 'rotate' | 'disable' }
  | { op: 'sessions.delete'; step_index: number; session_id: string; before_had_share: boolean }
  | { op: 'sessions.restore'; step_index: number; session_id: string; before_deleted_at: string; auto_restored_players: { id: string; before_deleted_at: string }[] }
  | { op: 'seats.add'; step_index: number; session_id: string; player_id: string; created_new_player: boolean }
  | { op: 'seats.remove'; step_index: number; session_id: string; player_id: string; removal_id: string; voided_entry_ids: string[] }
  | { op: 'seats.restore'; step_index: number; session_id: string; player_id: string; removal_id: string; before_removed_at: string; before_player_deleted_at: string | null; created_restored_entry_ids: string[] }
  | { op: 'entries.add'; step_index: number; session_id: string; player_id: string; created_entry_ids: string[]; auto_started_timer: boolean; before_ended_at: string | null; after_started_at: string | null }
  | { op: 'entries.edit'; step_index: number; session_id: string; player_id: string; original_entry_id: string; void_entry_id: string; replacement_entry_id: string }
  | { op: 'entries.delete'; step_index: number; session_id: string; player_id: string; original_entry_id: string; void_entry_id: string }
  | { op: 'entries.restore'; step_index: number; session_id: string; player_id: string; original_entry_id: string; restored_entry_id: string }
  | { op: 'players.create'; step_index: number; player_id: string }
  | { op: 'players.rename'; step_index: number; player_id: string; before_display_name: string; after_display_name: string; affected_session_ids: string[] }
  | { op: 'players.delete'; step_index: number; player_id: string }
  | { op: 'players.restore'; step_index: number; player_id: string; before_deleted_at: string };

export type ProposalUndoSnapshot = {
  version: 1; touched_sessions: UndoSessionSnapshot[]; touched_players: UndoPlayerSnapshot[];
  created_entry_ids: string[]; steps: UndoStepRecord[];
};
export type UndoChangeConflict =
  | { kind: 'session'; id: string; name: string; expected_revision: string; current_revision: string; reason: string }
  | { kind: 'player'; id: string; display_name: string; expected_display_name: string; expected_deleted: boolean; current_deleted: boolean; blocking_session_ids?: string[]; reason: string };
export type UndoActionResult = {
  step_index: number; op: ProposableOpName; action: string; session_id: string | null; player_id: string | null;
  voided_entry_ids: string[]; restored_entry_ids: string[]; details?: Record<string, unknown>;
};
export type UndoExecutionOutput = {
  actions: UndoActionResult[];
  touched_sessions: { id: string; before_undo_revision: string; after_undo_revision: string }[];
  touched_players: { id: string; display_name: string; deleted: boolean }[];
};
type LedgerRow = { id: string; player_id: string; kind: EntryKind; amount_minor: string; note: string | null; method: PaymentMethod | null; occurred_at: string | null };

export async function purgeExpiredUndoRecords(db: Transaction, bankerId: string, nowIso: string): Promise<number> {
  return (await db.query('DELETE FROM proposal_undo_records WHERE banker_id = $1 AND expires_at <= $2::timestamptz', [bankerId, nowIso])).rowCount ?? 0;
}

async function fetchEntry(db: Transaction, bankerId: string, sessionId: string, entryId: string): Promise<LedgerRow> {
  const row = (await db.query<LedgerRow>(
    `SELECT id, player_id, kind, amount_minor::text, note, method, ${isoTime('occurred_at')} AS occurred_at
     FROM ledger_entries WHERE id = $1 AND session_id = $2 AND banker_id = $3`, [entryId, sessionId, bankerId],
  )).rows[0];
  if (!row) throw new Error(`Missing ledger entry ${entryId} during proposal undo`);
  return row;
}

const isEntryVoided = async (db: Transaction, bankerId: string, sessionId: string, entryId: string) =>
  ((await db.query('SELECT 1 FROM ledger_entries WHERE voids_entry_id = $1 AND session_id = $2 AND banker_id = $3 LIMIT 1', [entryId, sessionId, bankerId])).rowCount ?? 0) > 0;

async function appendEntryRow(db: Transaction, bankerId: string, sessionId: string, revision: string, entry: LedgerRow & {
  voids_entry_id: string | null; restores_entry_id: string | null; removal_id: string | null;
}): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO ledger_entries(id,banker_id,session_id,player_id,kind,amount_minor,note,voids_entry_id,revision,method,occurred_at,restores_entry_id,removal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [id, bankerId, sessionId, entry.player_id, entry.kind, entry.amount_minor, entry.note, entry.voids_entry_id, revision, entry.method, entry.occurred_at, entry.restores_entry_id, entry.removal_id],
  );
  return id;
}

async function voidEntryIfLive(db: Transaction, bankerId: string, sessionId: string, revision: string, entryId: string, removalId: string | null = null) {
  if (await isEntryVoided(db, bankerId, sessionId, entryId)) return null;
  const row = await fetchEntry(db, bankerId, sessionId, entryId);
  return appendEntryRow(db, bankerId, sessionId, revision, { ...row, voids_entry_id: row.id, restores_entry_id: null, removal_id: removalId });
}

// Walks the linear restores_entry_id chain to the tail copy so repeated void/restore cycles never collide on the UNIQUE constraint.
async function ensureEntryRestored(db: Transaction, bankerId: string, sessionId: string, revision: string, originalEntryId: string) {
  let tailId = originalEntryId;
  for (let guard = 0; guard < 128; guard++) {
    const next = await db.query<{ id: string }>('SELECT id FROM ledger_entries WHERE restores_entry_id = $1 AND session_id = $2 AND banker_id = $3 LIMIT 1', [tailId, sessionId, bankerId]);
    if (!next.rows[0]) break;
    tailId = next.rows[0].id;
  }
  if (!await isEntryVoided(db, bankerId, sessionId, tailId)) return { restoredId: null, liveId: tailId };
  const tail = await fetchEntry(db, bankerId, sessionId, tailId);
  const restoredId = await appendEntryRow(db, bankerId, sessionId, revision, { ...tail, voids_entry_id: null, restores_entry_id: tail.id, removal_id: null });
  return { restoredId, liveId: restoredId };
}

export async function lockAndVerifyUndoTargets(db: Transaction, bankerId: string, snapshot: ProposalUndoSnapshot): Promise<void> {
  const playerIds = snapshot.touched_players.map(p => p.id).sort();
  // Use advisory player locks (never players FOR UPDATE) to avoid 40P01 deadlocks with concurrent ledger_entries FOR KEY SHARE locks.
  if (playerIds.length) await lockPlayers(db, bankerId, playerIds);
  const sessionIdSet = new Set(snapshot.touched_sessions.map(s => s.id));
  const renamedPlayerIds = [...new Set(snapshot.steps.filter(s => s.op === 'players.rename').map(s => s.player_id))];
  if (renamedPlayerIds.length) {
    const linked = await db.query<{ session_id: string }>(
      `SELECT DISTINCT sp.session_id FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
       WHERE sp.banker_id = $1 AND sp.player_id = ANY($2::uuid[]) AND s.deleted_at IS NULL`, [bankerId, renamedPlayerIds],
    );
    for (const row of linked.rows) sessionIdSet.add(row.session_id);
  }
  const allSessionIds = [...sessionIdSet].sort();
  const currentSessions = new Map<string, { id: string; name: string; revision: string; deleted_at: string | null }>();
  if (allSessionIds.length) {
    const rows = await db.query<{ id: string; name: string; revision: string; deleted_at: string | null }>(
      'SELECT id, name, revision::text, deleted_at::text FROM game_sessions WHERE banker_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [bankerId, allSessionIds],
    );
    for (const row of rows.rows) currentSessions.set(row.id, row);
  }

  const conflicts: UndoChangeConflict[] = [];
  for (const expected of snapshot.touched_sessions) {
    const cur = currentSessions.get(expected.id);
    if (!cur) {
      conflicts.push({ kind: 'session', id: expected.id, name: expected.name, expected_revision: expected.after_revision, current_revision: 'missing', reason: `Session "${expected.name}" is missing` });
    } else if (cur.revision !== expected.after_revision || (cur.deleted_at !== null) !== expected.after_deleted) {
      conflicts.push({ kind: 'session', id: expected.id, name: cur.name, expected_revision: expected.after_revision, current_revision: cur.revision, reason: `Session "${cur.name}" changed since approval (revision ${expected.after_revision} -> ${cur.revision})` });
    }
  }
  if (playerIds.length) {
    const currentPlayers = new Map((await db.query<{ id: string; display_name: string; deleted_at: string | null }>(
      'SELECT id, display_name, deleted_at::text FROM players WHERE banker_id = $1 AND id = ANY($2::uuid[]) ORDER BY id', [bankerId, playerIds],
    )).rows.map(r => [r.id, r]));
    const touchedSessionIds = new Set(snapshot.touched_sessions.map(s => s.id));
    for (const expected of snapshot.touched_players) {
      const cur = currentPlayers.get(expected.id);
      if (!cur) {
        conflicts.push({ kind: 'player', id: expected.id, display_name: expected.after.display_name, expected_display_name: expected.after.display_name, expected_deleted: expected.after.deleted, current_deleted: true, reason: `Player "${expected.after.display_name}" is missing` });
        continue;
      }
      const curDeleted = cur.deleted_at !== null;
      if (cur.display_name !== expected.after.display_name || curDeleted !== expected.after.deleted) {
        const parts = [
          ...(cur.display_name !== expected.after.display_name ? [`renamed from "${expected.after.display_name}" to "${cur.display_name}"`] : []),
          ...(curDeleted !== expected.after.deleted ? [curDeleted ? 'deleted' : 'restored'] : []),
        ];
        conflicts.push({ kind: 'player', id: expected.id, display_name: cur.display_name, expected_display_name: expected.after.display_name, expected_deleted: expected.after.deleted, current_deleted: curDeleted, reason: `Player "${expected.after.display_name}" changed since approval (${parts.join(' and ')})` });
        continue;
      }
      if ((expected.before === null || expected.before.deleted) && !expected.after.deleted) {
        const activeSeats = await db.query<{ session_id: string; name: string }>(
          `SELECT sp.session_id, s.name FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
           WHERE sp.banker_id = $1 AND sp.player_id = $2 AND sp.removed_at IS NULL AND s.deleted_at IS NULL ORDER BY sp.session_id`, [bankerId, expected.id],
        );
        const blocking = activeSeats.rows.filter(r => !touchedSessionIds.has(r.session_id));
        if (blocking.length) {
          conflicts.push({
            kind: 'player', id: expected.id, display_name: cur.display_name, expected_display_name: expected.after.display_name, expected_deleted: expected.after.deleted, current_deleted: curDeleted,
            blocking_session_ids: blocking.map(b => b.session_id), reason: `Player "${cur.display_name}" was seated in active session ${blocking.map(b => `"${b.name}"`).join(', ')} after approval`,
          });
        }
      }
    }
  }
  if (conflicts.length) conflict('proposal_undo_conflict', `Cannot undo proposal: ${conflicts[0]!.reason}.`, { changed_since: conflicts });
}

export async function runCompensatingSteps(db: Transaction, bankerId: string, proposalId: string, snapshot: ProposalUndoSnapshot): Promise<UndoExecutionOutput> {
  const createdByProposal = new Set(snapshot.created_entry_ids);
  const actions: UndoActionResult[] = [];
  const bumpedSessions = new Set<string>();
  const bumpTracked = async (sessionId: string) => { bumpedSessions.add(sessionId); return bump(db, bankerId, sessionId); };
  const record = (step: UndoStepRecord, action: string, sessionId: string | null, playerId: string | null, voided: string[] = [], restored: string[] = [], details?: Record<string, unknown>) =>
    actions.push({ step_index: step.step_index, op: step.op, action, session_id: sessionId, player_id: playerId, voided_entry_ids: voided, restored_entry_ids: restored, ...(details ? { details } : {}) });

  for (let idx = snapshot.steps.length - 1; idx >= 0; idx--) {
    const step = snapshot.steps[idx]!;
    const voidedIds: string[] = [], restoredIds: string[] = [];
    switch (step.op) {
      case 'sessions.create':
        await db.query('UPDATE game_sessions SET deleted_at = clock_timestamp(), share_token = NULL WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId]);
        await bumpTracked(step.session_id);
        if (step.created_player_ids?.length) {
          await db.query('UPDATE players SET deleted_at = clock_timestamp() WHERE banker_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL', [bankerId, step.created_player_ids]);
        }
        record(step, 'soft_delete_created_session', step.session_id, null, [], [], step.created_player_ids?.length ? { soft_deleted_new_player_ids: step.created_player_ids } : undefined);
        break;
      case 'sessions.update': {
        await db.query('UPDATE game_sessions SET name = $3, played_on = $4, location = $5, game = $6, big_blind_minor = $7 WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId, step.before.name, step.before.played_on, step.before.location, step.before.game, step.before.big_blind_minor]);
        const rev = await bumpTracked(step.session_id);
        await event(db, bankerId, step.session_id, rev, step.details_changed ? 'details_changed' : 'renamed', { old: step.after, new: step.before, undo_proposal_id: proposalId });
        record(step, 'restore_session_details', step.session_id, null);
        break;
      }
      case 'sessions.start':
      case 'sessions.timing': {
        await db.query('UPDATE game_sessions SET started_at = $3, ended_at = $4 WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId, step.before.started_at, step.before.ended_at]);
        const rev = await bumpTracked(step.session_id);
        await event(db, bankerId, step.session_id, rev, 'timing_corrected', { old: step.after, new: step.before, undo_proposal_id: proposalId });
        record(step, 'restore_session_timing', step.session_id, null);
        break;
      }
      case 'sessions.close': {
        await db.query("UPDATE game_sessions SET status = 'open', closed_at = NULL, closed_balanced = NULL, ended_at = $3 WHERE id = $1 AND banker_id = $2", [step.session_id, bankerId, step.before_ended_at]);
        const rev = await bumpTracked(step.session_id);
        await event(db, bankerId, step.session_id, rev, 'reopened', { reason: 'Proposal undo', old: { ended_at: step.after_ended_at }, new: { ended_at: step.before_ended_at }, undo_proposal_id: proposalId });
        record(step, 'reopen_closed_session', step.session_id, null);
        break;
      }
      case 'sessions.reopen': {
        await db.query("UPDATE game_sessions SET status = 'closed', closed_at = $3::timestamptz, closed_balanced = $4, ended_at = $5 WHERE id = $1 AND banker_id = $2", [step.session_id, bankerId, step.before_closed_at, step.before_closed_balanced, step.before_ended_at]);
        const rev = await bumpTracked(step.session_id);
        await event(db, bankerId, step.session_id, rev, 'closed', { restored_by_undo: true, undo_proposal_id: proposalId });
        record(step, 'reclose_reopened_session', step.session_id, null);
        break;
      }
      case 'sessions.share': {
        const cur = (await db.query<{ share_token: string | null }>('SELECT share_token FROM game_sessions WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId])).rows[0]!;
        await db.query('UPDATE game_sessions SET share_token = $3 WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId, step.before_share_token]);
        const rev = await bumpTracked(step.session_id);
        const kind = step.before_share_token === null ? 'share_disabled' : cur.share_token === null || cur.share_token === step.before_share_token ? 'share_enabled' : 'share_rotated';
        await event(db, bankerId, step.session_id, rev, kind, { undo_proposal_id: proposalId });
        record(step, 'restore_share_state', step.session_id, null, [], [], { sharing_enabled: step.before_share_token !== null });
        break;
      }
      case 'sessions.delete':
        await db.query('UPDATE game_sessions SET deleted_at = NULL, share_token = NULL WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId]);
        await bumpTracked(step.session_id);
        record(step, 'restore_deleted_session', step.session_id, null, [], [], { sharing_enabled: false, sharing_kept_disabled: step.before_had_share });
        break;
      case 'sessions.restore':
        await db.query('UPDATE game_sessions SET deleted_at = $3::timestamptz, share_token = NULL WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId, step.before_deleted_at]);
        await bumpTracked(step.session_id);
        for (const p of step.auto_restored_players) await db.query('UPDATE players SET deleted_at = $3::timestamptz WHERE id = $1 AND banker_id = $2', [p.id, bankerId, p.before_deleted_at]);
        record(step, 'redelete_restored_session', step.session_id, null, [], [], { re_deleted_player_ids: step.auto_restored_players.map(p => p.id) });
        break;
      case 'seats.add': {
        const ref = (await db.query<{ referenced: boolean }>(
          `SELECT (EXISTS (SELECT 1 FROM ledger_entries WHERE session_id = $1 AND player_id = $2 AND banker_id = $3)
            OR EXISTS (SELECT 1 FROM session_player_removals WHERE session_id = $1 AND player_id = $2 AND banker_id = $3)) AS referenced`,
          [step.session_id, step.player_id, bankerId],
        )).rows[0]!.referenced;
        if (!ref) {
          await db.query('DELETE FROM session_players WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [step.session_id, step.player_id, bankerId]);
        } else {
          await db.query('UPDATE session_players SET removed_at = clock_timestamp() WHERE session_id = $1 AND player_id = $2 AND banker_id = $3 AND removed_at IS NULL', [step.session_id, step.player_id, bankerId]);
          await db.query(
            `INSERT INTO session_player_removals(id,session_id,player_id,banker_id) SELECT $1,$2,$3,$4
             WHERE NOT EXISTS (SELECT 1 FROM session_player_removals WHERE session_id = $2 AND player_id = $3 AND banker_id = $4 AND restored_at IS NULL)`,
            [randomUUID(), step.session_id, step.player_id, bankerId],
          );
        }
        await bumpTracked(step.session_id);
        if (step.created_new_player) await db.query('UPDATE players SET deleted_at = clock_timestamp() WHERE id = $1 AND banker_id = $2 AND deleted_at IS NULL', [step.player_id, bankerId]);
        record(step, ref ? 'mark_seat_removed' : 'unseat_player', step.session_id, step.player_id, [], [], { mode: ref ? 'marked_removed' : 'unseated', soft_deleted_new_player: step.created_new_player });
        break;
      }
      case 'seats.remove': {
        await db.query('UPDATE session_players SET removed_at = NULL WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [step.session_id, step.player_id, bankerId]);
        await db.query('UPDATE session_player_removals SET restored_at = clock_timestamp() WHERE session_id = $1 AND player_id = $2 AND banker_id = $3 AND restored_at IS NULL', [step.session_id, step.player_id, bankerId]);
        const rev = await bumpTracked(step.session_id);
        for (const origId of step.voided_entry_ids) {
          if (createdByProposal.has(origId)) continue;
          const restored = await ensureEntryRestored(db, bankerId, step.session_id, rev, origId);
          if (restored.restoredId) restoredIds.push(restored.restoredId);
        }
        record(step, 'restore_removed_seat', step.session_id, step.player_id, [], restoredIds);
        break;
      }
      case 'seats.restore': {
        const newRemovalId = randomUUID();
        await db.query('UPDATE session_player_removals SET restored_at = clock_timestamp() WHERE session_id = $1 AND player_id = $2 AND banker_id = $3 AND restored_at IS NULL', [step.session_id, step.player_id, bankerId]);
        await db.query('INSERT INTO session_player_removals(id,session_id,player_id,banker_id,removed_at) VALUES ($1,$2,$3,$4,$5::timestamptz)', [newRemovalId, step.session_id, step.player_id, bankerId, step.before_removed_at]);
        await db.query('UPDATE session_players SET removed_at = $4::timestamptz WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [step.session_id, step.player_id, bankerId, step.before_removed_at]);
        const liveToVoid: string[] = [];
        for (const entryId of step.created_restored_entry_ids) {
          if (await isEntryVoided(db, bankerId, step.session_id, entryId)) {
            const revived = await ensureEntryRestored(db, bankerId, step.session_id, await bumpTracked(step.session_id), entryId);
            if (revived.restoredId) restoredIds.push(revived.restoredId);
            liveToVoid.push(revived.liveId);
          } else liveToVoid.push(entryId);
        }
        const rev = await bumpTracked(step.session_id);
        for (const liveId of liveToVoid) {
          const voidId = await voidEntryIfLive(db, bankerId, step.session_id, rev, liveId, newRemovalId);
          if (voidId) voidedIds.push(voidId);
        }
        if (step.before_player_deleted_at !== null) await db.query('UPDATE players SET deleted_at = $3::timestamptz WHERE id = $1 AND banker_id = $2', [step.player_id, bankerId, step.before_player_deleted_at]);
        record(step, 'reremove_restored_seat', step.session_id, step.player_id, voidedIds, restoredIds);
        break;
      }
      case 'entries.add': {
        const rev = await bumpTracked(step.session_id);
        for (const entryId of step.created_entry_ids) {
          const voidId = await voidEntryIfLive(db, bankerId, step.session_id, rev, entryId);
          if (voidId) voidedIds.push(voidId);
        }
        if (step.auto_started_timer) {
          await db.query('UPDATE game_sessions SET started_at = NULL, ended_at = $3 WHERE id = $1 AND banker_id = $2', [step.session_id, bankerId, step.before_ended_at]);
          await event(db, bankerId, step.session_id, rev, 'timing_corrected', { old: { started_at: step.after_started_at, ended_at: step.before_ended_at }, new: { started_at: null, ended_at: step.before_ended_at }, undo_proposal_id: proposalId });
        }
        record(step, 'void_added_entries', step.session_id, step.player_id, voidedIds, [], step.auto_started_timer ? { restored_auto_started_timer: true } : undefined);
        break;
      }
      case 'entries.edit': {
        const rev = await bumpTracked(step.session_id);
        const voidId = await voidEntryIfLive(db, bankerId, step.session_id, rev, step.replacement_entry_id);
        if (voidId) voidedIds.push(voidId);
        if (!createdByProposal.has(step.original_entry_id)) {
          const restored = await ensureEntryRestored(db, bankerId, step.session_id, rev, step.original_entry_id);
          if (restored.restoredId) restoredIds.push(restored.restoredId);
        }
        record(step, 'revert_edited_entry', step.session_id, step.player_id, voidedIds, restoredIds);
        break;
      }
      case 'entries.delete': {
        const rev = await bumpTracked(step.session_id);
        if (!createdByProposal.has(step.original_entry_id)) {
          const restored = await ensureEntryRestored(db, bankerId, step.session_id, rev, step.original_entry_id);
          if (restored.restoredId) restoredIds.push(restored.restoredId);
        }
        record(step, 'restore_deleted_entry', step.session_id, step.player_id, [], restoredIds);
        break;
      }
      case 'entries.restore': {
        const rev = await bumpTracked(step.session_id);
        const voidId = await voidEntryIfLive(db, bankerId, step.session_id, rev, step.restored_entry_id);
        if (voidId) voidedIds.push(voidId);
        record(step, 'void_restored_entry', step.session_id, step.player_id, voidedIds);
        break;
      }
      case 'players.create':
        await db.query('UPDATE players SET deleted_at = clock_timestamp() WHERE id = $1 AND banker_id = $2 AND deleted_at IS NULL', [step.player_id, bankerId]);
        record(step, 'soft_delete_created_player', null, step.player_id);
        break;
      case 'players.rename': {
        await db.query('UPDATE players SET display_name = $3, name_key = $4 WHERE id = $1 AND banker_id = $2', [step.player_id, bankerId, step.before_display_name, recordName(step.before_display_name)]);
        const linked = (await db.query<{ session_id: string }>(
          `SELECT sp.session_id FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
           WHERE sp.player_id = $1 AND sp.banker_id = $2 AND s.deleted_at IS NULL ORDER BY sp.session_id`, [step.player_id, bankerId],
        )).rows.map(r => r.session_id);
        const candidates = [...new Set([...step.affected_session_ids, ...linked])].sort();
        const activeTargets = candidates.length
          ? (await db.query<{ id: string }>('SELECT id FROM game_sessions WHERE banker_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL ORDER BY id', [bankerId, candidates])).rows.map(r => r.id)
          : [];
        for (const sid of activeTargets) {
          const rev = await bumpTracked(sid);
          await event(db, bankerId, sid, rev, 'renamed', { player_id: step.player_id, display_name: step.before_display_name, undo_proposal_id: proposalId });
        }
        record(step, 'restore_player_name', null, step.player_id, [], [], { restored_display_name: step.before_display_name, bumped_session_ids: activeTargets });
        break;
      }
      case 'players.delete':
        await db.query('UPDATE players SET deleted_at = NULL WHERE id = $1 AND banker_id = $2', [step.player_id, bankerId]);
        record(step, 'restore_deleted_player', null, step.player_id);
        break;
      case 'players.restore':
        await db.query('UPDATE players SET deleted_at = $3::timestamptz WHERE id = $1 AND banker_id = $2', [step.player_id, bankerId, step.before_deleted_at]);
        record(step, 'redelete_restored_player', null, step.player_id);
        break;
    }
  }

  for (const s of snapshot.touched_sessions) if (!bumpedSessions.has(s.id)) await bumpTracked(s.id);
  const revMap = snapshot.touched_sessions.length
    ? new Map((await db.query<{ id: string; revision: string }>('SELECT id, revision::text FROM game_sessions WHERE banker_id = $1 AND id = ANY($2::uuid[]) ORDER BY id', [bankerId, snapshot.touched_sessions.map(s => s.id)])).rows.map(r => [r.id, r.revision]))
    : new Map<string, string>();
  const touchedPlayersOut = snapshot.touched_players.length
    ? (await db.query<{ id: string; display_name: string; deleted_at: string | null }>('SELECT id, display_name, deleted_at::text FROM players WHERE banker_id = $1 AND id = ANY($2::uuid[]) ORDER BY id', [bankerId, snapshot.touched_players.map(p => p.id)])).rows.map(r => ({ id: r.id, display_name: r.display_name, deleted: r.deleted_at !== null }))
    : [];
  return {
    actions,
    touched_sessions: snapshot.touched_sessions.map(s => ({ id: s.id, before_undo_revision: s.after_revision, after_undo_revision: revMap.get(s.id)! })),
    touched_players: touchedPlayersOut,
  };
}
