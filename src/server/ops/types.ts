import type { z } from 'zod';
import type { Database, Transaction } from '../db.js';
import type { Queryable } from '../store.js';

export type OpKind = 'read' | 'mutation';
export type OpGroup = 'sessions' | 'seats' | 'entries' | 'players' | 'suggestions' | 'proposals';
export type OpSource = 'http' | 'cli' | 'assistant' | 'proposal';
export type AssistantPolicy = 'read' | 'propose' | 'deny' | 'create_proposal';
export type OpCliMeta = { path: readonly string[]; positional: readonly string[]; examples: readonly string[] };
export type ReadExecContext = { db: Queryable; bankerId: string; source: OpSource; now?: string };
export type MutationExecContext = { db: Transaction; bankerId: string; source: OpSource; now?: string };
export type ManagedMutationExecContext = { pool: Database; bankerId: string; source: OpSource; now?: string };
export type PageMeta = { total: number; has_more: boolean; next_page_token: string | null };

export type ReadOpSpec<TName extends string, TSchema extends z.ZodTypeAny, TOutput> = {
  name: TName; group: OpGroup; kind: 'read'; assistant: 'read' | 'deny';
  summary: string; cli: OpCliMeta; input: TSchema; snapshot?: boolean;
  run: (ctx: ReadExecContext, input: z.output<TSchema>) => Promise<TOutput>;
};
export type MutationOpSpec<TName extends string, TSchema extends z.ZodTypeAny, TOutput> = {
  name: TName; group: OpGroup; kind: 'mutation'; assistant: 'propose' | 'deny' | 'create_proposal';
  summary: string; cli: OpCliMeta; input: TSchema; managesTransaction?: false;
  run: (ctx: MutationExecContext, input: z.output<TSchema>) => Promise<TOutput>;
};
export type ManagedMutationOpSpec<TName extends string, TSchema extends z.ZodTypeAny, TOutput> = {
  name: TName; group: OpGroup; kind: 'mutation'; assistant: 'propose' | 'deny' | 'create_proposal';
  summary: string; cli: OpCliMeta; input: TSchema; managesTransaction: true;
  run: (ctx: ManagedMutationExecContext, input: z.output<TSchema>) => Promise<TOutput>;
};
export type AnyOpSpec =
  | ReadOpSpec<string, z.ZodTypeAny, any>
  | MutationOpSpec<string, z.ZodTypeAny, any>
  | ManagedMutationOpSpec<string, z.ZodTypeAny, any>;
export type RunOpContext = {
  pool: Database; db?: Transaction; bankerId: string; source: OpSource;
  now?: string; idempotency?: { opId: string; request: unknown };
  onServerNow?: (serverNow: string) => void;
};

const groupOf = (name: string) => name.split('.')[0] as OpGroup;

export function defineReadOp<TName extends `${OpGroup}.${string}`, TSchema extends z.ZodTypeAny, TOutput>(
  spec: Omit<ReadOpSpec<TName, TSchema, TOutput>, 'kind' | 'group'>,
): ReadOpSpec<TName, TSchema, TOutput> {
  return { ...spec, group: groupOf(spec.name), kind: 'read' };
}

export function defineMutationOp<TName extends `${OpGroup}.${string}`, TSchema extends z.ZodTypeAny, TOutput>(
  spec: Omit<MutationOpSpec<TName, TSchema, TOutput>, 'kind' | 'group' | 'managesTransaction'>,
): MutationOpSpec<TName, TSchema, TOutput> {
  return { ...spec, group: groupOf(spec.name), kind: 'mutation' };
}

export function defineManagedMutationOp<TName extends `${OpGroup}.${string}`, TSchema extends z.ZodTypeAny, TOutput>(
  spec: Omit<ManagedMutationOpSpec<TName, TSchema, TOutput>, 'kind' | 'group' | 'managesTransaction'>,
): ManagedMutationOpSpec<TName, TSchema, TOutput> {
  return { ...spec, group: groupOf(spec.name), kind: 'mutation', managesTransaction: true };
}
