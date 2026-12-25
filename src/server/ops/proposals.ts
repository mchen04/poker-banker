import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Transaction } from '../db.js';
import { ApiError, conflict, notFound } from '../errors.js';
import { isoTime, isoTimeMicro, serverTime } from '../store.js';
import * as v from '../validation.js';
import { DEFAULT_PAGE_LIMIT, decodePageToken, optionalPageLimit, optionalPageToken, slicePage } from './paging.js';
import {
  canonicalJson, compareProposalSnapshots, computeProposalFingerprint, fingerprintsEqual,
  lockProposalTargets, proposalStepSchema, runProposalSteps, validateStepStructure,
  type ProposalPreview, type ProposalStep, type ProposalStepFailure, type ProposalWarning, type StepExecResult,
} from './proposal-engine.js';
import {
  lockAndVerifyUndoTargets, purgeExpiredUndoRecords, runCompensatingSteps,
  type ProposalUndoSnapshot, type UndoActionResult, type UndoExecutionOutput,
} from './proposal-undo.js';
import { defineManagedMutationOp, defineMutationOp, defineReadOp, type OpSource } from './types.js';

export type ProposalStatus = 'waiting' | 'approved' | 'cancelled' | 'replaced' | 'undone';
export type ProposalCreatedSource = 'http' | 'cli' | 'assistant';

type ProposalBase = {
  id: string; title: string; answer: string | null; status: ProposalStatus;
  proposal_now: string; expires_at: string; fingerprint: string; created_by_source: ProposalCreatedSource;
  replaced_by_id: string | null; created_at: string; updated_at: string;
  approved_at: string | null; approved_op_id: string | null; cancelled_at: string | null;
  undo_until: string | null; undone_at: string | null;
};
type ProposalRow = ProposalBase & {
  banker_id: string; steps: ProposalStep[]; preview: ProposalPreview; warnings: ProposalWarning[];
  approval_result: ProposalApprovalResult | null; undo_result: ProposalUndoResult | null; server_now: string;
};
export type ProposalRecord = ProposalBase & {
  is_expired: boolean; can_undo: boolean; steps: ProposalStep[]; preview: ProposalPreview;
  warnings: ProposalWarning[]; approval_result: ProposalApprovalResult | null; undo_result: ProposalUndoResult | null;
};
export type ProposalSummary = ProposalBase & {
  is_expired: boolean; can_undo: boolean; step_count: number; warning_count: number; destructive_count: number;
};
export type ProposalApprovalResult = {
  proposal: Omit<ProposalRecord, 'approval_result' | 'undo_result'>;
  step_results: StepExecResult[];
  touched_sessions: { id: string; before_revision: string | null; after_revision: string }[];
  touched_players: { id: string }[];
};
export type ProposalUndoResult = {
  dry_run: boolean;
  already_undone: boolean;
  proposal: Omit<ProposalRecord, 'approval_result' | 'undo_result'>;
  actions: UndoActionResult[];
  touched_sessions: UndoExecutionOutput['touched_sessions'];
  touched_players: UndoExecutionOutput['touched_players'];
};

const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
const UNDO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const proposalStatusSchema = z.enum(['waiting', 'approved', 'cancelled', 'replaced', 'undone']);
const proposalSelectColumns = (alias = '') => {
  const c = (name: string) => `${alias}${name}`;
  return `${c('id')}, ${c('banker_id')}, ${c('title')}, ${c('answer')}, ${c('status')}, ${isoTime(c('proposal_now'))} AS proposal_now,
    ${c('steps')}, ${c('preview')}, ${c('warnings')}, ${c('fingerprint')}, ${c('created_by_source')}, ${c('replaced_by_id')},
    ${isoTime(c('expires_at'))} AS expires_at, ${isoTimeMicro(c('created_at'))} AS created_at, ${isoTime(c('updated_at'))} AS updated_at,
    ${isoTime(c('approved_at'))} AS approved_at, ${c('approved_op_id')}, ${c('approval_result')},
    ${isoTime(c('cancelled_at'))} AS cancelled_at, ${isoTime(c('undo_until'))} AS undo_until,
    ${isoTime(c('undone_at'))} AS undone_at, ${c('undo_result')}, ${isoTime('clock_timestamp()')} AS server_now`;
};

function formatProposal(row: ProposalRow, nowOverride?: string): ProposalRecord {
  const { banker_id: _, server_now, ...rest } = row;
  const nowMs = Date.parse(nowOverride ?? server_now);
  return {
    ...rest,
    is_expired: row.status === 'waiting' && nowMs >= Date.parse(row.expires_at),
    can_undo: row.status === 'approved' && row.undo_until !== null && nowMs < Date.parse(row.undo_until),
  };
}

const lockBankerProposals = (db: Transaction, bankerId: string) =>
  db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`proposals:${bankerId}`]);

const toCreatedSource = (source: OpSource): ProposalCreatedSource =>
  source === 'assistant' ? 'assistant' : source === 'cli' ? 'cli' : 'http';

async function rehearseAndInsertProposal(
  db: Transaction, bankerId: string, createdBySource: ProposalCreatedSource, proposalNow: string,
  title: string, answer: string | null, steps: ProposalStep[], options: { refreshAdjust?: boolean } = {},
): Promise<{ ok: true; proposal: ProposalRecord } | { ok: false; failure: ProposalStepFailure }> {
  await db.query('SAVEPOINT proposal_rehearsal');
  let rehearsal;
  try { rehearsal = await runProposalSteps(db, bankerId, steps, proposalNow, options); }
  finally {
    await db.query('ROLLBACK TO SAVEPOINT proposal_rehearsal');
    await db.query('RELEASE SAVEPOINT proposal_rehearsal');
  }
  if (!rehearsal.ok) return rehearsal;
  const expiresAt = new Date(Date.parse(proposalNow) + PROPOSAL_TTL_MS).toISOString();
  const fingerprint = computeProposalFingerprint({
    banker_id: bankerId, proposal_now: proposalNow, title,
    steps: rehearsal.effective_steps, preview: rehearsal.preview, warnings: rehearsal.warnings,
  });
  // Clear the single waiting slot before inserting the replacement, then link replaced_by_id.
  const prior = await db.query<{ id: string }>(
    "UPDATE proposals SET status = 'replaced', updated_at = clock_timestamp() WHERE banker_id = $1 AND status = 'waiting' RETURNING id", [bankerId],
  );
  const id = randomUUID();
  const inserted = await db.query<ProposalRow>(
    `INSERT INTO proposals(id, banker_id, title, answer, status, proposal_now, steps, preview, warnings, fingerprint, created_by_source, expires_at)
     VALUES ($1,$2,$3,$4,'waiting',$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11) RETURNING ${proposalSelectColumns()}`,
    [id, bankerId, title, answer, proposalNow, JSON.stringify(rehearsal.effective_steps), JSON.stringify(rehearsal.preview), JSON.stringify(rehearsal.warnings), fingerprint, createdBySource, expiresAt],
  );
  if (prior.rows[0]) await db.query('UPDATE proposals SET replaced_by_id = $2 WHERE id = $1 AND banker_id = $3', [prior.rows[0].id, id, bankerId]);
  await purgeExpiredUndoRecords(db, bankerId, proposalNow);
  return { ok: true, proposal: formatProposal(inserted.rows[0]!, proposalNow) };
}

export const proposalOps = {
  'proposals.create': defineMutationOp({
    name: 'proposals.create', assistant: 'create_proposal',
    summary: 'Rehearse 1 to 100 mutating steps in a rolled-back transaction and save a waiting proposal',
    cli: { path: ['proposals', 'create'], positional: [], examples: ['poker proposals create --title "Start Friday Night" --steps-file job.json'] },
    input: z.strictObject({
      title: z.string().trim().min(1).max(200).describe('Short human-readable title for the proposed multi-step job (1-200 chars)'),
      answer: z.string().trim().min(1).max(8000).optional().describe('Optional assistant answer shown above the review (not part of the changes)'),
      steps: z.array(proposalStepSchema).min(1).max(100).describe('Ordered array of 1 to 100 mutating steps to rehearse and approve atomically'),
    }).describe('Parameters for rehearsing and creating a waiting proposal'),
    run: async ({ db, bankerId, source, now }, input) => {
      if (source === 'proposal') throw new ApiError(403, 'nested_proposal_forbidden', 'Cannot create a proposal inside another proposal');
      validateStepStructure(input.steps);
      await lockBankerProposals(db, bankerId);
      await lockProposalTargets(db, bankerId, input.steps);
      const proposalNow = now ?? await serverTime(db);
      const created = await rehearseAndInsertProposal(db, bankerId, toCreatedSource(source), proposalNow, input.title, input.answer ?? null, input.steps);
      if (!created.ok) {
        const f = created.failure;
        throw new ApiError(f.status, f.code, `Step ${f.step_number}${f.name ? ` (${f.name})` : ''} [${f.op}] failed: ${f.message}`, { failed_step: f });
      }
      return { proposal: created.proposal };
    },
  }),
  'proposals.list': defineReadOp({
    name: 'proposals.list', assistant: 'read', snapshot: true,
    summary: 'List proposals for the signed-in banker with keyset paging',
    cli: { path: ['proposals', 'list'], positional: [], examples: ['poker proposals list', 'poker proposals list --status waiting --limit 20'] },
    input: z.strictObject({
      status: proposalStatusSchema.optional().describe('Optional status filter: waiting, approved, cancelled, replaced, or undone'),
      limit: optionalPageLimit, page_token: optionalPageToken,
    }).describe('Parameters for listing proposals'),
    run: async ({ db, bankerId, now }, input) => {
      const cursor = input.page_token ? decodePageToken('proposals.list', input.page_token, v.deletedCursor) : undefined;
      const limit = input.limit ?? DEFAULT_PAGE_LIMIT, status = input.status ?? null;
      const total = (await db.query<{ total: number }>('SELECT count(*)::int AS total FROM proposals WHERE banker_id = $1 AND ($2::text IS NULL OR status = $2)', [bankerId, status])).rows[0]!.total;
      const rows = await db.query<ProposalBase & { step_count: number; warning_count: number; destructive_count: number; server_now: string }>(
        `SELECT id, title, answer, status, ${isoTime('proposal_now')} AS proposal_now, ${isoTime('expires_at')} AS expires_at,
           fingerprint, created_by_source, replaced_by_id, jsonb_array_length(steps)::int AS step_count,
           jsonb_array_length(warnings)::int AS warning_count, coalesce((preview->>'destructive_count')::int, 0) AS destructive_count,
           ${isoTimeMicro('created_at')} AS created_at, ${isoTime('updated_at')} AS updated_at,
           ${isoTime('approved_at')} AS approved_at, approved_op_id, ${isoTime('cancelled_at')} AS cancelled_at,
           ${isoTime('undo_until')} AS undo_until, ${isoTime('undone_at')} AS undone_at, ${isoTime('clock_timestamp()')} AS server_now
         FROM proposals WHERE banker_id = $1 AND ($2::text IS NULL OR status = $2)
         AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid)) ORDER BY created_at DESC, id DESC LIMIT $5`,
        [bankerId, status, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
      );
      const page = slicePage(rows.rows, limit, total, 'proposals.list', row => [row.created_at, row.id]);
      const proposals: ProposalSummary[] = page.items.map(({ server_now, ...item }) => {
        const nowMs = Date.parse(now ?? server_now);
        return {
          ...item,
          is_expired: item.status === 'waiting' && nowMs >= Date.parse(item.expires_at),
          can_undo: item.status === 'approved' && item.undo_until !== null && nowMs < Date.parse(item.undo_until),
        };
      });
      return { proposals, total: page.total, has_more: page.has_more, next_page_token: page.next_page_token };
    },
  }),
  'proposals.show': defineReadOp({
    name: 'proposals.show', assistant: 'read', snapshot: true,
    summary: 'Inspect one proposal with its steps, server-computed preview, warnings, and fingerprint',
    cli: { path: ['proposals', 'show'], positional: ['id'], examples: ['poker proposals show <proposal-id>'] },
    input: z.strictObject({ id: v.id.describe('Proposal UUID') }).describe('Parameters for inspecting one proposal'),
    run: async ({ db, bankerId, now }, input) => {
      const row = (await db.query<ProposalRow>(`SELECT ${proposalSelectColumns('p.')} FROM proposals p WHERE p.id = $1 AND p.banker_id = $2`, [input.id, bankerId])).rows[0] ?? notFound();
      return { proposal: formatProposal(row, now) };
    },
  }),
  'proposals.cancel': defineMutationOp({
    name: 'proposals.cancel', assistant: 'deny',
    summary: 'Cancel a waiting proposal without saving any changes',
    cli: { path: ['proposals', 'cancel'], positional: ['id'], examples: ['poker proposals cancel <proposal-id>'] },
    input: z.strictObject({ id: v.id.describe('Waiting proposal UUID to cancel') }).describe('Parameters for cancelling a waiting proposal'),
    run: async ({ db, bankerId, source, now }, input) => {
      if (source === 'assistant' || source === 'proposal') throw new ApiError(403, 'assistant_write_forbidden', 'The assistant cannot cancel proposals');
      await lockBankerProposals(db, bankerId);
      const row = (await db.query<ProposalRow>(`SELECT ${proposalSelectColumns('p.')} FROM proposals p WHERE p.id = $1 AND p.banker_id = $2 FOR UPDATE`, [input.id, bankerId])).rows[0] ?? notFound();
      if (row.status !== 'waiting') conflict('proposal_not_waiting', `Proposal is already ${row.status}`);
      const updated = await db.query<ProposalRow>(
        `UPDATE proposals SET status = 'cancelled', cancelled_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1 AND banker_id = $2 RETURNING ${proposalSelectColumns()}`, [input.id, bankerId],
      );
      await purgeExpiredUndoRecords(db, bankerId, now ?? updated.rows[0]!.server_now);
      return { proposal: formatProposal(updated.rows[0]!, now) };
    },
  }),
  'proposals.approve': defineManagedMutationOp({
    name: 'proposals.approve', assistant: 'deny',
    summary: 'Approve and atomically commit a waiting proposal matching its exact SHA-256 fingerprint',
    cli: { path: ['proposals', 'approve'], positional: ['id'], examples: ['poker proposals approve <proposal-id> --fingerprint <64-hex> --op-id <uuid-v4>'] },
    input: z.strictObject({
      id: v.id.describe('Waiting proposal UUID to approve'),
      fingerprint: v.fingerprint.describe('64-character lowercase hex SHA-256 fingerprint of the reviewed proposal'),
      op_id: v.opId.describe('Client-generated UUID v4 idempotency key for this approval'),
    }).describe('Parameters for approving and atomically committing a waiting proposal'),
    run: async ({ pool, bankerId, source, now }, input): Promise<ProposalApprovalResult> => {
      if (source === 'assistant' || source === 'proposal') throw new ApiError(403, 'assistant_write_forbidden', 'The assistant cannot approve proposals');
      const opRequestHash = createHash('sha256').update(canonicalJson({ op: 'proposals.approve', id: input.id, fingerprint: input.fingerprint })).digest();
      const client = await pool.connect();
      let settled = false;
      try {
        await client.query('BEGIN');
        // Global lock order: idempotency key -> banker proposals -> sorted players -> sorted sessions.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${bankerId}/${input.op_id}`]);
        await lockBankerProposals(client, bankerId);

        const priorIdem = await client.query<{ request_hash: Buffer; response: ProposalApprovalResult }>('SELECT request_hash, response FROM idempotency_keys WHERE banker_id = $1 AND key = $2', [bankerId, input.op_id]);
        if (priorIdem.rows[0]) {
          if (!priorIdem.rows[0].request_hash.equals(opRequestHash)) conflict('idempotency_mismatch', 'This operation ID was already used for another request');
          await client.query('COMMIT'); settled = true;
          return priorIdem.rows[0].response;
        }
        const row = (await client.query<ProposalRow>(`SELECT ${proposalSelectColumns('p.')} FROM proposals p WHERE p.id = $1 AND p.banker_id = $2 FOR UPDATE`, [input.id, bankerId])).rows[0] ?? notFound();
        if (row.status === 'approved' || row.status === 'undone') {
          if (row.approved_op_id === input.op_id) {
            if (!fingerprintsEqual(input.fingerprint, row.fingerprint)) conflict('idempotency_mismatch', 'This operation ID was already used for another request');
            await client.query('COMMIT'); settled = true;
            return row.approval_result!;
          }
          conflict('proposal_already_approved', 'This proposal was already approved');
        }
        if (row.status === 'cancelled') conflict('proposal_cancelled', 'This proposal was cancelled');
        if (row.status === 'replaced') conflict('proposal_replaced', 'This proposal was replaced by a newer proposal', { replaced_by_id: row.replaced_by_id });
        if (row.status !== 'waiting') conflict('proposal_not_waiting', `Proposal is ${row.status}`);
        if (!fingerprintsEqual(input.fingerprint, row.fingerprint)) conflict('fingerprint_mismatch', 'Proposal fingerprint does not match. Reload the proposal before approving');
        if (Date.parse(now ?? row.server_now) >= Date.parse(row.expires_at)) conflict('proposal_expired', 'This proposal expired after 24 hours. Create a new proposal');

        await lockProposalTargets(client, bankerId, row.steps);
        await client.query('SAVEPOINT proposal_apply');
        const applied = await runProposalSteps(client, bankerId, row.steps, row.proposal_now);
        const diff = applied.ok ? compareProposalSnapshots(row.preview, row.warnings, applied.preview, applied.warnings) : null;

        if (applied.ok && diff!.matched) {
          await client.query('RELEASE SAVEPOINT proposal_apply');
          const approvedAt = now ?? await serverTime(client);
          const undoUntil = new Date(Date.parse(approvedAt) + UNDO_TTL_MS).toISOString();
          const updated = await client.query<ProposalRow>(
            `UPDATE proposals SET status = 'approved', approved_at = $3::timestamptz, approved_op_id = $4, undo_until = $5::timestamptz,
               approval_result = '{}'::jsonb, updated_at = clock_timestamp()
             WHERE id = $1 AND banker_id = $2 RETURNING ${proposalSelectColumns()}`,
            [row.id, bankerId, approvedAt, input.op_id, undoUntil],
          );
          const { approval_result: _ar, undo_result: _ur, ...approvedProposal } = formatProposal(updated.rows[0]!, approvedAt);
          const result: ProposalApprovalResult = { proposal: approvedProposal, step_results: applied.step_results, touched_sessions: applied.touched_sessions, touched_players: applied.touched_players };
          await client.query('UPDATE proposals SET approval_result = $3::jsonb WHERE id = $1 AND banker_id = $2', [row.id, bankerId, JSON.stringify(result)]);
          await client.query(
            'INSERT INTO proposal_undo_records(proposal_id, banker_id, expires_at, snapshot) VALUES ($1,$2,$3::timestamptz,$4::jsonb)',
            [row.id, bankerId, undoUntil, JSON.stringify(applied.undo_snapshot)],
          );
          await purgeExpiredUndoRecords(client, bankerId, approvedAt);
          await client.query('INSERT INTO idempotency_keys(banker_id, key, request_hash, response, status) VALUES ($1,$2,$3,$4::jsonb,200)', [bankerId, input.op_id, opRequestHash, JSON.stringify(result)]);
          await client.query('COMMIT'); settled = true;
          return result;
        }

        await client.query('ROLLBACK TO SAVEPOINT proposal_apply');
        await client.query('RELEASE SAVEPOINT proposal_apply');
        const failedStep = applied.ok ? null : applied.failure;
        const staleReasons = applied.ok ? diff!.reasons : [`Step ${failedStep!.step_number}${failedStep!.name ? ` (${failedStep!.name})` : ''} [${failedStep!.op}] failed: ${failedStep!.message}`];
        const refreshed = await rehearseAndInsertProposal(client, bankerId, row.created_by_source, now ?? await serverTime(client), row.title, row.answer, row.steps, { refreshAdjust: true });
        if (refreshed.ok) {
          await client.query('COMMIT'); settled = true;
          conflict('proposal_stale', failedStep ? `Step ${failedStep.step_number}${failedStep.name ? ` (${failedStep.name})` : ''} [${failedStep.op}] became stale (${failedStep.message}). Nothing was saved; review the refreshed proposal.` : `${staleReasons[0]}. Nothing was saved; review the refreshed proposal.`, {
            ...(failedStep ? { failed_step: failedStep } : {}), stale_reasons: staleReasons, refreshed_proposal: refreshed.proposal,
          });
        }
        await client.query('ROLLBACK'); settled = true;
        conflict('proposal_step_failed', failedStep ? `Step ${failedStep.step_number}${failedStep.name ? ` (${failedStep.name})` : ''} [${failedStep.op}] failed: ${failedStep.message}. Nothing was saved.` : `${staleReasons[0]}. Nothing was saved and the proposal could not be refreshed.`, {
          ...(failedStep ? { failed_step: failedStep } : {}), stale_reasons: staleReasons, refresh_error: refreshed.failure, refreshed_proposal: null,
        });
      } catch (error) {
        if (!settled) { try { await client.query('ROLLBACK'); } catch {} }
        throw error;
      } finally { client.release(); }
    },
  }),
  'proposals.undo': defineManagedMutationOp({
    name: 'proposals.undo', assistant: 'deny',
    summary: 'Undo an entire approved proposal within 7 days using append-only compensating writes',
    cli: { path: ['proposals', 'undo'], positional: ['id'], examples: ['poker proposals undo <proposal-id>', 'poker proposals undo <proposal-id> --dry-run'] },
    input: z.strictObject({
      id: v.id.describe('Approved proposal UUID to undo'),
      dry_run: z.boolean().optional().describe('When true, check conflicts and preview compensating actions without writing'),
      op_id: v.opId.optional().describe('Optional client-generated UUID v4 idempotency key for this undo'),
    }).describe('Parameters for undoing an approved proposal on the append-only ledger'),
    run: async ({ pool, bankerId, source, now }, input): Promise<ProposalUndoResult> => {
      if (source === 'assistant' || source === 'proposal') throw new ApiError(403, 'assistant_write_forbidden', 'The assistant cannot undo proposals');
      const dryRun = input.dry_run === true;
      const opRequestHash = !dryRun && input.op_id ? createHash('sha256').update(canonicalJson({ op: 'proposals.undo', id: input.id })).digest() : null;
      const client = await pool.connect();
      let settled = false;
      try {
        await client.query('BEGIN');
        // Global lock order: idempotency key -> banker proposals -> proposal row -> sorted players -> sorted sessions.
        if (!dryRun && input.op_id) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${bankerId}/${input.op_id}`]);
        await lockBankerProposals(client, bankerId);

        if (!dryRun && input.op_id) {
          const priorIdem = await client.query<{ request_hash: Buffer; response: ProposalUndoResult }>('SELECT request_hash, response FROM idempotency_keys WHERE banker_id = $1 AND key = $2', [bankerId, input.op_id]);
          if (priorIdem.rows[0]) {
            if (!priorIdem.rows[0].request_hash.equals(opRequestHash!)) conflict('idempotency_mismatch', 'This operation ID was already used for another request');
            await client.query('COMMIT'); settled = true;
            return priorIdem.rows[0].response;
          }
        }

        const row = (await client.query<ProposalRow>(`SELECT ${proposalSelectColumns('p.')} FROM proposals p WHERE p.id = $1 AND p.banker_id = $2 FOR UPDATE`, [input.id, bankerId])).rows[0] ?? notFound();
        if (row.status === 'undone') {
          const stored = row.undo_result!;
          if (dryRun) {
            await client.query('ROLLBACK'); settled = true;
            return { ...stored, dry_run: true, already_undone: true };
          }
          if (input.op_id) {
            await client.query('INSERT INTO idempotency_keys(banker_id, key, request_hash, response, status) VALUES ($1,$2,$3,$4::jsonb,200)', [bankerId, input.op_id, opRequestHash!, JSON.stringify(stored)]);
          }
          await client.query('COMMIT'); settled = true;
          return stored;
        }
        if (row.status !== 'approved') conflict('proposal_not_approved', `Only an approved proposal can be undone (proposal is ${row.status})`);
        const effectiveNow = now ?? row.server_now;
        if (row.undo_until === null) conflict('proposal_undo_unavailable', 'This proposal does not have an undo record');
        if (Date.parse(effectiveNow) >= Date.parse(row.undo_until)) conflict('proposal_undo_expired', 'This proposal can no longer be undone after 7 days');

        const undoRec = (await client.query<{ snapshot: ProposalUndoSnapshot; expires_at: string }>(
          `SELECT snapshot, ${isoTime('expires_at')} AS expires_at FROM proposal_undo_records WHERE proposal_id = $1 AND banker_id = $2 FOR UPDATE`,
          [row.id, bankerId],
        )).rows[0];
        if (!undoRec || Date.parse(effectiveNow) >= Date.parse(undoRec.expires_at)) {
          conflict('proposal_undo_expired', 'This proposal can no longer be undone after 7 days');
        }

        await lockAndVerifyUndoTargets(client, bankerId, undoRec.snapshot);

        if (dryRun) {
          await client.query('SAVEPOINT proposal_undo_dry_run');
          let executed: UndoExecutionOutput;
          try { executed = await runCompensatingSteps(client, bankerId, row.id, undoRec.snapshot); }
          finally {
            await client.query('ROLLBACK TO SAVEPOINT proposal_undo_dry_run');
            await client.query('RELEASE SAVEPOINT proposal_undo_dry_run');
          }
          await client.query('ROLLBACK'); settled = true;
          const { approval_result: _ar, undo_result: _ur, ...proposalView } = formatProposal(row, effectiveNow);
          return { dry_run: true, already_undone: false, proposal: proposalView, ...executed };
        }

        const executed = await runCompensatingSteps(client, bankerId, row.id, undoRec.snapshot);
        const updated = await client.query<ProposalRow>(
          `UPDATE proposals SET status = 'undone', undone_at = $3::timestamptz, undone_op_id = $4, undo_result = '{}'::jsonb, updated_at = clock_timestamp()
           WHERE id = $1 AND banker_id = $2 RETURNING ${proposalSelectColumns()}`,
          [row.id, bankerId, effectiveNow, input.op_id ?? null],
        );
        const { approval_result: _ar, undo_result: _ur, ...undoneProposal } = formatProposal(updated.rows[0]!, effectiveNow);
        const result: ProposalUndoResult = { dry_run: false, already_undone: false, proposal: undoneProposal, ...executed };
        await client.query('UPDATE proposals SET undo_result = $3::jsonb WHERE id = $1 AND banker_id = $2', [row.id, bankerId, JSON.stringify(result)]);
        await purgeExpiredUndoRecords(client, bankerId, effectiveNow);
        if (input.op_id) {
          await client.query('INSERT INTO idempotency_keys(banker_id, key, request_hash, response, status) VALUES ($1,$2,$3,$4::jsonb,200)', [bankerId, input.op_id, opRequestHash!, JSON.stringify(result)]);
        }
        await client.query('COMMIT'); settled = true;
        return result;
      } catch (error) {
        if (!settled) { try { await client.query('ROLLBACK'); } catch {} }
        throw error;
      } finally { client.release(); }
    },
  }),
};
