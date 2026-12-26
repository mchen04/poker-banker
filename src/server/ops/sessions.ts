import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Transaction } from '../db.js';
import { conflict, notFound } from '../errors.js';
import * as v from '../validation.js';
import { assertOpen, bump, event, isoTimeMicro, loadSession, lockPlayers, recordName, serverTime, sessionRow, type Queryable } from '../store.js';
import { DEFAULT_PAGE_LIMIT, decodePageToken, optionalPageLimit, optionalPageToken, slicePage } from './paging.js';
import { defineMutationOp, defineReadOp } from './types.js';

export type SessionSummary = { id: string; name: string; played_on: string; currency: string; status: string; revision: string };
export type DeletedSessionSummary = SessionSummary & { deleted_at: string };

export async function assertTimingEntries(db: Transaction, banker: string, id: string, start: string | null, end: string | null) {
  const outside = await db.query(
    `SELECT e.id FROM ledger_entries e
     WHERE e.session_id = $1 AND e.banker_id = $2 AND e.kind IN ('buy_in', 'cash_out') AND e.voids_entry_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.voids_entry_id = e.id AND v.session_id = $1 AND v.banker_id = $2)
     AND (($3::timestamptz IS NOT NULL AND e.occurred_at < $3) OR ($4::timestamptz IS NOT NULL AND e.occurred_at > $4)) LIMIT 1`,
    [id, banker, start, end],
  );
  if (outside.rowCount) conflict('entries_outside_timing', 'Timing must include the effective entries');
}

export async function runSessionsList(
  db: Queryable, bankerId: string,
  options: { q?: string; status?: 'open' | 'closed'; limit: number; cursor?: readonly [string, string]; includeTotal: boolean },
) {
  const q = options.q ?? '', status = options.status ?? null;
  const total = options.includeTotal
    ? (await db.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM game_sessions WHERE banker_id = $1 AND deleted_at IS NULL
       AND position(lower($2) in lower(name)) > 0 AND ($3::text IS NULL OR status = $3)`,
      [bankerId, q, status],
    )).rows[0]!.total
    : 0;
  const result = await db.query<SessionSummary>(
    `SELECT id, name, to_char(played_on,'YYYY-MM-DD') AS played_on, currency, status, revision::text FROM game_sessions
     WHERE banker_id = $1 AND deleted_at IS NULL AND position(lower($2) in lower(name)) > 0
     AND ($5::text IS NULL OR status = $5) AND ($3::date IS NULL OR (played_on, id) < ($3::date, $4::uuid))
     ORDER BY played_on DESC, id DESC LIMIT $6`,
    [bankerId, q, options.cursor?.[0] ?? null, options.cursor?.[1] ?? null, status, options.limit + 1],
  );
  const page = slicePage(result.rows, options.limit, total, 'sessions.list', row => [row.played_on, row.id]);
  const last = page.items.at(-1);
  return { sessions: page.items, next: page.has_more && last ? `${last.played_on},${last.id}` : null, total: page.total, has_more: page.has_more, next_page_token: page.next_page_token };
}

export async function runSessionsDeleted(db: Queryable, bankerId: string, options: { limit: number; cursor?: readonly [string, string]; includeTotal: boolean }) {
  const total = options.includeTotal
    ? (await db.query<{ total: number }>('SELECT count(*)::int AS total FROM game_sessions WHERE banker_id = $1 AND deleted_at IS NOT NULL', [bankerId])).rows[0]!.total
    : 0;
  const result = await db.query<DeletedSessionSummary>(
    `SELECT id, name, to_char(played_on,'YYYY-MM-DD') AS played_on, currency, status, ${isoTimeMicro('deleted_at')} AS deleted_at, revision::text
     FROM game_sessions WHERE banker_id = $1 AND deleted_at IS NOT NULL
     AND ($2::timestamptz IS NULL OR (deleted_at, id) < ($2::timestamptz, $3::uuid))
     ORDER BY deleted_at DESC, id DESC LIMIT $4`,
    [bankerId, options.cursor?.[0] ?? null, options.cursor?.[1] ?? null, options.limit + 1],
  );
  const page = slicePage(result.rows, options.limit, total, 'sessions.deleted', row => [row.deleted_at, row.id]);
  const last = page.items.at(-1);
  return { sessions: page.items, next: page.has_more && last ? `${last.deleted_at},${last.id}` : null, total: page.total, has_more: page.has_more, next_page_token: page.next_page_token };
}

export async function runSessionGet(db: Queryable, bankerId: string, id: string, since?: string) {
  const row = await sessionRow(db, bankerId, id);
  return since !== undefined && row.revision === since ? null : loadSession(db, bankerId, id, false, row);
}

const sessionDetails = {
  location: v.name.nullable().optional().describe('Optional venue or location label (null clears)'),
  game: v.name.nullable().optional().describe('Optional game type such as NLH or PLO (null clears)'),
  big_blind_minor: v.positiveMinor.nullable().optional().describe('Optional positive big blind in integer minor units (null clears)'),
};

export const sessionOps = {
  'sessions.list': defineReadOp({
    name: 'sessions.list', assistant: 'read', snapshot: true,
    summary: 'List and search active games with keyset paging',
    cli: { path: ['sessions', 'list'], positional: [], examples: ['poker sessions list', 'poker sessions list --status open --q Friday --limit 20'] },
    input: z.strictObject({
      q: z.string().max(100).optional().describe('Case-insensitive substring filter on game name'),
      status: z.enum(['open', 'closed']).optional().describe('Filter by game status: open or closed'),
      limit: optionalPageLimit, page_token: optionalPageToken,
    }).describe('Parameters for listing active games'),
    run: async ({ db, bankerId }, input) => {
      const cursor = input.page_token ? decodePageToken('sessions.list', input.page_token, v.cursor) : undefined;
      const { sessions, total, has_more, next_page_token } = await runSessionsList(db, bankerId, { q: input.q, status: input.status, limit: input.limit ?? DEFAULT_PAGE_LIMIT, cursor, includeTotal: true });
      return { sessions, total, has_more, next_page_token };
    },
  }),
  'sessions.deleted': defineReadOp({
    name: 'sessions.deleted', assistant: 'read', snapshot: true,
    summary: 'List soft-deleted games with keyset paging',
    cli: { path: ['sessions', 'deleted'], positional: [], examples: ['poker sessions deleted', 'poker sessions deleted --limit 20'] },
    input: z.strictObject({ limit: optionalPageLimit, page_token: optionalPageToken }).describe('Parameters for listing soft-deleted games'),
    run: async ({ db, bankerId }, input) => {
      const cursor = input.page_token ? decodePageToken('sessions.deleted', input.page_token, v.deletedCursor) : undefined;
      const { sessions, total, has_more, next_page_token } = await runSessionsDeleted(db, bankerId, { limit: input.limit ?? DEFAULT_PAGE_LIMIT, cursor, includeTotal: true });
      return { sessions, total, has_more, next_page_token };
    },
  }),
  'sessions.get': defineReadOp({
    name: 'sessions.get', assistant: 'read', snapshot: true,
    summary: 'Get one game with players, totals, timer, entries, and events',
    cli: { path: ['sessions', 'get'], positional: ['id'], examples: ['poker sessions get <session-id>'] },
    input: z.strictObject({ id: v.id.describe('Game session UUID') }).describe('Parameters for fetching one game'),
    run: async ({ db, bankerId }, input) => (await runSessionGet(db, bankerId, input.id))!,
  }),
  'sessions.create': defineMutationOp({
    name: 'sessions.create', assistant: 'propose',
    summary: 'Create a new open poker game and optionally seat existing or new players',
    cli: {
      path: ['sessions', 'create'], positional: [],
      examples: [
        'poker sessions create --name "Friday Night" --played-on 2026-11-10 --currency USD --big-blind-minor 200',
        'poker sessions create --name "Friday Night" --played-on 2026-11-10 --currency USD --player-ids <player-id> --new-player-names "Maya"',
      ],
    },
    input: z.strictObject({
      name: v.name.describe('Game name (1-100 chars)'),
      played_on: v.date.describe('Game date in YYYY-MM-DD format'),
      currency: v.currency.describe('ISO 4217 3-letter currency code such as USD, EUR, or JPY'),
      ...sessionDetails,
      player_ids: v.sessionPlayerIds.optional().describe('Optional existing active roster player UUIDs to seat in the new game'),
      new_player_names: v.sessionNewPlayerNames.optional().describe('Optional display names for new players to create and seat in the new game'),
    }).describe('Parameters for creating a game'),
    run: async ({ db, bankerId }, input) => {
      const playerIds = input.player_ids ?? [];
      const newPlayerNames = input.new_player_names ?? [];
      if (new Set(playerIds).size !== playerIds.length) {
        conflict('already_seated', 'Each player can only be seated once');
      }
      if (playerIds.length) {
        await lockPlayers(db, bankerId, playerIds);
        const existing = await db.query<{ id: string }>(
          'SELECT id FROM players WHERE banker_id = $1 AND deleted_at IS NULL AND id = ANY($2::uuid[])',
          [bankerId, playerIds],
        );
        if (existing.rows.length !== playerIds.length) notFound();
      }
      const id = randomUUID();
      await db.query(
        'INSERT INTO game_sessions(id,banker_id,name,played_on,currency,location,game,big_blind_minor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, bankerId, input.name, input.played_on, input.currency, input.location ?? null, input.game ?? null, input.big_blind_minor ?? null],
      );
      const createdRow = await sessionRow(db, bankerId, id, true);
      const newPlayerIds: string[] = [];
      if (newPlayerNames.length) {
        for (let i = 0; i < newPlayerNames.length; i++) newPlayerIds.push(randomUUID());
        await db.query(
          `INSERT INTO players(id,banker_id,display_name,name_key)
           SELECT id, $1, display_name, name_key
           FROM unnest($2::uuid[], $3::text[], $4::text[]) AS t(id, display_name, name_key)`,
          [bankerId, newPlayerIds, newPlayerNames, newPlayerNames.map(recordName)],
        );
      }
      const seatIds = [...playerIds, ...newPlayerIds];
      if (seatIds.length) {
        // Offset added_at by 1 microsecond per seat so loadSession preserves the submitted seat order inside one transaction.
        await db.query(
          `INSERT INTO session_players(session_id,player_id,banker_id,added_at)
           SELECT $1, t.player_id, $2, now() + ((t.ord - 1) * interval '1 microsecond')
           FROM unnest($3::uuid[]) WITH ORDINALITY AS t(player_id, ord)`,
          [id, bankerId, seatIds],
        );
      }
      await event(db, bankerId, id, '1', 'created');
      return loadSession(db, bankerId, id, false, createdRow);
    },
  }),
  'sessions.update': defineMutationOp({
    name: 'sessions.update', assistant: 'propose',
    summary: 'Update an open game name, date, location, game type, or big blind',
    cli: { path: ['sessions', 'update'], positional: ['id'], examples: ['poker sessions update <session-id> --name "Saturday Night" --location "Home"'] },
    input: z.strictObject({
      id: v.id.describe('Open game session UUID'),
      name: v.name.optional().describe('New game name (1-100 chars)'),
      played_on: v.date.optional().describe('New game date in YYYY-MM-DD format'),
      ...sessionDetails,
    }).refine(value => Object.keys(value).some(key => key !== 'id'), 'Provide at least one field to update')
      .describe('Parameters for updating an open game'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true);
      assertOpen(row);
      const old = { name: row.name, played_on: row.played_on, location: row.location, game: row.game, big_blind_minor: row.big_blind_minor };
      const next = {
        name: input.name ?? row.name, played_on: input.played_on ?? row.played_on,
        location: input.location === undefined ? row.location : input.location,
        game: input.game === undefined ? row.game : input.game,
        big_blind_minor: input.big_blind_minor === undefined ? row.big_blind_minor : input.big_blind_minor,
      };
      await db.query('UPDATE game_sessions SET name = $3, played_on = $4, location = $5, game = $6, big_blind_minor = $7 WHERE id = $1 AND banker_id = $2', [input.id, bankerId, next.name, next.played_on, next.location, next.game, next.big_blind_minor]);
      const revision = await bump(db, bankerId, input.id);
      const details = input.location !== undefined || input.game !== undefined || input.big_blind_minor !== undefined;
      await event(db, bankerId, input.id, revision, details ? 'details_changed' : 'renamed', { old, new: next });
      return loadSession(db, bankerId, input.id);
    },
  }),
  'sessions.start': defineMutationOp({
    name: 'sessions.start', assistant: 'propose',
    summary: 'Start an unset session timer manually',
    cli: { path: ['sessions', 'start'], positional: ['id'], examples: ['poker sessions start <session-id>'] },
    input: z.strictObject({ id: v.id.describe('Open game session UUID') }).describe('Parameters for starting a session timer'),
    run: async ({ db, bankerId, now }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true);
      assertOpen(row);
      if (row.started_at !== null) conflict('timer_started', 'Correct timing to change a started timer');
      const startedAt = now ?? row.server_now!;
      await assertTimingEntries(db, bankerId, input.id, startedAt, null);
      await db.query('UPDATE game_sessions SET started_at = $3, ended_at = NULL WHERE id = $1 AND banker_id = $2', [input.id, bankerId, startedAt]);
      const revision = await bump(db, bankerId, input.id);
      await event(db, bankerId, input.id, revision, 'timer_started', { old: { started_at: row.started_at, ended_at: row.ended_at }, new: { started_at: startedAt, ended_at: null } });
      return loadSession(db, bankerId, input.id);
    },
  }),
  'sessions.timing': defineMutationOp({
    name: 'sessions.timing', assistant: 'propose',
    summary: 'Correct start and end times of an open game',
    cli: { path: ['sessions', 'timing'], positional: ['id'], examples: ['poker sessions timing <session-id> --started-at 2026-11-10T19:00:00Z --ended-at null'] },
    input: z.strictObject({
      id: v.id.describe('Open game session UUID'),
      started_at: v.timestamp.describe('ISO-8601 start timestamp with timezone offset'),
      ended_at: v.timestamp.nullable().describe('ISO-8601 end timestamp with offset, or null while running'),
    }).refine(value => value.ended_at === null || Date.parse(value.ended_at) >= Date.parse(value.started_at), 'End must be at or after start')
      .describe('Parameters for correcting session timing'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true);
      assertOpen(row);
      await assertTimingEntries(db, bankerId, input.id, input.started_at, input.ended_at);
      await db.query('UPDATE game_sessions SET started_at = $3, ended_at = $4 WHERE id = $1 AND banker_id = $2', [input.id, bankerId, input.started_at, input.ended_at]);
      const revision = await bump(db, bankerId, input.id);
      await event(db, bankerId, input.id, revision, 'timing_corrected', { old: { started_at: row.started_at, ended_at: row.ended_at }, new: { started_at: input.started_at, ended_at: input.ended_at } });
      return loadSession(db, bankerId, input.id);
    },
  }),
  'sessions.close': defineMutationOp({
    name: 'sessions.close', assistant: 'propose',
    summary: 'Close an open game after every seated player with entries has cashed out',
    cli: { path: ['sessions', 'close'], positional: ['id'], examples: ['poker sessions close <session-id> --expected-revision 8', 'poker sessions close <session-id> --expected-revision 8 --accept-discrepancy-minor -2000'] },
    input: z.strictObject({
      id: v.id.describe('Open game session UUID'),
      expected_revision: v.revision.describe('Current session revision integer string'),
      accept_discrepancy_minor: v.signedMinor.optional().describe('Exact signed chip discrepancy (total_out - total_in; negative for shortfall, positive for surplus) in minor units required when unbalanced'),
    }).describe('Parameters for closing a game'),
    run: async ({ db, bankerId, now }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true);
      assertOpen(row);
      if (row.revision !== input.expected_revision) conflict('revision_mismatch', 'Session changed. Review it before closing');
      const state = await loadSession(db, bankerId, input.id, false, row);
      if (state.players.some(player => player.state === 'playing' || (player.state === 'seated' && (player.payment_in_minor !== '0' || player.payment_out_minor !== '0' || player.expense_minor !== '0')))) {
        conflict('players_active', 'Cash out every player with entries before closing');
      }
      const discrepancy = state.totals.discrepancy_minor!;
      if (discrepancy !== '0' && input.accept_discrepancy_minor !== discrepancy) conflict('discrepancy_unaccepted', 'Accept the exact discrepancy before closing');
      const endedAt = row.ended_at ?? now ?? await serverTime(db);
      await assertTimingEntries(db, bankerId, input.id, row.started_at, endedAt);
      if (row.started_at !== null && Date.parse(endedAt) < Date.parse(row.started_at)) conflict('invalid_timing', 'End must be at or after start');
      await db.query("UPDATE game_sessions SET status = 'closed', closed_at = now(), closed_balanced = $3, ended_at = $4 WHERE id = $1 AND banker_id = $2", [input.id, bankerId, discrepancy === '0', endedAt]);
      const revision = await bump(db, bankerId, input.id);
      await event(db, bankerId, input.id, revision, 'closed', { discrepancy_minor: discrepancy, old: { ended_at: row.ended_at }, new: { ended_at: endedAt } });
      return loadSession(db, bankerId, input.id);
    },
  }),
  'sessions.reopen': defineMutationOp({
    name: 'sessions.reopen', assistant: 'propose',
    summary: 'Reopen a closed game with a recorded reason',
    cli: { path: ['sessions', 'reopen'], positional: ['id'], examples: ['poker sessions reopen <session-id> --reason "Fix final cash-out"'] },
    input: z.strictObject({
      id: v.id.describe('Closed game session UUID'),
      reason: z.string().trim().min(1).max(500).describe('Reason for reopening (1-500 chars)'),
    }).describe('Parameters for reopening a closed game'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true);
      if (row.status !== 'closed') conflict('session_open', 'This session is already open');
      await db.query("UPDATE game_sessions SET status = 'open', closed_at = NULL, closed_balanced = NULL WHERE id = $1 AND banker_id = $2", [input.id, bankerId]);
      const revision = await bump(db, bankerId, input.id);
      await event(db, bankerId, input.id, revision, 'reopened', { reason: input.reason });
      return loadSession(db, bankerId, input.id);
    },
  }),
  'sessions.share': defineMutationOp({
    name: 'sessions.share', assistant: 'propose',
    summary: 'Enable, rotate, or disable the read-only viewer link for an open game',
    cli: { path: ['sessions', 'share'], positional: ['id'], examples: ['poker sessions share <session-id> --action enable', 'poker sessions share <session-id> --action disable'] },
    input: z.strictObject({
      id: v.id.describe('Open game session UUID'),
      action: z.enum(['enable', 'rotate', 'disable']).describe('Share action: enable, rotate, or disable'),
    }).describe('Parameters for changing a game viewer share link'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true);
      assertOpen(row);
      const token = input.action === 'disable' ? null : input.action === 'enable' && row.share_token ? row.share_token : randomBytes(16).toString('base64url');
      await db.query('UPDATE game_sessions SET share_token = $3 WHERE id = $1 AND banker_id = $2', [input.id, bankerId, token]);
      const revision = await bump(db, bankerId, input.id);
      await event(db, bankerId, input.id, revision, `share_${input.action === 'enable' ? 'enabled' : input.action === 'rotate' ? 'rotated' : 'disabled'}`);
      return loadSession(db, bankerId, input.id);
    },
  }),
  'sessions.delete': defineMutationOp({
    name: 'sessions.delete', assistant: 'propose',
    summary: 'Soft-delete a game and disable its viewer link',
    cli: { path: ['sessions', 'delete'], positional: ['id'], examples: ['poker sessions delete <session-id>'] },
    input: z.strictObject({ id: v.id.describe('Active game session UUID') }).describe('Parameters for soft-deleting a game'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.id, true, true);
      if (row.deleted_at != null) conflict('already_deleted', 'This session is already deleted');
      await db.query('UPDATE game_sessions SET deleted_at = clock_timestamp(), share_token = NULL WHERE id = $1 AND banker_id = $2', [input.id, bankerId]);
      await bump(db, bankerId, input.id);
      return loadSession(db, bankerId, input.id, true);
    },
  }),
  'sessions.restore': defineMutationOp({
    name: 'sessions.restore', assistant: 'propose',
    summary: 'Restore a soft-deleted game with sharing kept disabled',
    cli: { path: ['sessions', 'restore'], positional: ['id'], examples: ['poker sessions restore <session-id>'] },
    input: z.strictObject({ id: v.id.describe('Deleted game session UUID') }).describe('Parameters for restoring a soft-deleted game'),
    run: async ({ db, bankerId }, input) => {
      const seated = () => db.query<{ player_id: string }>('SELECT player_id FROM session_players WHERE session_id = $1 AND banker_id = $2 AND removed_at IS NULL', [input.id, bankerId]);
      await lockPlayers(db, bankerId, (await seated()).rows.map(row => row.player_id));
      const row = await sessionRow(db, bankerId, input.id, true, true);
      if (row.deleted_at == null) conflict('session_active', 'This session is not deleted');
      await lockPlayers(db, bankerId, (await seated()).rows.map(row => row.player_id));
      await db.query('UPDATE game_sessions SET deleted_at = NULL, share_token = NULL WHERE id = $1 AND banker_id = $2', [input.id, bankerId]);
      await db.query(`UPDATE players SET deleted_at = NULL WHERE banker_id = $1 AND deleted_at IS NOT NULL
        AND id IN (SELECT player_id FROM session_players WHERE session_id = $2 AND banker_id = $1 AND removed_at IS NULL)`, [bankerId, input.id]);
      await bump(db, bankerId, input.id);
      return loadSession(db, bankerId, input.id);
    },
  }),
  'suggestions.list': defineReadOp({
    name: 'suggestions.list', assistant: 'read',
    summary: 'List distinct past game locations and game types',
    cli: { path: ['suggestions'], positional: [], examples: ['poker suggestions'] },
    input: z.strictObject({}).describe('No parameters required'),
    run: async ({ db, bankerId }) => {
      const rows = await db.query<{ location: string | null; game: string | null }>('SELECT DISTINCT location, game FROM game_sessions WHERE banker_id = $1 AND deleted_at IS NULL', [bankerId]);
      return {
        locations: [...new Set(rows.rows.flatMap(row => row.location === null ? [] : [row.location]))].sort(),
        games: [...new Set(rows.rows.flatMap(row => row.game === null ? [] : [row.game]))].sort(),
      };
    },
  }),
};
