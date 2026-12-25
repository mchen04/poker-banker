import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { conflict, notFound } from '../errors.js';
import * as v from '../validation.js';
import { assertOpen, bump, effectivePlayerEntries, insertEntry, loadSession, lockPlayers, playerRecord, recordName, removalEntries, sessionRow } from '../store.js';
import { defineMutationOp } from './types.js';

export const seatOps = {
  'seats.add': defineMutationOp({
    name: 'seats.add', assistant: 'propose',
    summary: 'Seat an existing roster player or create and seat a new player in an open game',
    cli: { path: ['seats', 'add'], positional: ['session_id'], examples: ['poker seats add <session-id> --player-id <player-id>', 'poker seats add <session-id> --new-player-name "Maya"'] },
    input: z.strictObject({
      session_id: v.id.describe('Open game session UUID'),
      player_id: v.id.optional().describe('Existing roster player UUID (exclusive with new_player_name)'),
      new_player_name: v.name.optional().describe('Display name for a new player to create and seat (exclusive with player_id)'),
    }).refine(value => (value.player_id !== undefined) !== (value.new_player_name !== undefined), 'Provide exactly one of player_id or new_player_name')
      .describe('Parameters for seating a player in an open game'),
    run: async ({ db, bankerId }, input) => {
      if (input.player_id !== undefined) await lockPlayers(db, bankerId, [input.player_id]);
      assertOpen(await sessionRow(db, bankerId, input.session_id, true));
      let playerId: string;
      if (input.player_id !== undefined) {
        await playerRecord(db, bankerId, input.player_id);
        playerId = input.player_id;
      } else {
        playerId = randomUUID();
        await db.query('INSERT INTO players(id,banker_id,display_name,name_key) VALUES ($1,$2,$3,$4)', [playerId, bankerId, input.new_player_name!, recordName(input.new_player_name!)]);
      }
      const inserted = await db.query('INSERT INTO session_players(session_id,player_id,banker_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING player_id', [input.session_id, playerId, bankerId]);
      if (!inserted.rowCount) {
        const existing = await db.query<{ removed_at: string | null }>('SELECT removed_at::text FROM session_players WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, playerId, bankerId]);
        if (existing.rows[0]?.removed_at) conflict('player_removed', 'Restore this player to seat them again');
        conflict('already_seated', 'This player is already seated');
      }
      await bump(db, bankerId, input.session_id);
      return loadSession(db, bankerId, input.session_id);
    },
  }),
  'seats.remove': defineMutationOp({
    name: 'seats.remove', assistant: 'propose',
    summary: 'Remove a seated player from an open game and void their effective entries',
    cli: { path: ['seats', 'remove'], positional: ['session_id', 'player_id'], examples: ['poker seats remove <session-id> <player-id>'] },
    input: z.strictObject({ session_id: v.id.describe('Open game session UUID'), player_id: v.id.describe('Seated player UUID') }).describe('Parameters for removing a player from a game'),
    run: async ({ db, bankerId }, input) => {
      assertOpen(await sessionRow(db, bankerId, input.session_id, true));
      const seated = await db.query<{ removed_at: string | null }>('SELECT removed_at::text FROM session_players WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, input.player_id, bankerId]);
      if (!seated.rowCount) notFound();
      if (seated.rows[0]!.removed_at !== null) conflict('not_seated', 'This player is not seated');
      const removal = randomUUID();
      await db.query('INSERT INTO session_player_removals(id,session_id,player_id,banker_id) VALUES ($1,$2,$3,$4)', [removal, input.session_id, input.player_id, bankerId]);
      await db.query('UPDATE session_players SET removed_at = clock_timestamp() WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, input.player_id, bankerId]);
      const entries = await effectivePlayerEntries(db, bankerId, input.session_id, input.player_id);
      const revision = await bump(db, bankerId, input.session_id);
      for (const entry of entries) await insertEntry(db, bankerId, input.session_id, revision, { ...entry, voids_entry_id: entry.id, restores_entry_id: null, removal_id: removal });
      return loadSession(db, bankerId, input.session_id);
    },
  }),
  'seats.restore': defineMutationOp({
    name: 'seats.restore', assistant: 'propose',
    summary: 'Restore a removed player and the entries voided by their removal',
    cli: { path: ['seats', 'restore'], positional: ['session_id', 'player_id'], examples: ['poker seats restore <session-id> <player-id>'] },
    input: z.strictObject({ session_id: v.id.describe('Open game session UUID'), player_id: v.id.describe('Removed player UUID') }).describe('Parameters for restoring a removed player'),
    run: async ({ db, bankerId }, input) => {
      await lockPlayers(db, bankerId, [input.player_id]);
      assertOpen(await sessionRow(db, bankerId, input.session_id, true));
      const seated = await db.query<{ removed_at: string | null }>('SELECT removed_at::text FROM session_players WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, input.player_id, bankerId]);
      if (!seated.rowCount) notFound();
      if (seated.rows[0]!.removed_at === null) conflict('already_seated', 'This player is already seated');
      const removal = await db.query<{ id: string }>('SELECT id FROM session_player_removals WHERE session_id = $1 AND player_id = $2 AND banker_id = $3 AND restored_at IS NULL', [input.session_id, input.player_id, bankerId]);
      if (!removal.rowCount) conflict('not_removed', 'This player was not removed from this game');
      const entries = await removalEntries(db, bankerId, input.session_id, removal.rows[0]!.id);
      await db.query('UPDATE session_players SET removed_at = NULL WHERE session_id = $1 AND player_id = $2 AND banker_id = $3', [input.session_id, input.player_id, bankerId]);
      await db.query('UPDATE session_player_removals SET restored_at = clock_timestamp() WHERE id = $1 AND banker_id = $2', [removal.rows[0]!.id, bankerId]);
      await db.query('UPDATE players SET deleted_at = NULL WHERE id = $1 AND banker_id = $2 AND deleted_at IS NOT NULL', [input.player_id, bankerId]);
      const revision = await bump(db, bankerId, input.session_id);
      for (const entry of entries) await insertEntry(db, bankerId, input.session_id, revision, { ...entry, voids_entry_id: null, restores_entry_id: entry.id, removal_id: null });
      return loadSession(db, bankerId, input.session_id);
    },
  }),
};
