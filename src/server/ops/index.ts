import type { z } from 'zod';
import { transaction, type Transaction } from '../db.js';
import { ApiError } from '../errors.js';
import { command, readSnapshot, type Queryable } from '../store.js';
import { entryOps } from './entries.js';
import { playerOps } from './players.js';
import { proposalOps } from './proposals.js';
import { seatOps } from './seats.js';
import { sessionOps } from './sessions.js';
import type { AnyOpSpec, AssistantPolicy, OpGroup, OpKind, RunOpContext } from './types.js';

export const OPS = { ...sessionOps, ...seatOps, ...entryOps, ...playerOps, ...proposalOps } as const;

export type OpMap = typeof OPS;
export type OpName = keyof OpMap;
export type OpInput<K extends OpName> = z.input<OpMap[K]['input']>;
export type OpOutput<K extends OpName> = Awaited<ReturnType<OpMap[K]['run']>>;
export type MutationOpName = { [K in OpName]: OpMap[K]['kind'] extends 'mutation' ? K : never }[OpName];
export type ReadOpName = { [K in OpName]: OpMap[K]['kind'] extends 'read' ? K : never }[OpName];

export const OP_LIST: readonly AnyOpSpec[] = Object.values(OPS);
export const isOpName = (name: string): name is OpName => Object.prototype.hasOwnProperty.call(OPS, name);
export const getOp = (name: string): AnyOpSpec | undefined => isOpName(name) ? OPS[name] : undefined;
export const listOps = (filter?: { group?: OpGroup; kind?: OpKind; assistant?: AssistantPolicy }): AnyOpSpec[] =>
  OP_LIST.filter(op => (!filter?.group || op.group === filter.group) && (!filter?.kind || op.kind === filter.kind) && (!filter?.assistant || op.assistant === filter.assistant));

export function sanitizeForAssistant(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeForAssistant);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'share_token') out.sharing_enabled = item !== null && item !== undefined;
      else out[key] = sanitizeForAssistant(item);
    }
    return out;
  }
  return value;
}

export async function runOp<K extends OpName>(ctx: RunOpContext, name: K, rawInput: unknown): Promise<OpOutput<K>> {
  const op = getOp(name);
  if (!op) throw new ApiError(404, 'unknown_operation', 'Unknown operation');
  if (ctx.source === 'assistant') {
    if (op.kind === 'mutation' && op.assistant !== 'create_proposal') throw new ApiError(403, 'assistant_write_forbidden', 'The assistant cannot run mutating operations directly');
    if (op.assistant === 'deny') throw new ApiError(403, 'assistant_operation_forbidden', 'This operation is not available to the assistant');
    if (ctx.db) throw new ApiError(403, 'assistant_read_only_required', 'Assistant reads must run in a dedicated read-only snapshot transaction');
  }
  const input = op.input.parse(rawInput);
  if (op.kind === 'read') {
    const exec = (db: Queryable) => op.run({ db, bankerId: ctx.bankerId, source: ctx.source, now: ctx.now }, input);
    if (ctx.source === 'assistant') return sanitizeForAssistant(await readSnapshot(ctx.pool, exec)) as OpOutput<K>;
    if (ctx.db) return await exec(ctx.db) as OpOutput<K>;
    return (op.snapshot ? await readSnapshot(ctx.pool, exec) : await exec(ctx.pool)) as OpOutput<K>;
  }
  if (op.managesTransaction) {
    if (ctx.db) throw new ApiError(400, 'invalid_request', 'This operation manages its own transaction');
    return await op.run({ pool: ctx.pool, bankerId: ctx.bankerId, source: ctx.source, now: ctx.now }, input) as OpOutput<K>;
  }
  const exec = (db: Transaction) => op.run({ db, bankerId: ctx.bankerId, source: ctx.source, now: ctx.now }, input);
  let output: unknown;
  if (ctx.db) output = await exec(ctx.db);
  else if (ctx.idempotency) {
    const saved = await command(ctx.pool, ctx.bankerId, ctx.idempotency.opId, ctx.idempotency.request, exec);
    ctx.onServerNow?.(saved.serverNow);
    output = saved.body;
  } else output = await transaction(ctx.pool, exec);
  return (ctx.source === 'assistant' ? sanitizeForAssistant(output) : output) as OpOutput<K>;
}

export * from './types.js';
export * from './paging.js';
export { runSessionGet, runSessionsDeleted, runSessionsList, type DeletedSessionSummary, type SessionSummary } from './sessions.js';
export { runPlayersDeleted, runPlayersList, type DeletedPlayerSummary } from './players.js';
export type { EntryListItem } from './entries.js';
export type { ProposalApprovalResult, ProposalRecord, ProposalStatus, ProposalSummary, ProposalUndoResult } from './proposals.js';
export type { ProposalPreview, ProposalStep, ProposalStepFailure, ProposalWarning, ProposalWarningCode } from './proposal-engine.js';
export type { ProposalUndoSnapshot, UndoActionResult, UndoChangeConflict, UndoStepRecord } from './proposal-undo.js';
