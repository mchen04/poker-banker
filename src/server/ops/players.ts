import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { conflict } from '../errors.js';
import * as v from '../validation.js';
import { isoTimeMicro, lockPlayers, playerHistory, playerRecord, playerRoster, playerRosterSummaries, playerSessions, recordName, type PlayerRecord, type PlayerRosterSummary, type Queryable } from '../store.js';
import { playerReport } from '../../domain/report.js';
import { DEFAULT_PAGE_LIMIT, decodePageToken, optionalPageLimit, optionalPageToken, slicePage } from './paging.js';
import { defineMutationOp, defineReadOp } from './types.js';

export type DeletedPlayerSummary = { id: string; display_name: string; deleted_at: string };

// Opposite-sign debts across separate sessions never cancel, so check per-session balance <> 0.
const outstandingExistsSql = `EXISTS (
  SELECT 1 FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
  WHERE sp.banker_id = p.banker_id AND sp.player_id = p.id AND sp.removed_at IS NULL AND s.deleted_at IS NULL
    AND (SELECT coalesce(sum(CASE WHEN e.kind IN ('buy_in','payment_out') THEN e.amount_minor::numeric WHEN e.kind IN ('cash_out','payment_in') THEN -e.amount_minor::numeric ELSE 0 END), 0)
         FROM ledger_entries e WHERE e.banker_id = sp.banker_id AND e.session_id = sp.session_id AND e.player_id = sp.player_id
           AND e.voids_entry_id IS NULL AND e.kind <> 'expense'
           AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.voids_entry_id = e.id AND v.session_id = e.session_id AND v.banker_id = e.banker_id)) <> 0)`;

const playerCursor = z.tuple([z.string().max(1000), v.id]);

export async function runPlayersList(
  db: Queryable, bankerId: string,
  options: { q?: string; minimal?: boolean; outstandingOnly?: boolean; limit?: number; cursor?: readonly [string, string]; includeTotal: boolean },
): Promise<{ players: (PlayerRecord | PlayerRosterSummary)[]; total: number; has_more: boolean; next_page_token: string | null }> {
  const search = recordName(options.q ?? ''), outstandingOnly = options.outstandingOnly ?? false;
  if (options.limit === undefined && !outstandingOnly && !options.cursor && !options.includeTotal) {
    const players = options.minimal
      ? (await db.query<PlayerRecord>('SELECT id,display_name,created_at::text,deleted_at::text FROM players WHERE banker_id=$1 AND deleted_at IS NULL AND position($2 in name_key)>0 ORDER BY name_key,id', [bankerId, search])).rows
      : await playerRoster(db, bankerId, search);
    return { players, total: players.length, has_more: false, next_page_token: null };
  }
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
  const where = `WHERE p.banker_id = $1 AND p.deleted_at IS NULL AND position($2 in p.name_key) > 0${outstandingOnly ? ` AND ${outstandingExistsSql}` : ''}`;
  const total = options.includeTotal
    ? (await db.query<{ total: number }>(`SELECT count(*)::int AS total FROM players p ${where}`, [bankerId, search])).rows[0]!.total
    : 0;
  const rows = await db.query<PlayerRecord & { name_key: string }>(
    `SELECT p.id, p.display_name, p.created_at::text, p.deleted_at::text, p.name_key FROM players p ${where}
     AND ($3::text IS NULL OR (p.name_key, p.id) > ($3::text, $4::uuid)) ORDER BY p.name_key ASC, p.id ASC LIMIT $5`,
    [bankerId, search, options.cursor?.[0] ?? null, options.cursor?.[1] ?? null, limit + 1],
  );
  const page = slicePage(rows.rows, limit, total, 'players.list', row => [row.name_key, row.id]);
  const records: PlayerRecord[] = page.items.map(({ name_key: _, ...record }) => record);
  return { players: options.minimal ? records : await playerRosterSummaries(db, bankerId, records), total: page.total, has_more: page.has_more, next_page_token: page.next_page_token };
}

export async function runPlayersDeleted(db: Queryable, bankerId: string, options: { limit: number; cursor?: readonly [string, string]; includeTotal: boolean }) {
  const total = options.includeTotal
    ? (await db.query<{ total: number }>('SELECT count(*)::int AS total FROM players WHERE banker_id = $1 AND deleted_at IS NOT NULL', [bankerId])).rows[0]!.total
    : 0;
  const result = await db.query<DeletedPlayerSummary>(
    `SELECT id, display_name, ${isoTimeMicro('deleted_at')} AS deleted_at FROM players
     WHERE banker_id = $1 AND deleted_at IS NOT NULL AND ($2::timestamptz IS NULL OR (deleted_at, id) < ($2::timestamptz, $3::uuid))
     ORDER BY deleted_at DESC, id DESC LIMIT $4`,
    [bankerId, options.cursor?.[0] ?? null, options.cursor?.[1] ?? null, options.limit + 1],
  );
  const page = slicePage(result.rows, options.limit, total, 'players.deleted', row => [row.deleted_at, row.id]);
  const last = page.items.at(-1);
  return { players: page.items, next: page.has_more && last ? `${last.deleted_at},${last.id}` : null, total: page.total, has_more: page.has_more, next_page_token: page.next_page_token };
}

export const playerOps = {
  'players.list': defineReadOp({
    name: 'players.list', assistant: 'read', snapshot: true,
    summary: 'List and search roster players with cumulative results, outstanding balances, and keyset paging',
    cli: { path: ['players', 'list'], positional: [], examples: ['poker players list', 'poker players list --q Maya --outstanding-only true --limit 50'] },
    input: z.strictObject({
      q: z.string().max(100).optional().describe('Case-insensitive NFKC substring search on player name'),
      minimal: z.boolean().optional().describe('When true, omit cumulative and outstanding summaries'),
      outstanding_only: z.boolean().optional().describe('When true, return only players with a non-zero balance in any active game'),
      limit: optionalPageLimit, page_token: optionalPageToken,
    }).describe('Parameters for listing roster players'),
    run: async ({ db, bankerId }, input) => runPlayersList(db, bankerId, {
      q: input.q, minimal: input.minimal, outstandingOnly: input.outstanding_only, limit: input.limit ?? DEFAULT_PAGE_LIMIT,
      cursor: input.page_token ? decodePageToken('players.list', input.page_token, playerCursor) : undefined, includeTotal: true,
    }),
  }),
  'players.deleted': defineReadOp({
    name: 'players.deleted', assistant: 'read', snapshot: true,
    summary: 'List soft-deleted roster players with keyset paging',
    cli: { path: ['players', 'deleted'], positional: [], examples: ['poker players deleted', 'poker players deleted --limit 20'] },
    input: z.strictObject({ limit: optionalPageLimit, page_token: optionalPageToken }).describe('Parameters for listing soft-deleted players'),
    run: async ({ db, bankerId }, input) => {
      const cursor = input.page_token ? decodePageToken('players.deleted', input.page_token, v.deletedCursor) : undefined;
      const { players, total, has_more, next_page_token } = await runPlayersDeleted(db, bankerId, { limit: input.limit ?? DEFAULT_PAGE_LIMIT, cursor, includeTotal: true });
      return { players, total, has_more, next_page_token };
    },
  }),
  'players.get': defineReadOp({
    name: 'players.get', assistant: 'read', snapshot: true,
    summary: 'Get one player’s profile, cumulative results, outstanding balances, and session history',
    cli: { path: ['players', 'get'], positional: ['id'], examples: ['poker players get <player-id>'] },
    input: z.strictObject({ id: v.id.describe('Active player UUID') }).describe('Parameters for fetching one player history'),
    run: ({ db, bankerId }, input) => playerHistory(db, bankerId, input.id),
  }),
  'players.report': defineReadOp({
    name: 'players.report', assistant: 'read', snapshot: true,
    summary: 'Run a player’s Cash Game Report across closed sessions with groupings and filters',
    cli: { path: ['players', 'report'], positional: ['id'], examples: ['poker players report <player-id>', 'poker players report <player-id> --group location --from 2026-01-01 --to 2026-12-31'] },
    input: z.strictObject({
      id: v.id.describe('Active player UUID'),
      group: z.enum(['overall', 'location', 'game', 'weekday', 'month']).optional().describe('Grouping: overall, location, game, weekday, or month'),
      location: z.string().max(100).optional().describe('Exact location filter'),
      game: z.string().max(100).optional().describe('Exact game type filter'),
      weekday: z.enum(['1', '2', '3', '4', '5', '6', '7']).optional().describe('ISO weekday filter: 1 (Mon) through 7 (Sun)'),
      month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/).optional().describe('Month filter in YYYY-MM format'),
      from: v.date.optional().describe('Inclusive start date in YYYY-MM-DD format'),
      to: v.date.optional().describe('Inclusive end date in YYYY-MM-DD format'),
    }).refine(value => !value.from || !value.to || value.from <= value.to, 'From must not follow to')
      .describe('Parameters for a player cash game report'),
    run: async ({ db, bankerId }, { id, ...filters }) => {
      const record = await playerRecord(db, bankerId, id);
      const sessions = await playerSessions(db, bankerId, record);
      return playerReport(sessions.map(item => ({
        ...item.session, result_minor: String(BigInt(item.player.cashed_out_minor) - BigInt(item.player.bought_in_minor)),
        expense_minor: item.player.expense_minor, duration_ms: item.player.duration_ms, has_entries: item.has_entries,
      })), filters);
    },
  }),
  'players.create': defineMutationOp({
    name: 'players.create', assistant: 'propose',
    summary: 'Add a new player to the reusable roster',
    cli: { path: ['players', 'create'], positional: [], examples: ['poker players create --display-name "Maya"'] },
    input: z.strictObject({ display_name: v.name.describe('Player display name (1-100 chars)') }).describe('Parameters for creating a roster player'),
    run: async ({ db, bankerId }, input) => {
      const id = randomUUID();
      await db.query('INSERT INTO players(id,banker_id,display_name,name_key) VALUES ($1,$2,$3,$4)', [id, bankerId, input.display_name, recordName(input.display_name)]);
      return { player: await playerRecord(db, bankerId, id) };
    },
  }),
  'players.rename': defineMutationOp({
    name: 'players.rename', assistant: 'propose',
    summary: 'Rename a roster player across all active games',
    cli: { path: ['players', 'rename'], positional: ['id'], examples: ['poker players rename <player-id> --display-name "Maya K"'] },
    input: z.strictObject({ id: v.id.describe('Active player UUID'), display_name: v.name.describe('New player display name (1-100 chars)') }).describe('Parameters for renaming a player'),
    run: async ({ db, bankerId }, input) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`player:${bankerId}/${input.id}`]);
      await playerRecord(db, bankerId, input.id);
      const sessions = await db.query<{ session_id: string }>(`SELECT sp.session_id FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
        WHERE sp.player_id = $1 AND sp.banker_id = $2 AND s.deleted_at IS NULL ORDER BY sp.session_id FOR UPDATE OF s`, [input.id, bankerId]);
      await db.query('UPDATE players SET display_name = $3, name_key = $4 WHERE id = $1 AND banker_id = $2', [input.id, bankerId, input.display_name, recordName(input.display_name)]);
      const ids = sessions.rows.map(session => session.session_id);
      const revisions = ids.length ? await db.query<{ id: string; revision: string }>(
        'UPDATE game_sessions SET revision = revision + 1, updated_at = clock_timestamp() WHERE banker_id = $1 AND id = ANY($2::uuid[]) RETURNING id, revision::text', [bankerId, ids]) : undefined;
      if (revisions?.rows.length) {
        const count = revisions.rows.length;
        await db.query(
          `INSERT INTO session_events(id,banker_id,session_id,kind,detail,revision)
           SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::jsonb[], $6::bigint[])`,
          [Array.from({ length: count }, () => randomUUID()), Array.from({ length: count }, () => bankerId), revisions.rows.map(row => row.id),
            Array.from({ length: count }, () => 'renamed'), Array.from({ length: count }, () => JSON.stringify({ player_id: input.id, display_name: input.display_name })), revisions.rows.map(row => row.revision)]);
      }
      return { player: await playerRecord(db, bankerId, input.id) };
    },
  }),
  'players.delete': defineMutationOp({
    name: 'players.delete', assistant: 'propose',
    summary: 'Soft-delete a roster player (blocked while seated in any active game)',
    cli: { path: ['players', 'delete'], positional: ['id'], examples: ['poker players delete <player-id>'] },
    input: z.strictObject({ id: v.id.describe('Active player UUID') }).describe('Parameters for soft-deleting a roster player'),
    run: async ({ db, bankerId }, input) => {
      await lockPlayers(db, bankerId, [input.id]);
      const player = await playerRecord(db, bankerId, input.id, true);
      if (player.deleted_at != null) conflict('already_deleted', 'This player is already deleted');
      const seated = await db.query(`SELECT 1 FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
        WHERE sp.player_id = $1 AND sp.banker_id = $2 AND sp.removed_at IS NULL AND s.deleted_at IS NULL LIMIT 1`, [input.id, bankerId]);
      if (seated.rowCount) conflict('player_seated', 'Remove this player from their game before deleting them');
      await db.query('UPDATE players SET deleted_at = clock_timestamp() WHERE id = $1 AND banker_id = $2', [input.id, bankerId]);
      return { player: await playerRecord(db, bankerId, input.id, true) };
    },
  }),
  'players.restore': defineMutationOp({
    name: 'players.restore', assistant: 'propose',
    summary: 'Restore a soft-deleted roster player',
    cli: { path: ['players', 'restore'], positional: ['id'], examples: ['poker players restore <player-id>'] },
    input: z.strictObject({ id: v.id.describe('Deleted player UUID') }).describe('Parameters for restoring a soft-deleted player'),
    run: async ({ db, bankerId }, input) => {
      await lockPlayers(db, bankerId, [input.id]);
      const player = await playerRecord(db, bankerId, input.id, true);
      if (player.deleted_at == null) conflict('player_active', 'This player is already active');
      await db.query('UPDATE players SET deleted_at = NULL WHERE id = $1 AND banker_id = $2', [input.id, bankerId]);
      return { player: await playerRecord(db, bankerId, input.id) };
    },
  }),
};
