import { z } from 'zod';
import type { Transaction } from '../db.js';
import { ApiError, conflict, notFound } from '../errors.js';
import * as v from '../validation.js';
import { assertOpen, bump, event, insertEntry, isoTime, loadSession, sessionRow } from '../store.js';
import type { LedgerEntry, PaymentMethod, SessionSettings } from '../../domain/session.js';
import { assertTimingEntries } from './sessions.js';
import { DEFAULT_PAGE_LIMIT, decodePageToken, optionalPageLimit, optionalPageToken, slicePage } from './paging.js';
import { defineMutationOp, defineReadOp } from './types.js';

export type EntryListItem = LedgerEntry & { player_display_name: string; is_live: boolean };

const entryCursor = z.tuple([v.revision, v.id]);
const isLiveSql = `(e.voids_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.voids_entry_id = e.id AND v.session_id = e.session_id AND v.banker_id = e.banker_id))`;

function assertOccurredAt(session: Pick<SessionSettings, 'started_at' | 'ended_at'>, occurredAt: string | null, serverNow: string, chip: boolean) {
  if (occurredAt === null) return;
  const at = Date.parse(occurredAt);
  if (chip && ((session.started_at !== null && at < Date.parse(session.started_at)) || (session.ended_at !== null && at > Date.parse(session.ended_at)))) {
    throw new ApiError(400, 'outside_timer_bounds', 'Entry time must be inside the session timer');
  }
  if (at > Date.parse(serverNow) + 120_000) throw new ApiError(400, 'outside_timer_bounds', 'Entry time cannot be in the future');
}

async function voidOrReplaceEntry(
  db: Transaction, bankerId: string, sessionId: string, entryId: string,
  replacement: { replacement_amount_minor?: string; replacement_method?: PaymentMethod; replacement_occurred_at?: string | null },
  now?: string,
) {
  const row = await sessionRow(db, bankerId, sessionId, true);
  assertOpen(row);
  const state = await loadSession(db, bankerId, sessionId, false, row);
  const original = state.entries.find(entry => entry.id === entryId) ?? notFound();
  if (original.voids_entry_id || state.entries.some(entry => entry.voids_entry_id === original.id)) conflict('already_voided', 'This entry cannot be voided again');
  if (replacement.replacement_amount_minor === '0' && original.kind !== 'cash_out') throw new ApiError(400, 'invalid_request', 'Only a cash-out may be zero');
  if (replacement.replacement_method !== undefined && original.kind !== 'payment_in' && original.kind !== 'payment_out') throw new ApiError(400, 'invalid_request', 'Only a payment has a method');
  const replacing = replacement.replacement_amount_minor !== undefined || replacement.replacement_method !== undefined || replacement.replacement_occurred_at !== undefined;
  const replacementTime = replacement.replacement_occurred_at === undefined ? original.occurred_at : replacement.replacement_occurred_at;
  if (replacing) assertOccurredAt(row, replacementTime, now ?? row.server_now!, original.kind === 'buy_in' || original.kind === 'cash_out');
  const revision = await bump(db, bankerId, sessionId);
  await insertEntry(db, bankerId, sessionId, revision, { ...original, voids_entry_id: original.id, restores_entry_id: null, removal_id: null });
  if (replacing) {
    await insertEntry(db, bankerId, sessionId, revision, {
      player_id: original.player_id, kind: original.kind, amount_minor: replacement.replacement_amount_minor ?? original.amount_minor,
      note: original.note, method: replacement.replacement_method ?? original.method, occurred_at: replacementTime,
    });
  }
  return loadSession(db, bankerId, sessionId);
}

export const entryOps = {
  'entries.list': defineReadOp({
    name: 'entries.list', assistant: 'read', snapshot: true,
    summary: 'List and filter a game’s ledger entries with keyset paging',
    cli: { path: ['entries', 'list'], positional: ['session_id'], examples: ['poker entries list <session-id>', 'poker entries list <session-id> --kind buy_in --live true --limit 50'] },
    input: z.strictObject({
      session_id: v.id.describe('Active game session UUID'),
      player_id: v.id.optional().describe('Filter entries to one player UUID'),
      kind: v.entryKind.optional().describe('Filter by kind: buy_in, cash_out, payment_in, payment_out, or expense'),
      method: v.method.optional().describe('Filter by payment method: cash, venmo, or zelle'),
      live: z.boolean().optional().describe('True for live effective entries only; false for voids and voided entries only'),
      limit: optionalPageLimit, page_token: optionalPageToken,
    }).describe('Parameters for listing and filtering session entries'),
    run: async ({ db, bankerId }, input) => {
      const session = await sessionRow(db, bankerId, input.session_id);
      const cursor = input.page_token ? decodePageToken('entries.list', input.page_token, entryCursor) : undefined;
      const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
      const filterParams = [input.session_id, bankerId, input.player_id ?? null, input.kind ?? null, input.method ?? null, input.live ?? null];
      const where = `WHERE e.session_id = $1 AND e.banker_id = $2 AND ($3::uuid IS NULL OR e.player_id = $3)
        AND ($4::text IS NULL OR e.kind = $4) AND ($5::text IS NULL OR e.method = $5) AND ($6::boolean IS NULL OR ${isLiveSql} = $6)`;
      const total = (await db.query<{ total: number }>(`SELECT count(*)::int AS total FROM ledger_entries e ${where}`, filterParams)).rows[0]!.total;
      const rows = await db.query<EntryListItem>(
        `SELECT e.id, e.player_id, p.display_name AS player_display_name, e.kind, e.amount_minor::text, e.note, e.method,
           ${isoTime('e.occurred_at')} AS occurred_at, e.voids_entry_id, e.restores_entry_id, e.removal_id,
           e.created_at::text, e.revision::text, ${isLiveSql} AS is_live
         FROM ledger_entries e JOIN players p ON p.id = e.player_id AND p.banker_id = e.banker_id ${where}
         AND ($7::bigint IS NULL OR (e.revision, e.id) < ($7::bigint, $8::uuid))
         ORDER BY e.revision DESC, e.id DESC LIMIT $9`,
        [...filterParams, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
      );
      const page = slicePage(rows.rows, limit, total, 'entries.list', row => [row.revision, row.id]);
      return { session_id: session.id, currency: session.currency, entries: page.items, total: page.total, has_more: page.has_more, next_page_token: page.next_page_token };
    },
  }),
  'entries.add': defineMutationOp({
    name: 'entries.add', assistant: 'propose',
    summary: 'Record a buy-in, cash-out, payment, or expense in an open game (records money only)',
    cli: { path: ['entries', 'add'], positional: ['session_id'], examples: ['poker entries add <session-id> --player-id <player-id> --kind buy_in --amount-minor 10000 --method venmo', 'poker entries add <session-id> --player-id <player-id> --kind cash_out --amount-minor 0'] },
    input: z.strictObject({
      session_id: v.id.describe('Open game session UUID'),
      player_id: v.id.describe('Seated player UUID'),
      kind: v.entryKind.describe('Entry kind: buy_in, cash_out, payment_in, payment_out, or expense'),
      amount_minor: v.nonnegativeMinor.describe('Integer minor units string (positive; 0 allowed only for cash_out)'),
      note: z.string().trim().max(500).optional().describe('Optional note (max 500 chars)'),
      paid_now: z.boolean().optional().describe('For buy_in (default true) or cash_out (default false): pair an immediate payment entry'),
      method: v.method.optional().describe('Payment label (cash, venmo, or zelle); required for payments and paid chip entries'),
      occurred_at: v.timestamp.nullable().optional().describe('Optional ISO-8601 timestamp with offset, or null if unknown'),
    }).superRefine(v.refineEntryFields).describe('Parameters for adding a ledger entry'),
    run: async ({ db, bankerId, now }, input) => {
      const row = await sessionRow(db, bankerId, input.session_id, true);
      assertOpen(row);
      const seated = await db.query<{ removed_at: string | null }>('SELECT removed_at::text FROM session_players WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, input.player_id, bankerId]);
      if (!seated.rowCount) notFound();
      if (seated.rows[0]!.removed_at !== null) conflict('player_removed', 'Restore this player before adding entries');
      const occurredAt = input.occurred_at ?? null;
      assertOccurredAt(row, occurredAt, now ?? row.server_now!, input.kind === 'buy_in' || input.kind === 'cash_out');
      const revision = await bump(db, bankerId, input.session_id);
      if (input.kind === 'buy_in' && row.started_at === null && occurredAt !== null) {
        const started = await db.query(
          `UPDATE game_sessions SET started_at = $3 WHERE id = $1 AND banker_id = $2
           AND NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.session_id = $1 AND e.banker_id = $2
             AND e.kind = 'buy_in' AND e.voids_entry_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM ledger_entries v WHERE v.voids_entry_id = e.id AND v.session_id = $1 AND v.banker_id = $2))`,
          [input.session_id, bankerId, occurredAt],
        );
        if (started.rowCount) {
          await assertTimingEntries(db, bankerId, input.session_id, occurredAt, row.ended_at);
          await event(db, bankerId, input.session_id, revision, 'timer_started', { old: { started_at: null, ended_at: row.ended_at }, new: { started_at: occurredAt, ended_at: row.ended_at } });
        }
      }
      const payment = input.kind === 'payment_in' || input.kind === 'payment_out';
      await insertEntry(db, bankerId, input.session_id, revision, { player_id: input.player_id, kind: input.kind, amount_minor: input.amount_minor, note: input.note, method: payment ? input.method! : null, occurred_at: occurredAt });
      if (input.amount_minor !== '0' && ((input.kind === 'buy_in' && input.paid_now !== false) || (input.kind === 'cash_out' && input.paid_now === true))) {
        await insertEntry(db, bankerId, input.session_id, revision, { player_id: input.player_id, kind: input.kind === 'buy_in' ? 'payment_in' : 'payment_out', amount_minor: input.amount_minor, method: input.method!, occurred_at: occurredAt });
      }
      return loadSession(db, bankerId, input.session_id);
    },
  }),
  'entries.edit': defineMutationOp({
    name: 'entries.edit', assistant: 'propose',
    summary: 'Edit a live entry append-only by voiding it and appending a replacement',
    cli: { path: ['entries', 'edit'], positional: ['session_id', 'entry_id'], examples: ['poker entries edit <session-id> <entry-id> --replacement-amount-minor 15000', 'poker entries edit <session-id> <entry-id> --replacement-method cash'] },
    input: z.strictObject({
      session_id: v.id.describe('Open game session UUID'),
      entry_id: v.id.describe('Live ledger entry UUID to replace'),
      replacement_amount_minor: v.nonnegativeMinor.optional().describe('New integer minor units string (0 allowed only for cash_out)'),
      replacement_method: v.method.optional().describe('New payment method (cash, venmo, or zelle); valid for payment entries only'),
      replacement_occurred_at: v.timestamp.nullable().optional().describe('New ISO-8601 timestamp with offset, or null for unknown'),
    }).refine(value => value.replacement_amount_minor !== undefined || value.replacement_method !== undefined || value.replacement_occurred_at !== undefined, 'Provide at least one replacement field to edit an entry')
      .describe('Parameters for editing an entry append-only'),
    run: ({ db, bankerId, now }, input) => voidOrReplaceEntry(db, bankerId, input.session_id, input.entry_id, input, now),
  }),
  'entries.delete': defineMutationOp({
    name: 'entries.delete', assistant: 'propose',
    summary: 'Delete (append-only void) a live entry without a replacement',
    cli: { path: ['entries', 'delete'], positional: ['session_id', 'entry_id'], examples: ['poker entries delete <session-id> <entry-id>'] },
    input: z.strictObject({ session_id: v.id.describe('Open game session UUID'), entry_id: v.id.describe('Live ledger entry UUID to void') }).describe('Parameters for voiding an entry'),
    run: ({ db, bankerId, now }, input) => voidOrReplaceEntry(db, bankerId, input.session_id, input.entry_id, {}, now),
  }),
  'entries.restore': defineMutationOp({
    name: 'entries.restore', assistant: 'propose',
    summary: 'Restore a voided entry by appending a copy linked via restores_entry_id',
    cli: { path: ['entries', 'restore'], positional: ['session_id', 'entry_id'], examples: ['poker entries restore <session-id> <entry-id>'] },
    input: z.strictObject({ session_id: v.id.describe('Open game session UUID'), entry_id: v.id.describe('Voided original ledger entry UUID') }).describe('Parameters for restoring a voided entry'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.session_id, true);
      assertOpen(row);
      const state = await loadSession(db, bankerId, input.session_id, false, row);
      const original = state.entries.find(entry => entry.id === input.entry_id) ?? notFound();
      if (original.voids_entry_id) conflict('not_voided', 'Only a voided entry can be restored');
      const voidRow = state.entries.find(entry => entry.voids_entry_id === original.id);
      if (!voidRow) conflict('not_voided', 'Only a voided entry can be restored');
      if (voidRow.removal_id) conflict('player_removed', 'Restore the player to bring back their entries');
      if (state.entries.some(entry => entry.restores_entry_id === original.id)) conflict('already_restored', 'This entry is already restored');
      if (state.entries.some(entry => entry.revision === voidRow.revision && entry.player_id === original.player_id && entry.kind === original.kind && entry.voids_entry_id === null && entry.id !== voidRow.id)) {
        conflict('replaced_entry', 'This entry was replaced. Correct the replacement instead');
      }
      const seated = await db.query<{ removed_at: string | null }>('SELECT removed_at::text FROM session_players WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, original.player_id, bankerId]);
      if (!seated.rowCount || seated.rows[0]!.removed_at !== null) conflict('player_removed', 'Restore the player to bring back their entries');
      const revision = await bump(db, bankerId, input.session_id);
      await insertEntry(db, bankerId, input.session_id, revision, { ...original, voids_entry_id: null, restores_entry_id: original.id, removal_id: null });
      return loadSession(db, bankerId, input.session_id);
    },
  }),
  'entries.undo': defineMutationOp({
    name: 'entries.undo', assistant: 'deny',
    summary: 'Undo the latest saved entry receipt and any paired automatic payment',
    cli: { path: ['entries', 'undo'], positional: ['session_id', 'entry_id'], examples: ['poker entries undo <session-id> <entry-id> --expected-revision 5'] },
    input: z.strictObject({
      session_id: v.id.describe('Open game session UUID'),
      entry_id: v.id.describe('Latest receipt ledger entry UUID'),
      expected_revision: v.revision.describe('Current session revision integer string'),
    }).describe('Parameters for undoing the latest entry receipt'),
    run: async ({ db, bankerId }, input) => {
      const row = await sessionRow(db, bankerId, input.session_id, true);
      assertOpen(row);
      if (row.revision !== input.expected_revision) conflict('revision_mismatch', 'Session changed. Review it before undoing');
      const state = await loadSession(db, bankerId, input.session_id, false, row);
      const original = state.entries.find(entry => entry.id === input.entry_id) ?? notFound();
      if (original.voids_entry_id || state.entries.some(entry => entry.voids_entry_id === original.id)) conflict('already_voided', 'This entry cannot be undone');
      if (original.revision !== input.expected_revision) conflict('revision_mismatch', 'Only the latest saved entry can be undone');
      const targets = state.entries.filter(entry => entry.revision === original.revision && entry.player_id === original.player_id);
      const paymentKind = original.kind === 'buy_in' ? 'payment_in' : original.kind === 'cash_out' ? 'payment_out' : null;
      const paired = targets.filter(entry => entry.id !== original.id);
      if (targets.some(entry => entry.voids_entry_id !== null) || paired.length > 1 || (paired.length === 1 &&
        (paymentKind === null || original.amount_minor === '0' || paired[0]!.kind !== paymentKind || paired[0]!.amount_minor !== original.amount_minor || paired[0]!.occurred_at !== original.occurred_at || paired[0]!.note !== null))) {
        conflict('undo_unavailable', 'This command cannot be undone');
      }
      if (targets.some(target => state.entries.some(entry => entry.voids_entry_id === target.id))) conflict('already_voided', 'This command cannot be undone');
      const revision = await bump(db, bankerId, input.session_id);
      for (const target of targets) await insertEntry(db, bankerId, input.session_id, revision, { ...target, voids_entry_id: target.id, restores_entry_id: null, removal_id: null });
      return loadSession(db, bankerId, input.session_id);
    },
  }),
};
