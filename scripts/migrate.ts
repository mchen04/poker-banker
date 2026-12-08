import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPool, type Database } from '../src/server/db';
import { withShutdownDeadline } from './owned-process';

export async function migrate(pool: Database, directory = fileURLToPath(new URL('../migrations/', import.meta.url))): Promise<void> {
  const client = await pool.connect();
  let discard = false;
  const failures: unknown[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(734820091)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const files = (await readdir(directory)).filter(file => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort();
    for (const file of files) {
      const existing = await client.query('SELECT version FROM schema_migrations WHERE version = $1', [file]);
      if (existing.rowCount) continue;
      const sql = await readFile(`${directory}/${file}`, 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(version) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (error) {
        try { await withShutdownDeadline('Migration rollback', () => client.query('ROLLBACK')); }
        catch (cleanup) { discard = true; throw new AggregateError([error, cleanup], 'Migration and rollback failed'); }
        throw error;
      }
    }
  } catch (error) { failures.push(error); }
  finally {
    try { if (!discard) await withShutdownDeadline('Migration advisory unlock', () => client.query('SELECT pg_advisory_unlock(734820091)')); }
    catch (error) { discard = true; failures.push(error); }
    finally { client.release(discard); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Migration cleanup failed');
}

export class ProductionMigrationError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'ProductionMigrationError'; }
}

export type GuardedMigrationOptions = { directory?: string; maxRows?: number; log?: (line: string) => void };
export type GuardedMigrationReport = {
  applied: string[]; pending: string[]; ledger_rows: number; ledger_size: string;
  index: string; indisvalid: boolean; indisready: boolean;
};

export async function runGuardedProductionMigration(pool: Database, options: GuardedMigrationOptions = {}): Promise<GuardedMigrationReport> {
  const directory = options.directory ?? fileURLToPath(new URL('../migrations/', import.meta.url));
  const maxRows = options.maxRows ?? 500000;
  const log = options.log ?? ((line: string) => console.log(line));
  try {
    const files = (await readdir(directory)).filter(file => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort();
    const table = await pool.query<{ present: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
    const applied = new Set(table.rows[0]?.present
      ? (await pool.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map(row => row.version)
      : []);
    const pending = files.filter(file => !applied.has(file));
    if (pending.length && (pending.length !== 1 || pending[0] !== '0003_perf_indexes.sql')) {
      throw new ProductionMigrationError('unexpected_pending_migrations', `Unexpected pending migrations: ${pending.join(', ')}`);
    }
    const stats = await pool.query<{ rows: string; size: string }>("SELECT count(*)::text AS rows, pg_size_pretty(pg_relation_size('public.ledger_entries')) AS size FROM ledger_entries");
    const rowCount = Number(stats.rows[0]?.rows ?? 0);
    const size = stats.rows[0]?.size ?? '0 bytes';
    if (pending.length) {
      if (!Number.isFinite(rowCount) || rowCount >= maxRows) {
        throw new ProductionMigrationError('ledger_too_large', `ledger_entries exceeds the ${maxRows} row lock guard`);
      }
      await migrate(pool, directory);
    }
    const receipt = await pool.query<{ version: string }>('SELECT version FROM schema_migrations WHERE version = $1', ['0003_perf_indexes.sql']);
    const index = await pool.query<{ indisvalid: boolean; indisready: boolean; indexdef: string }>(
      `SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS indexdef
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'ledger_entries_banker_player' AND t.relname = 'ledger_entries' LIMIT 1`);
    const verified = index.rows[0];
    if (!receipt.rowCount || !verified || verified.indisvalid !== true || verified.indisready !== true || !verified.indexdef.includes('(banker_id, player_id, session_id)')) {
      throw new ProductionMigrationError('index_not_verified', 'The ledger_entries_banker_player index is not valid and ready');
    }
    const report: GuardedMigrationReport = {
      applied: pending, pending: [], ledger_rows: rowCount, ledger_size: size,
      index: verified.indexdef, indisvalid: verified.indisvalid, indisready: verified.indisready,
    };
    log(`[prod-migration] ${JSON.stringify(report)}`);
    return report;
  } catch (error) {
    if (error instanceof ProductionMigrationError) throw error;
    throw new ProductionMigrationError('migration_failed', 'Production migration could not be completed');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is required');
  const pool = createPool(connectionString);
  try { await migrate(pool); } finally { await withShutdownDeadline('Migration pool shutdown', () => pool.end()); }
}
