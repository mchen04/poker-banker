import { randomUUID, createHash } from 'node:crypto';
import type { Database, Transaction } from './db.js';
import { transaction } from './db.js';
import { conflict, notFound } from './errors.js';
import { effectiveEntries } from '../domain/timing.js';
import { deriveSession, type LedgerEntry, type PaymentMethod, type RemovedPlayer, type SessionEvent, type SessionSettings } from '../domain/session.js';

type SessionRow = SessionSettings & { banker_id: string; revision: string; server_now: string };
export type Queryable = Pick<Transaction, 'query'>;
export type PlayerRecord = { id: string; display_name: string; created_at: string; deleted_at: string | null };
export type PlayerRosterSummary = PlayerRecord & {
  cumulative: { currency: string; result_minor: string }[];
  outstanding: { currency: string; owed_to_banker_minor: string; owed_by_banker_minor: string }[];
};

export const recordName = (name: string) => name.normalize('NFKC').toLowerCase();
export const isoTime = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
export const isoTimeMicro = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const sessionColumns = `s.id, s.banker_id, s.name, to_char(s.played_on, 'YYYY-MM-DD') AS played_on, s.currency, s.status,
  s.location, s.game, s.big_blind_minor::text, ${isoTime('s.started_at')} AS started_at, ${isoTime('s.ended_at')} AS ended_at,
  s.closed_balanced, s.closed_at::text, s.share_token, s.deleted_at::text, s.revision::text, s.created_at::text, s.updated_at::text`;

export async function serverTime(db: Queryable): Promise<string> {
  const result = await db.query<{ server_now: string }>(`SELECT ${isoTime('clock_timestamp()')} AS server_now`);
  return result.rows[0]!.server_now;
}

export async function sessionRow(db: Queryable, banker: string, session: string, lock = false, includeDeleted = false): Promise<SessionRow> {
  const result = await db.query<SessionRow>(
    `SELECT ${sessionColumns}, ${isoTime('clock_timestamp()')} AS server_now FROM game_sessions s WHERE s.id = $1 AND s.banker_id = $2${includeDeleted ? '' : ' AND s.deleted_at IS NULL'}${lock ? ' FOR UPDATE' : ''}`, [session, banker]);
  return result.rows[0] ?? notFound();
}

export async function sessionByShareToken(db: Queryable, token: string): Promise<SessionRow> {
  const result = await db.query<SessionRow>(
    `SELECT ${sessionColumns}, ${isoTime('clock_timestamp()')} AS server_now FROM game_sessions s WHERE s.share_token = $1 AND s.deleted_at IS NULL`, [token]);
  return result.rows[0] ?? notFound();
}

export async function lockPlayers(db: Queryable, banker: string, players: string[]) {
  for (const player of [...new Set(players)].sort()) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`player:${banker}/${player}`]);
  }
}

export async function loadSession(db: Queryable, banker: string, session: string, includeDeleted = false, prefetched?: SessionRow) {
  const row = prefetched ?? await sessionRow(db, banker, session, false, includeDeleted);
  const result = await db.query<{ players: { id: string; display_name: string; removed_at: string | null }[]; entries: LedgerEntry[]; events: SessionEvent[] }>(
    `SELECT
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', p.id, 'display_name', p.display_name, 'removed_at', ${isoTime('sp.removed_at')})
        ORDER BY (sp.removed_at IS NOT NULL), CASE WHEN sp.removed_at IS NULL THEN sp.added_at ELSE sp.removed_at END, p.id)
        FROM session_players sp JOIN players p ON p.id = sp.player_id AND p.banker_id = sp.banker_id
        WHERE sp.session_id = $1 AND sp.banker_id = $2), '[]'::jsonb) AS players,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'player_id', e.player_id, 'kind', e.kind, 'amount_minor', e.amount_minor::text,
        'note', e.note, 'method', e.method, 'occurred_at', ${isoTime('e.occurred_at')}, 'voids_entry_id', e.voids_entry_id,
        'restores_entry_id', e.restores_entry_id, 'removal_id', e.removal_id, 'created_at', e.created_at::text, 'revision', e.revision::text)
        ORDER BY e.revision, e.created_at, e.id)
        FROM ledger_entries e WHERE e.session_id = $1 AND e.banker_id = $2), '[]'::jsonb) AS entries,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', ev.id, 'kind', ev.kind, 'detail', ev.detail, 'created_at', ev.created_at::text, 'revision', ev.revision::text)
        ORDER BY ev.revision DESC, ev.id)
        FROM session_events ev WHERE ev.session_id = $1 AND ev.banker_id = $2), '[]'::jsonb) AS events`,
    [session, banker]);
  const allPlayers = { rows: result.rows[0]!.players };
  const entries = { rows: result.rows[0]!.entries };
  const events = { rows: result.rows[0]!.events };
  const players: { id: string; display_name: string }[] = [];
  const removed: RemovedPlayer[] = [];
  for (let i = 0; i < allPlayers.rows.length; i++) {
    const item = allPlayers.rows[i]!;
    if (item.removed_at === null) players.push({ id: item.id, display_name: item.display_name });
    else removed.push({ id: item.id, display_name: item.display_name, removed_at: item.removed_at });
  }
  const { banker_id: _, revision, server_now, ...settings } = row;
  return deriveSession(settings, revision, players, entries.rows, events.rows, server_now ?? await serverTime(db), removed);
}

export async function readSnapshot<T>(pool: Database, action: (db: Transaction) => Promise<T>): Promise<T> {
  return transaction(pool, async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return action(db);
  });
}

export async function event(db: Transaction, banker: string, session: string, revision: string, kind: string, detail: Record<string, unknown> = {}) {
  await db.query('INSERT INTO session_events(id,banker_id,session_id,kind,detail,revision) VALUES ($1,$2,$3,$4,$5,$6)', [randomUUID(), banker, session, kind, detail, revision]);
}

export async function bump(db: Transaction, banker: string, session: string): Promise<string> {
  const result = await db.query<{ revision: string }>('UPDATE game_sessions SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1 AND banker_id = $2 RETURNING revision::text', [session, banker]);
  return result.rows[0]!.revision;
}

export function assertOpen(row: SessionRow) {
  if (row.status !== 'open') conflict('session_closed', 'Reopen this session before writing');
}

export async function insertEntry(db: Transaction, banker: string, session: string, revision: string, entry: {
  player_id: string; kind: LedgerEntry['kind']; amount_minor: string; note?: string | null; voids_entry_id?: string | null;
  restores_entry_id?: string | null; removal_id?: string | null; method?: PaymentMethod | null; occurred_at: string | null;
}) {
  await db.query(`INSERT INTO ledger_entries(id,banker_id,session_id,player_id,kind,amount_minor,note,voids_entry_id,revision,method,occurred_at,restores_entry_id,removal_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [randomUUID(), banker, session, entry.player_id, entry.kind, entry.amount_minor, entry.note ?? null, entry.voids_entry_id ?? null, revision, entry.method ?? null, entry.occurred_at, entry.restores_entry_id ?? null, entry.removal_id ?? null]);
}

export async function effectivePlayerEntries(db: Queryable, banker: string, session: string, player: string): Promise<LedgerEntry[]> {
  const result = await db.query<LedgerEntry>(`SELECT e.id, e.player_id, e.kind, e.amount_minor::text, e.note, e.method, ${isoTime('e.occurred_at')} AS occurred_at,
    e.voids_entry_id, e.restores_entry_id, e.removal_id, e.created_at::text, e.revision::text
    FROM ledger_entries e WHERE e.session_id = $1 AND e.banker_id = $2 AND e.player_id = $3 AND e.voids_entry_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.voids_entry_id = e.id AND v.session_id = $1 AND v.banker_id = $2)
    ORDER BY e.revision, e.id`, [session, banker, player]);
  return result.rows;
}

export async function removalEntries(db: Queryable, banker: string, session: string, removal: string): Promise<LedgerEntry[]> {
  const result = await db.query<LedgerEntry>(`SELECT e.id, e.player_id, e.kind, e.amount_minor::text, e.note, e.method, ${isoTime('e.occurred_at')} AS occurred_at,
    e.voids_entry_id, e.restores_entry_id, e.removal_id, e.created_at::text, e.revision::text
    FROM ledger_entries v JOIN ledger_entries e ON e.id = v.voids_entry_id AND e.session_id = v.session_id AND e.banker_id = v.banker_id
    WHERE v.removal_id = $1 AND v.session_id = $2 AND v.banker_id = $3
    AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.restores_entry_id = e.id AND r.session_id = $2 AND r.banker_id = $3)
    ORDER BY e.revision, e.id`, [removal, session, banker]);
  return result.rows;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

export async function command<T>(pool: Database, banker: string, op: string, request: unknown, write: (db: Transaction) => Promise<T>) {
  const hash = createHash('sha256').update(canonical(request)).digest();
  return transaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${banker}/${op}`]);
    const prior = await db.query<{ request_hash: Buffer; response: T; status: number; server_now: string }>(
      `SELECT request_hash, response, status, ${isoTime('clock_timestamp()')} AS server_now FROM idempotency_keys WHERE banker_id = $1 AND key = $2`, [banker, op]);
    if (prior.rows[0]) {
      if (!prior.rows[0].request_hash.equals(hash)) conflict('idempotency_mismatch', 'This operation ID was already used for another request');
      return { body: prior.rows[0].response, status: prior.rows[0].status, serverNow: prior.rows[0].server_now };
    }
    const response = await write(db);
    const saved = await db.query<{ response: T; status: number; server_now: string }>(
      `INSERT INTO idempotency_keys(banker_id,key,request_hash,response,status) VALUES ($1,$2,$3,$4,200) RETURNING response, status, ${isoTime('clock_timestamp()')} AS server_now`,
      [banker, op, hash, JSON.stringify(response)]);
    return { body: saved.rows[0]!.response, status: saved.rows[0]!.status, serverNow: saved.rows[0]!.server_now };
  });
}

export async function playerRecord(db: Queryable, banker: string, player: string, includeDeleted = false) {
  const result = await db.query<{ id: string; display_name: string; created_at: string; deleted_at: string | null }>(
    `SELECT id, display_name, created_at::text, deleted_at::text FROM players WHERE id = $1 AND banker_id = $2${includeDeleted ? '' : ' AND deleted_at IS NULL'}`, [player, banker]);
  return result.rows[0] ?? notFound();
}

async function playerSessionHistories(db: Queryable, banker: string, players: { id: string; display_name: string }[]) {
  const histories = new Map(players.map(player => [player.id, [] as { session: SessionSettings; revision: string; player: ReturnType<typeof deriveSession>['players'][number]; has_entries: boolean }[]]));
  if (!players.length) return histories;
  const records = new Map(players.map(player => [player.id, player]));
  const rows = await db.query<SessionRow & { owner_player_id: string; entries: LedgerEntry[] }>(`SELECT ${sessionColumns}, ${isoTime('clock_timestamp()')} AS server_now, sp.player_id AS owner_player_id,
    coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'player_id', e.player_id, 'kind', e.kind, 'amount_minor', e.amount_minor::text,
      'note', e.note, 'method', e.method, 'occurred_at', ${isoTime('e.occurred_at')},
      'voids_entry_id', e.voids_entry_id, 'restores_entry_id', e.restores_entry_id, 'removal_id', e.removal_id,
      'created_at', e.created_at::text, 'revision', e.revision::text
    )) FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS entries
    FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
    LEFT JOIN ledger_entries e ON e.session_id = sp.session_id AND e.player_id = sp.player_id AND e.banker_id = sp.banker_id
    WHERE sp.banker_id = $1 AND sp.player_id = ANY($2::uuid[]) AND sp.removed_at IS NULL AND s.deleted_at IS NULL GROUP BY s.id,sp.player_id ORDER BY s.played_on DESC,s.id DESC`, [banker, players.map(player => player.id)]);
  for (const row of rows.rows) {
    const { banker_id: _, owner_player_id, entries, revision, server_now, ...session } = row;
    const player = records.get(owner_player_id)!;
    const state = deriveSession(session, revision, [player], entries, [], server_now);
    histories.get(player.id)!.push({ session, revision, player: state.players[0]!, has_entries: effectiveEntries(entries).length > 0 });
  }
  return histories;
}

export async function playerSessions(db: Queryable, banker: string, player: { id: string; display_name: string }) {
  return (await playerSessionHistories(db, banker, [player])).get(player.id)!;
}

function summarizeHistory(history: Awaited<ReturnType<typeof playerSessions>>) {
  const cumulative = new Map<string, bigint>();
  const outstanding = new Map<string, { owed_to_banker: bigint; owed_by_banker: bigint }>();
  for (const item of history) {
    const result = item.player;
    if (item.session.status === 'closed' && result.state === 'cashed_out') cumulative.set(item.session.currency, (cumulative.get(item.session.currency) ?? 0n) + BigInt(result.result_minor));
    const amounts = outstanding.get(item.session.currency) ?? { owed_to_banker: 0n, owed_by_banker: 0n };
    const balance = BigInt(result.balance_minor);
    if (balance > 0n) amounts.owed_to_banker += balance;
    if (balance < 0n) amounts.owed_by_banker -= balance;
    outstanding.set(item.session.currency, amounts);
  }
  return {
    cumulative: [...cumulative].sort(([a], [b]) => a.localeCompare(b)).map(([currency, result]) => ({ currency, result_minor: String(result) })),
    outstanding: [...outstanding].sort(([a], [b]) => a.localeCompare(b)).map(([currency, values]) => ({ currency, owed_to_banker_minor: String(values.owed_to_banker), owed_by_banker_minor: String(values.owed_by_banker) })),
  };
}

export async function playerHistory(db: Queryable, banker: string, player: string) {
  const record = await playerRecord(db, banker, player);
  const history = await playerSessions(db, banker, record);
  return { player: record, ...summarizeHistory(history), sessions: history };
}

export async function playerRosterSummaries(db: Queryable, banker: string, players: PlayerRecord[]): Promise<PlayerRosterSummary[]> {
  if (!players.length) return [];
  const summaries = await db.query<{
    player_id: string; currency: string; result_minor: string | null;
    owed_to_banker_minor: string; owed_by_banker_minor: string;
  }>(`WITH RECURSIVE flagged AS MATERIALIZED (
    SELECT e.id, e.session_id, e.player_id, e.kind, e.voids_entry_id, e.restores_entry_id, e.revision, e.created_at
    FROM ledger_entries e
    WHERE e.banker_id = $1 AND e.player_id = ANY($2::uuid[]) AND e.kind <> 'expense'
      AND (e.voids_entry_id IS NOT NULL OR e.restores_entry_id IS NOT NULL)
  ), voided_ids AS MATERIALIZED (
    SELECT voids_entry_id AS id FROM flagged WHERE voids_entry_id IS NOT NULL
  ), special_pairs AS MATERIALIZED (
    SELECT DISTINCT session_id, player_id
    FROM flagged
    WHERE kind IN ('buy_in', 'cash_out')
  ), special_chip AS MATERIALIZED (
    SELECT e.id, e.session_id, e.player_id, e.kind, e.voids_entry_id, e.restores_entry_id, e.revision, e.created_at
    FROM special_pairs sp
    JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = $1 AND s.deleted_at IS NULL AND s.status = 'closed'
    JOIN ledger_entries e ON e.banker_id = $1 AND e.session_id = sp.session_id AND e.player_id = sp.player_id
    WHERE e.kind IN ('buy_in', 'cash_out')
  ), parents AS MATERIALIZED (
    SELECT id, restores_entry_id AS parent_id FROM special_chip WHERE restores_entry_id IS NOT NULL
    UNION ALL
    SELECT id, parent_id FROM (
      SELECT DISTINCT ON (e.id) e.id, c.voids_entry_id AS parent_id
      FROM special_chip e
      JOIN special_chip c ON c.session_id = e.session_id
        AND c.player_id = e.player_id AND c.kind = e.kind
        AND c.revision = e.revision AND c.voids_entry_id IS NOT NULL
      WHERE e.voids_entry_id IS NULL AND e.restores_entry_id IS NULL
      ORDER BY e.id, c.created_at DESC, c.id DESC
    ) cp
  ), ancestry AS (
    SELECT e.id, e.id AS current_id, e.session_id, e.player_id, e.kind, e.revision AS original_revision
    FROM parents p
    JOIN special_chip e ON e.id = p.id
    WHERE e.voids_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM voided_ids v WHERE v.id = e.id)
    UNION ALL
    SELECT a.id, parent.id, a.session_id, a.player_id, a.kind, parent.revision
    FROM ancestry a
    JOIN parents p ON p.id = a.current_id
    JOIN special_chip parent ON parent.id = p.parent_id AND parent.session_id = a.session_id
      AND parent.player_id = a.player_id AND parent.kind = a.kind
      AND parent.revision < a.original_revision
  ), ancestry_min AS MATERIALIZED (
    SELECT id, min(original_revision) AS original_revision FROM ancestry GROUP BY id
  ), per_seat AS MATERIALIZED (
    SELECT e.session_id, e.player_id,
      coalesce(sum(CASE WHEN e.kind = 'cash_out' THEN e.amount_minor ELSE -e.amount_minor END)
        FILTER (WHERE e.kind IN ('buy_in', 'cash_out')), 0) AS result_minor,
      sum(CASE WHEN e.kind IN ('buy_in', 'payment_out') THEN e.amount_minor
        WHEN e.kind IN ('cash_out', 'payment_in') THEN -e.amount_minor ELSE 0 END) AS balance_minor,
      bool_or(e.occurred_at IS NULL) FILTER (WHERE s.status = 'closed' AND e.kind IN ('buy_in', 'cash_out')) AS unknown_time,
      max(date_trunc('milliseconds', e.occurred_at)) FILTER (WHERE s.status = 'closed' AND e.kind = 'cash_out') AS co_time,
      max(date_trunc('milliseconds', e.occurred_at)) FILTER (WHERE s.status = 'closed' AND e.kind = 'buy_in') AS bi_time,
      max(coalesce(m.original_revision, e.revision)) FILTER (WHERE s.status = 'closed' AND e.kind = 'cash_out') AS co_rev,
      max(coalesce(m.original_revision, e.revision)) FILTER (WHERE s.status = 'closed' AND e.kind = 'buy_in') AS bi_rev
    FROM ledger_entries e
    JOIN session_players sp ON sp.session_id = e.session_id AND sp.player_id = e.player_id AND sp.banker_id = e.banker_id
    JOIN game_sessions s ON s.id = e.session_id AND s.banker_id = e.banker_id
    LEFT JOIN ancestry_min m ON m.id = e.id
    WHERE e.banker_id = $1 AND e.player_id = ANY($2::uuid[]) AND sp.removed_at IS NULL AND s.deleted_at IS NULL
      AND e.kind <> 'expense' AND e.voids_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM voided_ids v WHERE v.id = e.id)
    GROUP BY e.session_id, e.player_id
  ), tied_seats AS (
    SELECT session_id, player_id, unknown_time
    FROM per_seat
    WHERE (NOT coalesce(unknown_time, false) AND co_time IS NOT NULL AND bi_time IS NOT NULL AND co_time = bi_time)
       OR (coalesce(unknown_time, false) AND co_rev IS NOT NULL AND bi_rev IS NOT NULL AND co_rev = bi_rev)
  ), tied_winner AS (
    SELECT DISTINCT ON (e.session_id, e.player_id) e.session_id, e.player_id, e.kind
    FROM tied_seats t
    JOIN ledger_entries e ON e.banker_id = $1 AND e.player_id = t.player_id AND e.session_id = t.session_id
    LEFT JOIN ancestry_min m ON m.id = e.id
    WHERE e.kind IN ('buy_in', 'cash_out') AND e.voids_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM voided_ids v WHERE v.id = e.id)
    ORDER BY e.session_id, e.player_id,
      CASE WHEN NOT t.unknown_time THEN date_trunc('milliseconds', e.occurred_at) END DESC NULLS LAST,
      coalesce(m.original_revision, e.revision) DESC, e.id DESC
  )
  SELECT sp.player_id, s.currency,
    sum(a.result_minor) FILTER (WHERE s.status = 'closed' AND CASE
      WHEN tw.kind IS NOT NULL THEN tw.kind = 'cash_out'
      WHEN a.unknown_time THEN a.co_rev IS NOT NULL AND (a.bi_rev IS NULL OR a.co_rev > a.bi_rev)
      ELSE a.co_time IS NOT NULL AND (a.bi_time IS NULL OR a.co_time > a.bi_time)
    END)::text AS result_minor,
    sum(greatest(coalesce(a.balance_minor, 0), 0))::text AS owed_to_banker_minor,
    sum(greatest(-coalesce(a.balance_minor, 0), 0))::text AS owed_by_banker_minor
  FROM session_players sp
  JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
  LEFT JOIN per_seat a ON a.session_id = sp.session_id AND a.player_id = sp.player_id
  LEFT JOIN tied_winner tw ON tw.session_id = sp.session_id AND tw.player_id = sp.player_id
  WHERE sp.banker_id = $1 AND sp.player_id = ANY($2::uuid[]) AND sp.removed_at IS NULL AND s.deleted_at IS NULL
  GROUP BY sp.player_id, s.currency`, [banker, players.map(player => player.id)]);
  const byPlayer = new Map(players.map(player => [player.id, [] as typeof summaries.rows]));
  for (const summary of summaries.rows) byPlayer.get(summary.player_id)!.push(summary);
  return players.map(player => {
    const currencies = byPlayer.get(player.id)!.sort((a, b) => a.currency.localeCompare(b.currency));
    return { ...player,
      cumulative: currencies.filter(row => row.result_minor !== null).map(row => ({ currency: row.currency, result_minor: row.result_minor! })),
      outstanding: currencies.map(row => ({ currency: row.currency, owed_to_banker_minor: row.owed_to_banker_minor, owed_by_banker_minor: row.owed_by_banker_minor })),
    };
  });
}

export async function playerRoster(db: Queryable, banker: string, search: string) {
  const players = await db.query<PlayerRecord>(
    'SELECT id,display_name,created_at::text,deleted_at::text FROM players WHERE banker_id=$1 AND deleted_at IS NULL AND position($2 in name_key)>0 ORDER BY name_key,id', [banker, search]);
  return playerRosterSummaries(db, banker, players.rows);
}
