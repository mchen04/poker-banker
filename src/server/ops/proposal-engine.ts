import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { formatMoney } from '../../domain/money.js';
import type { EntryKind, LedgerEntry, PaymentMethod, PlayerState, SessionState } from '../../domain/session.js';
import type { Transaction } from '../db.js';
import { ApiError, ZodError } from '../errors.js';
import { loadSession, lockPlayers, playerRecord, recordName, type PlayerRecord } from '../store.js';
import { entryOps } from './entries.js';
import { playerOps } from './players.js';
import type { ProposalUndoSnapshot, UndoPlayerSnapshot, UndoStepRecord } from './proposal-undo.js';
import { seatOps } from './seats.js';
import { sessionOps } from './sessions.js';

const DOMAIN_OPS = { ...sessionOps, ...seatOps, ...entryOps, ...playerOps } as const;
export const PROPOSABLE_OP_NAMES = [
  'sessions.create', 'sessions.update', 'sessions.start', 'sessions.timing', 'sessions.close',
  'sessions.reopen', 'sessions.share', 'sessions.delete', 'sessions.restore',
  'seats.add', 'seats.remove', 'seats.restore',
  'entries.add', 'entries.edit', 'entries.delete', 'entries.restore',
  'players.create', 'players.rename', 'players.delete', 'players.restore',
] as const;
export type ProposableOpName = (typeof PROPOSABLE_OP_NAMES)[number];

const PROPOSABLE_SET = new Set<string>(PROPOSABLE_OP_NAMES);
const DESTRUCTIVE_OPS = new Set<ProposableOpName>(['sessions.delete', 'seats.remove', 'entries.delete', 'players.delete']);
const STEP_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const UUID_SCHEMA = z.uuid();

type EntityKind = 'session' | 'player' | 'entry';
type StepRefField = 'session_id' | 'player_id' | 'entry_id' | 'payment_entry_id';
type ExportedRefs = { primary: { kind: EntityKind; id: string }; fields: Partial<Record<StepRefField, { kind: EntityKind; id: string }>> };

const STEP_REF_FIELDS: Record<ProposableOpName, Record<string, EntityKind>> = {
  'sessions.create': {}, 'sessions.update': { id: 'session' }, 'sessions.start': { id: 'session' },
  'sessions.timing': { id: 'session' }, 'sessions.close': { id: 'session' }, 'sessions.reopen': { id: 'session' },
  'sessions.share': { id: 'session' }, 'sessions.delete': { id: 'session' }, 'sessions.restore': { id: 'session' },
  'seats.add': { session_id: 'session', player_id: 'player' }, 'seats.remove': { session_id: 'session', player_id: 'player' },
  'seats.restore': { session_id: 'session', player_id: 'player' }, 'entries.add': { session_id: 'session', player_id: 'player' },
  'entries.edit': { session_id: 'session', entry_id: 'entry' }, 'entries.delete': { session_id: 'session', entry_id: 'entry' },
  'entries.restore': { session_id: 'session', entry_id: 'entry' },
  'players.create': {}, 'players.rename': { id: 'player' }, 'players.delete': { id: 'player' }, 'players.restore': { id: 'player' },
};
const STEP_REF_ARRAY_FIELDS: Partial<Record<ProposableOpName, Record<string, EntityKind>>> = {
  'sessions.create': { player_ids: 'player' },
};

const stepRefSchema = z.strictObject({
  step: z.string().regex(STEP_NAME_RE, 'Step reference name must start with a letter and use letters, digits, _ or -'),
  field: z.enum(['session_id', 'player_id', 'entry_id', 'payment_entry_id']).optional(),
});

export const proposalStepSchema = z.strictObject({
  name: z.string().regex(STEP_NAME_RE, 'Step name must start with a letter and use letters, digits, _ or -').optional()
    .describe('Optional unique step name so later steps can reference IDs created here via {"step":"name"}'),
  op: z.enum(PROPOSABLE_OP_NAMES).describe('Proposable mutating operation name'),
  input: z.record(z.string(), z.unknown()).describe('Operation input object; ID fields may use {"step":"name"} references'),
});

export type ProposalStep = z.output<typeof proposalStepSchema>;
export type ProposalWarningCode =
  | 'chip_discrepancy' | 'unsettled_debt_close' | 'unsettled_debt_delete' | 'unsettled_debt_remove'
  | 'duplicate_roster_name' | 'timer_auto_start' | 'share_link_change';
export type ProposalWarning = {
  code: ProposalWarningCode; severity: 'warn' | 'danger'; step_index: number; step_name: string | null;
  message: string; session_id: string | null; player_id: string | null; currency: string | null;
  amount_minor: string | null; details: Record<string, unknown>;
};
export type BalanceDelta = {
  player_ref: string; display_name: string; before_balance_minor: string; after_balance_minor: string;
  before_state: string; after_state: string; before_result_minor: string | null; after_result_minor: string | null;
};
export type StepPreview = {
  index: number; name: string | null; op: ProposableOpName; destructive: boolean; summary: string;
  currency: string | null; session: { ref: string; name: string } | null;
  player: { ref: string; display_name: string } | null; amounts: Record<string, unknown>; balance_delta: BalanceDelta | null;
};
type PreSessionSnapshot = {
  id: string; revision: string; name: string; played_on: string; currency: string; status: 'open' | 'closed';
  location: string | null; game: string | null; big_blind_minor: string | null; started_at: string | null;
  ended_at: string | null; closed_balanced: boolean | null; sharing_enabled: boolean; deleted: boolean; totals: SessionState['totals'];
};
type PrePlayerSnapshot = { id: string; display_name: string; deleted: boolean };
type PreEntrySnapshot = {
  id: string; session_id: string; player_id: string; kind: EntryKind; amount_minor: string;
  method: PaymentMethod | null; occurred_at: string | null; is_live: boolean; is_voided: boolean; is_restored: boolean;
};
type SessionAfterSnapshot = {
  session_ref: string; name: string; played_on: string; currency: string; status: 'open' | 'closed';
  location: string | null; game: string | null; big_blind_minor: string | null; started_at: string | null;
  ended_at: string | null; closed_balanced: boolean | null; sharing_enabled: boolean; deleted: boolean;
  totals: SessionState['totals'];
  players: {
    player_ref: string; display_name: string; state: string; bought_in_minor: string; cashed_out_minor: string;
    payment_in_minor: string; payment_out_minor: string; expense_minor: string; balance_minor: string;
    buy_in_count: number; result_minor: string | null;
  }[];
  removed_players: { player_ref: string; display_name: string }[];
};
type PlayerAfterSnapshot = { player_ref: string; display_name: string; deleted: boolean };
export type ProposalPreview = {
  note: string; destructive_count: number; display_order: number[]; steps: StepPreview[];
  pre_state: { sessions: PreSessionSnapshot[]; players: PrePlayerSnapshot[]; entries: PreEntrySnapshot[] };
  sessions_after: SessionAfterSnapshot[]; players_after: PlayerAfterSnapshot[];
};
export type ProposalStepFailure = {
  index: number; step_number: number; name: string | null; op: ProposableOpName;
  status: ApiError['status']; code: string; message: string;
};
export type StepExecResult = {
  index: number; name: string | null; op: ProposableOpName; session_id: string | null;
  player_id: string | null; entry_id: string | null; payment_entry_id: string | null; revision: string | null;
};
export type RunProposalSuccess = {
  ok: true; effective_steps: ProposalStep[]; preview: ProposalPreview; warnings: ProposalWarning[];
  step_results: StepExecResult[]; touched_sessions: { id: string; before_revision: string | null; after_revision: string }[];
  touched_players: { id: string }[]; undo_snapshot: ProposalUndoSnapshot;
};
export type RunProposalResult = RunProposalSuccess | { ok: false; failure: ProposalStepFailure };

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

export const computeProposalFingerprint = (payload: {
  banker_id: string; proposal_now: string; title: string;
  steps: ProposalStep[]; preview: ProposalPreview; warnings: ProposalWarning[];
}) => createHash('sha256').update(canonicalJson({ version: 1, ...payload })).digest('hex');

export const fingerprintsEqual = (left: string, right: string) =>
  left.length === 64 && right.length === 64 && timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

export function validateStepStructure(steps: ProposalStep[]) {
  const seenNames = new Set<string>();
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (!PROPOSABLE_SET.has(step.op)) throw new ApiError(400, 'invalid_step_op', `Step ${i + 1}: operation "${step.op}" cannot be proposed`);
    if (step.name !== undefined) {
      if (seenNames.has(step.name)) throw new ApiError(400, 'duplicate_step_name', `Step ${i + 1}: duplicate step name "${step.name}"`);
      seenNames.add(step.name);
    }
  }
}

const isStepRefCandidate = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && 'step' in value;

const MONEY_DIRECTION: Record<EntryKind, string> = {
  buy_in: 'chips_to_player', cash_out: 'chips_from_player',
  payment_in: 'player_to_banker', payment_out: 'banker_to_player', expense: 'expense',
};
const balanceDirection = (minor: string) => {
  const v = BigInt(minor);
  return v > 0n ? 'player_owes_banker' : v < 0n ? 'banker_owes_player' : 'settled';
};
const formatAbsMoney = (minor: string, currency: string) => {
  const v = BigInt(minor);
  return formatMoney(v < 0n ? -v : v, currency);
};
const makeBalanceDelta = (beforeP: PlayerState, afterP: PlayerState, playerRef: string): BalanceDelta => ({
  player_ref: playerRef, display_name: afterP.display_name,
  before_balance_minor: beforeP.balance_minor, after_balance_minor: afterP.balance_minor,
  before_state: beforeP.state, after_state: afterP.state,
  before_result_minor: beforeP.state === 'cashed_out' ? beforeP.result_minor : null,
  after_result_minor: afterP.state === 'cashed_out' ? afterP.result_minor : null,
});

// Pre-lock players before sessions in sorted UUID order (resolving refs to earlier literal IDs) to match existing ops and prevent deadlocks.
export async function lockProposalTargets(db: Transaction, bankerId: string, steps: ProposalStep[]) {
  const playerIds = new Set<string>(), sessionIds = new Set<string>();
  const restoreSessions: string[] = [], renamePlayers: string[] = [];
  const knownLiterals = new Map<string, ExportedRefs>();

  for (const step of steps) {
    const resolved: Partial<Record<'id' | 'session_id' | 'player_id', string>> = {};
    for (const [field, kind] of Object.entries(STEP_REF_FIELDS[step.op])) {
      if (!Object.hasOwn(step.input, field)) continue;
      const value = step.input[field];
      let id: string | undefined;
      if (typeof value === 'string' && UUID_SCHEMA.safeParse(value).success) id = value;
      else if (isStepRefCandidate(value)) {
        const parsedRef = stepRefSchema.safeParse(value);
        const exported = parsedRef.success ? knownLiterals.get(parsedRef.data.step) : undefined;
        const target = exported ? (parsedRef.data!.field ? exported.fields[parsedRef.data!.field] : exported.primary) : undefined;
        if (target && target.kind === kind) id = target.id;
      }
      if (!id) continue;
      if (field === 'id' || field === 'session_id' || field === 'player_id') resolved[field] = id;
      if (kind === 'player') playerIds.add(id);
      if (kind === 'session') sessionIds.add(id);
    }
    for (const [field, kind] of Object.entries(STEP_REF_ARRAY_FIELDS[step.op] ?? {})) {
      if (!Object.hasOwn(step.input, field) || !Array.isArray(step.input[field])) continue;
      for (const item of step.input[field] as unknown[]) {
        let id: string | undefined;
        if (typeof item === 'string' && UUID_SCHEMA.safeParse(item).success) id = item;
        else if (isStepRefCandidate(item)) {
          const parsedRef = stepRefSchema.safeParse(item);
          const exported = parsedRef.success ? knownLiterals.get(parsedRef.data.step) : undefined;
          const target = exported ? (parsedRef.data!.field ? exported.fields[parsedRef.data!.field] : exported.primary) : undefined;
          if (target && target.kind === kind) id = target.id;
        }
        if (!id) continue;
        if (kind === 'player') playerIds.add(id);
        if (kind === 'session') sessionIds.add(id);
      }
    }
    if (step.op === 'sessions.restore' && resolved.id) restoreSessions.push(resolved.id);
    if (step.op === 'players.rename' && resolved.id) renamePlayers.push(resolved.id);
    if (step.name) {
      if (step.op.startsWith('sessions.') && resolved.id) {
        knownLiterals.set(step.name, { primary: { kind: 'session', id: resolved.id }, fields: { session_id: { kind: 'session', id: resolved.id } } });
      } else if (step.op.startsWith('players.') && resolved.id) {
        knownLiterals.set(step.name, { primary: { kind: 'player', id: resolved.id }, fields: { player_id: { kind: 'player', id: resolved.id } } });
      } else if ((step.op.startsWith('seats.') || step.op.startsWith('entries.')) && (resolved.session_id || resolved.player_id)) {
        const fields: ExportedRefs['fields'] = {
          ...(resolved.session_id ? { session_id: { kind: 'session', id: resolved.session_id } } : {}),
          ...(resolved.player_id ? { player_id: { kind: 'player', id: resolved.player_id } } : {}),
        };
        const primary = step.op.startsWith('seats.') && resolved.player_id
          ? { kind: 'player' as const, id: resolved.player_id }
          : resolved.session_id ? { kind: 'session' as const, id: resolved.session_id } : undefined;
        if (primary) knownLiterals.set(step.name, { primary, fields });
      }
    }
  }
  if (restoreSessions.length) {
    const seated = await db.query<{ player_id: string }>('SELECT DISTINCT player_id FROM session_players WHERE banker_id = $1 AND session_id = ANY($2::uuid[]) AND removed_at IS NULL', [bankerId, restoreSessions]);
    for (const row of seated.rows) playerIds.add(row.player_id);
  }
  if (playerIds.size) await lockPlayers(db, bankerId, [...playerIds]);
  if (renamePlayers.length) {
    const linked = await db.query<{ session_id: string }>(
      `SELECT DISTINCT sp.session_id FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
       WHERE sp.banker_id = $1 AND sp.player_id = ANY($2::uuid[]) AND s.deleted_at IS NULL`, [bankerId, renamePlayers]);
    for (const row of linked.rows) sessionIds.add(row.session_id);
  }
  if (sessionIds.size) {
    await db.query('SELECT id FROM game_sessions WHERE banker_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [bankerId, [...sessionIds].sort()]);
  }
}

const snapshotPreSession = (s: SessionState): PreSessionSnapshot => ({
  id: s.session.id, revision: s.revision, name: s.session.name, played_on: s.session.played_on, currency: s.session.currency,
  status: s.session.status, location: s.session.location, game: s.session.game, big_blind_minor: s.session.big_blind_minor,
  started_at: s.session.started_at, ended_at: s.session.ended_at, closed_balanced: s.session.closed_balanced,
  sharing_enabled: s.session.share_token !== null, deleted: s.session.deleted_at != null, totals: s.totals,
});

const snapshotPreEntry = (s: SessionState, e: LedgerEntry): PreEntrySnapshot => {
  const isVoided = s.entries.some(other => other.voids_entry_id === e.id);
  return {
    id: e.id, session_id: s.session.id, player_id: e.player_id, kind: e.kind, amount_minor: e.amount_minor,
    method: e.method, occurred_at: e.occurred_at, is_live: e.voids_entry_id === null && !isVoided,
    is_voided: isVoided, is_restored: s.entries.some(other => other.restores_entry_id === e.id),
  };
};

function toStepFailure(index: number, step: ProposalStep, error: unknown): ProposalStepFailure {
  if (error instanceof ApiError) return { index, step_number: index + 1, name: step.name ?? null, op: step.op, status: error.status, code: error.code, message: error.message };
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    const message = issue ? (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message) : 'Request validation failed';
    return { index, step_number: index + 1, name: step.name ?? null, op: step.op, status: 400, code: 'invalid_request', message };
  }
  throw error;
}

function resolveOneRef(index: number, key: string, value: Record<string, unknown>, expectedKind: EntityKind, namedOutputs: Map<string, ExportedRefs>): string {
  const parsedRef = stepRefSchema.safeParse(value);
  if (!parsedRef.success) throw new ApiError(400, 'invalid_step_ref', `Step ${index + 1}: invalid step reference in "${key}"`);
  const exported = namedOutputs.get(parsedRef.data.step);
  if (!exported) throw new ApiError(400, 'invalid_step_ref', `Step ${index + 1}: references unknown or later step "${parsedRef.data.step}"`);
  const target = parsedRef.data.field
    ? (Object.hasOwn(exported.fields, parsedRef.data.field) ? exported.fields[parsedRef.data.field] : undefined)
    : exported.primary;
  if (!target) throw new ApiError(400, 'invalid_step_ref', `Step ${index + 1}: step "${parsedRef.data.step}" does not produce "${parsedRef.data.field}"`);
  if (target.kind !== expectedKind) throw new ApiError(400, 'invalid_step_ref', `Step ${index + 1}: step "${parsedRef.data.step}" produces a ${target.kind} ID, expected ${expectedKind} for "${key}"`);
  return target.id;
}

function resolveStepInput(index: number, step: ProposalStep, namedOutputs: Map<string, ExportedRefs>) {
  const refFields = STEP_REF_FIELDS[step.op];
  const arrayRefFields = STEP_REF_ARRAY_FIELDS[step.op] ?? {};
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(step.input)) {
    if (Array.isArray(value)) {
      const expectedKind = Object.hasOwn(arrayRefFields, key) ? arrayRefFields[key] : undefined;
      resolved[key] = value.map(item => {
        if (!isStepRefCandidate(item)) return item;
        if (!expectedKind) throw new ApiError(400, 'invalid_step_ref', `Step ${index + 1}: field "${key}" does not accept a step reference`);
        return resolveOneRef(index, key, item, expectedKind, namedOutputs);
      });
      continue;
    }
    if (!isStepRefCandidate(value)) { resolved[key] = value; continue; }
    const expectedKind = Object.hasOwn(refFields, key) ? refFields[key] : undefined;
    if (!expectedKind) throw new ApiError(400, 'invalid_step_ref', `Step ${index + 1}: field "${key}" does not accept a step reference`);
    resolved[key] = resolveOneRef(index, key, value, expectedKind, namedOutputs);
  }
  return resolved;
}

export async function runProposalSteps(
  db: Transaction, bankerId: string, rawSteps: ProposalStep[], proposalNow: string,
  options: { refreshAdjust?: boolean } = {},
): Promise<RunProposalResult> {
  validateStepStructure(rawSteps);
  const effectiveSteps: ProposalStep[] = rawSteps.map(s => ({ ...(s.name !== undefined ? { name: s.name } : {}), op: s.op, input: { ...s.input } }));
  const namedOutputs = new Map<string, ExportedRefs>();
  const createdSessions = new Map<string, string>(), createdPlayers = new Map<string, string>(), createdEntries = new Set<string>();
  const preSessions = new Map<string, PreSessionSnapshot>(), prePlayers = new Map<string, PrePlayerSnapshot>(), preEntries = new Map<string, PreEntrySnapshot>();
  const finalSessions = new Map<string, SessionState>(), finalPlayers = new Map<string, PlayerRecord>();
  const undoPlayerBefore = new Map<string, UndoPlayerSnapshot['before']>(), undoPlayerAfter = new Map<string, UndoPlayerSnapshot['after']>();
  const undoSteps: UndoStepRecord[] = [];
  const stepPreviews: StepPreview[] = [], warnings: ProposalWarning[] = [], stepResults: StepExecResult[] = [];
  const normSession = (id: string) => createdSessions.get(id) ?? id;
  const normPlayer = (id: string) => createdPlayers.get(id) ?? id;

  const capturePreSession = (s: SessionState) => { if (!createdSessions.has(s.session.id) && !preSessions.has(s.session.id)) preSessions.set(s.session.id, snapshotPreSession(s)); };
  const captureUndoPlayer = (p: PlayerRecord) => {
    const snap = { display_name: p.display_name, deleted: p.deleted_at != null };
    if (!undoPlayerBefore.has(p.id)) undoPlayerBefore.set(p.id, createdPlayers.has(p.id) ? null : snap);
    undoPlayerAfter.set(p.id, snap);
  };
  const capturePrePlayer = (p: PlayerRecord) => {
    if (!createdPlayers.has(p.id) && !prePlayers.has(p.id)) prePlayers.set(p.id, { id: p.id, display_name: p.display_name, deleted: p.deleted_at != null });
    captureUndoPlayer(p);
  };
  const pushWarning = (w: ProposalWarning) => warnings.push(w);

  const checkDuplicateRosterName = async (displayName: string, excludeId: string, idx: number, stepName: string | null) => {
    const dupes = await db.query<{ id: string }>('SELECT id FROM players WHERE banker_id = $1 AND deleted_at IS NULL AND name_key = $2 AND id <> $3 ORDER BY created_at, id', [bankerId, recordName(displayName), excludeId]);
    if (!dupes.rowCount) return;
    const refs = dupes.rows.map(r => normPlayer(r.id)).sort();
    pushWarning({
      code: 'duplicate_roster_name', severity: 'warn', step_index: idx, step_name: stepName,
      message: `Another active player named "${displayName}" already exists (${refs.length} existing).`,
      session_id: null, player_id: normPlayer(excludeId), currency: null, amount_minor: null,
      details: { display_name: displayName, existing_count: refs.length, existing_player_ids: refs },
    });
  };

  for (let i = 0; i < effectiveSteps.length; i++) {
    const step = effectiveSteps[i]!, stepName = step.name ?? null;
    try {
      const resolvedInput = resolveStepInput(i, step, namedOutputs);
      const op = DOMAIN_OPS[step.op];
      let parsedInput = op.input.parse(resolvedInput) as Record<string, unknown>;

      // During stale refresh rehearsal only, advance sessions.close revision and discrepancy so the banker reviews a fresh unapproved proposal.
      if (options.refreshAdjust && step.op === 'sessions.close') {
        const cur = await loadSession(db, bankerId, parsedInput.id as string);
        if (cur.session.status === 'open') {
          const adjusted: Record<string, unknown> = { ...resolvedInput, expected_revision: cur.revision };
          const stepAdjusted: Record<string, unknown> = { ...step.input, expected_revision: cur.revision };
          const disc = cur.totals.discrepancy_minor;
          if (disc !== null && disc !== '0') { adjusted.accept_discrepancy_minor = disc; stepAdjusted.accept_discrepancy_minor = disc; }
          else if (disc === '0') { delete adjusted.accept_discrepancy_minor; delete stepAdjusted.accept_discrepancy_minor; }
          step.input = stepAdjusted;
          parsedInput = op.input.parse(adjusted) as Record<string, unknown>;
        }
      }

      let beforeSession: SessionState | null = null, beforePlayer: PlayerRecord | null = null;
      let renameSessionIds: string[] = [], restoreSeatedIds: string[] = [];
      let autoRestoredPlayers: { id: string; before_deleted_at: string }[] = [];
      let seatBeforeRemovalId: string | null = null, seatBeforeRemovedAt: string | null = null, seatBeforePlayerDeletedAt: string | null = null;

      if (step.op === 'sessions.create') {
        for (const pid of new Set((parsedInput.player_ids as string[] | undefined) ?? [])) {
          capturePrePlayer(await playerRecord(db, bankerId, pid, false));
        }
      } else if (step.op === 'sessions.delete' || step.op === 'sessions.restore') {
        beforeSession = await loadSession(db, bankerId, parsedInput.id as string, true);
        capturePreSession(beforeSession);
        if (step.op === 'sessions.delete') {
          for (const seated of beforeSession.players) captureUndoPlayer(await playerRecord(db, bankerId, seated.id, true));
        } else {
          restoreSeatedIds = beforeSession.players.map(p => p.id);
          for (const pid of restoreSeatedIds) {
            const pRec = await playerRecord(db, bankerId, pid, true);
            capturePrePlayer(pRec);
            if (pRec.deleted_at !== null) autoRestoredPlayers.push({ id: pid, before_deleted_at: pRec.deleted_at });
          }
        }
      } else if (step.op.startsWith('sessions.')) {
        beforeSession = await loadSession(db, bankerId, parsedInput.id as string, false);
        capturePreSession(beforeSession);
      } else if (step.op.startsWith('seats.') || step.op.startsWith('entries.')) {
        beforeSession = await loadSession(db, bankerId, parsedInput.session_id as string, false);
        capturePreSession(beforeSession);
        if (typeof parsedInput.player_id === 'string') {
          const pRec = await playerRecord(db, bankerId, parsedInput.player_id, step.op === 'seats.restore');
          capturePrePlayer(pRec);
          if (step.op === 'seats.restore') {
            seatBeforePlayerDeletedAt = pRec.deleted_at;
            seatBeforeRemovedAt = beforeSession.removed_players.find(p => p.id === pRec.id)?.removed_at ?? null;
            const remRow = await db.query<{ id: string }>(
              'SELECT id FROM session_player_removals WHERE session_id = $1 AND player_id = $2 AND banker_id = $3 AND restored_at IS NULL LIMIT 1',
              [parsedInput.session_id, pRec.id, bankerId],
            );
            seatBeforeRemovalId = remRow.rows[0]?.id ?? null;
          }
        }
        if (typeof parsedInput.entry_id === 'string') {
          const targetEntry = beforeSession.entries.find(e => e.id === parsedInput.entry_id);
          if (targetEntry) {
            if (!preEntries.has(targetEntry.id) && !createdEntries.has(targetEntry.id)) preEntries.set(targetEntry.id, snapshotPreEntry(beforeSession, targetEntry));
            captureUndoPlayer(await playerRecord(db, bankerId, targetEntry.player_id, true));
          }
        }
      } else if (step.op === 'players.rename') {
        beforePlayer = await playerRecord(db, bankerId, parsedInput.id as string, false);
        capturePrePlayer(beforePlayer);
        renameSessionIds = (await db.query<{ session_id: string }>(
          `SELECT sp.session_id FROM session_players sp JOIN game_sessions s ON s.id = sp.session_id AND s.banker_id = sp.banker_id
           WHERE sp.player_id = $1 AND sp.banker_id = $2 AND s.deleted_at IS NULL ORDER BY sp.session_id`, [beforePlayer.id, bankerId])).rows.map(r => r.session_id);
        for (const sid of renameSessionIds) capturePreSession(await loadSession(db, bankerId, sid, false));
      } else if (step.op === 'players.delete' || step.op === 'players.restore') {
        beforePlayer = await playerRecord(db, bankerId, parsedInput.id as string, true);
        capturePrePlayer(beforePlayer);
      }

      const beforeEntryIds = new Set(beforeSession?.entries.map(e => e.id) ?? []);
      const beforePlayerIds = new Set(beforeSession?.players.map(p => p.id) ?? []);
      const rawOutput = await (op.run as (ctx: { db: Transaction; bankerId: string; source: 'proposal'; now: string }, input: unknown) => Promise<unknown>)(
        { db, bankerId, source: 'proposal', now: proposalNow }, parsedInput,
      );

      let resultSessionId: string | null = null, resultPlayerId: string | null = null, resultEntryId: string | null = null;
      let resultPaymentEntryId: string | null = null, resultRevision: string | null = null;
      let exported: ExportedRefs | null = null, summary = '', currency: string | null = null;
      let sessionMeta: { ref: string; name: string } | null = null, playerMeta: { ref: string; display_name: string } | null = null;
      let amounts: Record<string, unknown> = {}, balanceDelta: BalanceDelta | null = null;

      if (step.op.startsWith('players.')) {
        const afterPlayer = (rawOutput as { player: PlayerRecord }).player;
        resultPlayerId = afterPlayer.id;
        if (step.op === 'players.create') createdPlayers.set(afterPlayer.id, `new:player:${i}`);
        finalPlayers.set(afterPlayer.id, afterPlayer);
        captureUndoPlayer(afterPlayer);
        playerMeta = { ref: normPlayer(afterPlayer.id), display_name: afterPlayer.display_name };
        exported = { primary: { kind: 'player', id: afterPlayer.id }, fields: { player_id: { kind: 'player', id: afterPlayer.id } } };
        if (step.op === 'players.create') {
          summary = `Create roster player "${afterPlayer.display_name}"`;
          amounts = { display_name: afterPlayer.display_name };
          undoSteps.push({ op: 'players.create', step_index: i, player_id: afterPlayer.id });
          await checkDuplicateRosterName(afterPlayer.display_name, afterPlayer.id, i, stepName);
        } else if (step.op === 'players.rename') {
          summary = `Rename player "${beforePlayer!.display_name}" to "${afterPlayer.display_name}"`;
          amounts = { before_display_name: beforePlayer!.display_name, after_display_name: afterPlayer.display_name, touched_session_count: renameSessionIds.length };
          undoSteps.push({ op: 'players.rename', step_index: i, player_id: afterPlayer.id, before_display_name: beforePlayer!.display_name, after_display_name: afterPlayer.display_name, affected_session_ids: renameSessionIds });
          for (const sid of renameSessionIds) finalSessions.set(sid, await loadSession(db, bankerId, sid, false));
          await checkDuplicateRosterName(afterPlayer.display_name, afterPlayer.id, i, stepName);
        } else {
          const del = step.op === 'players.delete';
          summary = `${del ? 'Delete' : 'Restore'} roster player "${afterPlayer.display_name}"`;
          amounts = { display_name: afterPlayer.display_name, deleted: del };
          undoSteps.push(del
            ? { op: 'players.delete', step_index: i, player_id: afterPlayer.id }
            : { op: 'players.restore', step_index: i, player_id: afterPlayer.id, before_deleted_at: beforePlayer!.deleted_at! });
        }
      } else {
        const after = rawOutput as SessionState;
        const sid = after.session.id;
        resultSessionId = sid;
        resultRevision = after.revision;
        if (step.op === 'sessions.create') createdSessions.set(sid, `new:session:${i}`);
        finalSessions.set(sid, after);
        currency = after.session.currency;
        sessionMeta = { ref: normSession(sid), name: after.session.name };
        exported = { primary: { kind: 'session', id: sid }, fields: { session_id: { kind: 'session', id: sid } } };
        const addedEntries = after.entries.filter(e => !beforeEntryIds.has(e.id));
        for (const e of addedEntries) createdEntries.add(e.id);

        if (step.op === 'sessions.create') {
          const existingIds = new Set((parsedInput.player_ids as string[] | undefined) ?? []);
          const createdSeatPlayers = after.players.filter(p => !existingIds.has(p.id));
          // Register all newly created player refs before duplicate checks so same-name pairs normalize deterministically.
          for (let k = 0; k < createdSeatPlayers.length; k++) {
            createdPlayers.set(createdSeatPlayers[k]!.id, `new:player:${i}:${k}`);
          }
          for (const p of createdSeatPlayers) {
            const newP = await playerRecord(db, bankerId, p.id, false);
            finalPlayers.set(p.id, newP);
            captureUndoPlayer(newP);
          }
          for (const p of createdSeatPlayers) {
            await checkDuplicateRosterName(p.display_name, p.id, i, stepName);
          }
          summary = after.players.length
            ? `Create game "${after.session.name}" (${after.session.played_on}, ${currency}) with ${after.players.length} ${after.players.length === 1 ? 'player' : 'players'}`
            : `Create game "${after.session.name}" (${after.session.played_on}, ${currency})`;
          amounts = {
            name: after.session.name, played_on: after.session.played_on, currency,
            location: after.session.location, game: after.session.game, big_blind_minor: after.session.big_blind_minor,
            ...(after.players.length ? {
              seated_player_count: after.players.length,
              seated_players: after.players.map(p => ({ player_ref: normPlayer(p.id), display_name: p.display_name, created_new_player: !existingIds.has(p.id) })),
            } : {}),
          };
          undoSteps.push({
            op: 'sessions.create', step_index: i, session_id: sid,
            ...(createdSeatPlayers.length ? { created_player_ids: createdSeatPlayers.map(p => p.id) } : {}),
          });
        } else if (step.op === 'sessions.update') {
          summary = `Update game "${after.session.name}"`;
          const pick = (s: SessionState) => ({ name: s.session.name, played_on: s.session.played_on, location: s.session.location, game: s.session.game, big_blind_minor: s.session.big_blind_minor });
          const beforeFields = pick(beforeSession!), afterFields = pick(after);
          amounts = { before: beforeFields, after: afterFields };
          undoSteps.push({ op: 'sessions.update', step_index: i, session_id: sid, details_changed: parsedInput.location !== undefined || parsedInput.game !== undefined || parsedInput.big_blind_minor !== undefined, before: beforeFields, after: afterFields });
        } else if (step.op === 'sessions.start') {
          summary = `Start timer for "${after.session.name}"`;
          amounts = { started_at: after.session.started_at };
          undoSteps.push({ op: 'sessions.start', step_index: i, session_id: sid, before: { started_at: beforeSession!.session.started_at, ended_at: beforeSession!.session.ended_at }, after: { started_at: after.session.started_at, ended_at: after.session.ended_at } });
        } else if (step.op === 'sessions.timing') {
          summary = `Update timing for "${after.session.name}"`;
          const beforeT = { started_at: beforeSession!.session.started_at, ended_at: beforeSession!.session.ended_at };
          const afterT = { started_at: after.session.started_at, ended_at: after.session.ended_at };
          amounts = { before: beforeT, after: afterT };
          undoSteps.push({ op: 'sessions.timing', step_index: i, session_id: sid, before: beforeT, after: afterT });
        } else if (step.op === 'sessions.close') {
          const disc = after.totals.discrepancy_minor ?? '0', discVal = BigInt(disc);
          summary = discVal === 0n
            ? `Close "${after.session.name}" (balanced, ${formatMoney(BigInt(after.totals.total_in_minor), currency)} in/out)`
            : `Close "${after.session.name}" with ${formatAbsMoney(disc, currency)} chip ${discVal < 0n ? 'shortfall' : 'surplus'}`;
          amounts = {
            total_in_minor: after.totals.total_in_minor, total_out_minor: after.totals.total_out_minor,
            discrepancy_minor: disc, closed_balanced: after.session.closed_balanced,
            owed_to_banker_minor: after.totals.owed_to_banker_minor, owed_by_banker_minor: after.totals.owed_by_banker_minor, ended_at: after.session.ended_at,
          };
          undoSteps.push({ op: 'sessions.close', step_index: i, session_id: sid, before_ended_at: beforeSession!.session.ended_at, after_ended_at: after.session.ended_at });
          if (discVal !== 0n) {
            const dir = discVal < 0n ? 'shortfall' : 'surplus';
            pushWarning({
              code: 'chip_discrepancy', severity: 'danger', step_index: i, step_name: stepName,
              message: `Chip ${dir} of ${formatAbsMoney(disc, currency)} on "${after.session.name}" (${formatMoney(BigInt(after.totals.total_in_minor), currency)} in, ${formatMoney(BigInt(after.totals.total_out_minor), currency)} out).`,
              session_id: normSession(sid), player_id: null, currency, amount_minor: disc,
              details: { direction: dir, total_in_minor: after.totals.total_in_minor, total_out_minor: after.totals.total_out_minor, discrepancy_minor: disc, session_name: after.session.name },
            });
          }
          const owedTo = BigInt(after.totals.owed_to_banker_minor), owedBy = BigInt(after.totals.owed_by_banker_minor);
          if (owedTo > 0n || owedBy > 0n) {
            const unsettled = after.players.filter(p => BigInt(p.balance_minor) !== 0n)
              .map(p => ({ player_id: normPlayer(p.id), display_name: p.display_name, balance_minor: p.balance_minor, direction: balanceDirection(p.balance_minor) }))
              .sort((a, b) => a.player_id.localeCompare(b.player_id));
            pushWarning({
              code: 'unsettled_debt_close', severity: 'warn', step_index: i, step_name: stepName,
              message: `Closing "${after.session.name}" with ${unsettled.length} unsettled player balance(s) (${formatMoney(owedTo, currency)} owed to banker, ${formatMoney(owedBy, currency)} owed by banker).`,
              session_id: normSession(sid), player_id: null, currency, amount_minor: String(owedTo + owedBy),
              details: { owed_to_banker_minor: String(owedTo), owed_by_banker_minor: String(owedBy), unsettled_count: unsettled.length, players: unsettled },
            });
          }
        } else if (step.op === 'sessions.reopen') {
          summary = `Reopen "${after.session.name}"`;
          amounts = { reason: parsedInput.reason, before_status: 'closed', after_status: 'open' };
          undoSteps.push({ op: 'sessions.reopen', step_index: i, session_id: sid, before_closed_at: beforeSession!.session.closed_at!, before_closed_balanced: beforeSession!.session.closed_balanced!, before_ended_at: beforeSession!.session.ended_at });
        } else if (step.op === 'sessions.share') {
          const action = parsedInput.action as 'enable' | 'rotate' | 'disable';
          const beforeEnabled = beforeSession!.session.share_token !== null, afterEnabled = after.session.share_token !== null;
          summary = `${action === 'enable' ? 'Enable' : action === 'rotate' ? 'Rotate' : 'Disable'} viewer link for "${after.session.name}"`;
          amounts = { action, before_enabled: beforeEnabled, after_enabled: afterEnabled, rotated: action === 'rotate' };
          undoSteps.push({ op: 'sessions.share', step_index: i, session_id: sid, before_share_token: beforeSession!.session.share_token, action });
          pushWarning({
            code: 'share_link_change', severity: 'warn', step_index: i, step_name: stepName,
            message: action === 'rotate' ? `Rotates read-only viewer link for "${after.session.name}"; prior link will stop working.` : `${action === 'enable' ? 'Enables' : 'Disables'} read-only viewer link for "${after.session.name}".`,
            session_id: normSession(sid), player_id: null, currency: null, amount_minor: null,
            details: { action, before_enabled: beforeEnabled, after_enabled: afterEnabled },
          });
        } else if (step.op === 'sessions.delete') {
          const liveCount = beforeSession!.entries.filter(e => e.voids_entry_id === null && !beforeSession!.entries.some(v => v.voids_entry_id === e.id)).length;
          const owedTo = BigInt(beforeSession!.totals.owed_to_banker_minor), owedBy = BigInt(beforeSession!.totals.owed_by_banker_minor);
          const beforeShared = beforeSession!.session.share_token !== null;
          summary = `Delete game "${after.session.name}" (${beforeSession!.players.length} seated, ${liveCount} live entries)`;
          amounts = { status: beforeSession!.session.status, seated_player_count: beforeSession!.players.length, live_entry_count: liveCount, owed_to_banker_minor: String(owedTo), owed_by_banker_minor: String(owedBy), before_sharing_enabled: beforeShared };
          undoSteps.push({ op: 'sessions.delete', step_index: i, session_id: sid, before_had_share: beforeShared });
          if (owedTo > 0n || owedBy > 0n) {
            pushWarning({
              code: 'unsettled_debt_delete', severity: 'danger', step_index: i, step_name: stepName,
              message: `Deleting "${after.session.name}" hides unsettled balances (${formatMoney(owedTo, currency)} owed to banker, ${formatMoney(owedBy, currency)} owed by banker).`,
              session_id: normSession(sid), player_id: null, currency, amount_minor: String(owedTo + owedBy),
              details: { owed_to_banker_minor: String(owedTo), owed_by_banker_minor: String(owedBy), live_entry_count: liveCount },
            });
          }
          if (beforeShared) {
            pushWarning({
              code: 'share_link_change', severity: 'warn', step_index: i, step_name: stepName,
              message: `Deleting "${after.session.name}" disables its active read-only viewer link.`,
              session_id: normSession(sid), player_id: null, currency: null, amount_minor: null,
              details: { action: 'disable_on_delete', before_enabled: true, after_enabled: false },
            });
          }
        } else if (step.op === 'sessions.restore') {
          for (const pid of restoreSeatedIds) {
            const afterP = await playerRecord(db, bankerId, pid, true);
            finalPlayers.set(pid, afterP);
            captureUndoPlayer(afterP);
          }
          summary = `Restore game "${after.session.name}" (viewer link stays disabled)`;
          amounts = { deleted: false, sharing_enabled: false, seated_player_count: after.players.length };
          undoSteps.push({ op: 'sessions.restore', step_index: i, session_id: sid, before_deleted_at: beforeSession!.session.deleted_at!, auto_restored_players: autoRestoredPlayers });
        } else if (step.op === 'seats.add') {
          const createdNew = typeof parsedInput.new_player_name === 'string';
          const seated = createdNew ? after.players.find(p => !beforePlayerIds.has(p.id))! : after.players.find(p => p.id === parsedInput.player_id)!;
          resultPlayerId = seated.id;
          if (createdNew) {
            createdPlayers.set(seated.id, `new:player:${i}`);
            const newP = await playerRecord(db, bankerId, seated.id, false);
            finalPlayers.set(seated.id, newP);
            captureUndoPlayer(newP);
          }
          playerMeta = { ref: normPlayer(seated.id), display_name: seated.display_name };
          exported = { primary: { kind: 'player', id: seated.id }, fields: { player_id: { kind: 'player', id: seated.id }, session_id: { kind: 'session', id: sid } } };
          summary = `${createdNew ? 'Create and seat new player' : 'Seat'} "${seated.display_name}" in "${after.session.name}"`;
          amounts = { created_new_player: createdNew, display_name: seated.display_name };
          undoSteps.push({ op: 'seats.add', step_index: i, session_id: sid, player_id: seated.id, created_new_player: createdNew });
          if (createdNew) await checkDuplicateRosterName(seated.display_name, seated.id, i, stepName);
        } else if (step.op === 'seats.remove') {
          const pid = parsedInput.player_id as string, prev = beforeSession!.players.find(p => p.id === pid)!, dir = balanceDirection(prev.balance_minor);
          resultPlayerId = pid;
          playerMeta = { ref: normPlayer(pid), display_name: prev.display_name };
          exported = { primary: { kind: 'player', id: pid }, fields: { player_id: { kind: 'player', id: pid }, session_id: { kind: 'session', id: sid } } };
          const removalId = addedEntries[0]?.removal_id
            ?? (await db.query<{ id: string }>('SELECT id FROM session_player_removals WHERE session_id = $1 AND player_id = $2 AND banker_id = $3 AND restored_at IS NULL LIMIT 1', [sid, pid, bankerId])).rows[0]!.id;
          const voidedOrigIds = addedEntries.filter(e => e.voids_entry_id !== null).map(e => e.voids_entry_id!).reverse();
          undoSteps.push({ op: 'seats.remove', step_index: i, session_id: sid, player_id: pid, removal_id: removalId, voided_entry_ids: voidedOrigIds });
          summary = `Remove "${prev.display_name}" from "${after.session.name}" (voids ${addedEntries.length} entries)`;
          amounts = { voided_entry_count: addedEntries.length, balance_before_minor: prev.balance_minor, balance_direction: dir, bought_in_minor: prev.bought_in_minor, cashed_out_minor: prev.cashed_out_minor };
          if (BigInt(prev.balance_minor) !== 0n) {
            pushWarning({
              code: 'unsettled_debt_remove', severity: 'danger', step_index: i, step_name: stepName,
              message: `Removing "${prev.display_name}" voids ${addedEntries.length} entries with ${formatAbsMoney(prev.balance_minor, currency)} unsettled (${dir === 'player_owes_banker' ? 'player owes banker' : 'banker owes player'}).`,
              session_id: normSession(sid), player_id: normPlayer(pid), currency, amount_minor: prev.balance_minor,
              details: { display_name: prev.display_name, balance_minor: prev.balance_minor, direction: dir, voided_entry_count: addedEntries.length },
            });
          }
        } else if (step.op === 'seats.restore') {
          const pid = parsedInput.player_id as string, restored = after.players.find(p => p.id === pid)!;
          resultPlayerId = pid;
          const afterP = await playerRecord(db, bankerId, pid, false);
          finalPlayers.set(pid, afterP);
          captureUndoPlayer(afterP);
          playerMeta = { ref: normPlayer(pid), display_name: restored.display_name };
          exported = { primary: { kind: 'player', id: pid }, fields: { player_id: { kind: 'player', id: pid }, session_id: { kind: 'session', id: sid } } };
          undoSteps.push({
            op: 'seats.restore', step_index: i, session_id: sid, player_id: pid,
            removal_id: seatBeforeRemovalId!, before_removed_at: seatBeforeRemovedAt!,
            before_player_deleted_at: seatBeforePlayerDeletedAt, created_restored_entry_ids: addedEntries.map(e => e.id).reverse(),
          });
          summary = `Restore "${restored.display_name}" to "${after.session.name}" (${addedEntries.length} entries restored)`;
          amounts = { restored_entry_count: addedEntries.length, balance_after_minor: restored.balance_minor, balance_direction: balanceDirection(restored.balance_minor) };
        } else if (step.op === 'entries.add') {
          const pid = parsedInput.player_id as string, kind = parsedInput.kind as EntryKind;
          const primary = addedEntries.find(e => e.kind === kind && e.voids_entry_id === null)!;
          const paired = addedEntries.find(e => e.id !== primary.id && (e.kind === 'payment_in' || e.kind === 'payment_out'));
          const beforeP = beforeSession!.players.find(p => p.id === pid)!, afterP = after.players.find(p => p.id === pid)!;
          resultPlayerId = pid; resultEntryId = primary.id; resultPaymentEntryId = paired?.id ?? null;
          playerMeta = { ref: normPlayer(pid), display_name: afterP.display_name };
          exported = {
            primary: { kind: 'entry', id: primary.id },
            fields: { entry_id: { kind: 'entry', id: primary.id }, ...(paired ? { payment_entry_id: { kind: 'entry', id: paired.id } } : {}), session_id: { kind: 'session', id: sid }, player_id: { kind: 'player', id: pid } },
          };
          const autoStarted = beforeSession!.session.started_at === null && after.session.started_at !== null;
          undoSteps.push({
            op: 'entries.add', step_index: i, session_id: sid, player_id: pid,
            created_entry_ids: paired ? [primary.id, paired.id] : [primary.id],
            auto_started_timer: autoStarted, before_ended_at: beforeSession!.session.ended_at, after_started_at: after.session.started_at,
          });
          const methodLabel = paired?.method ?? primary.method;
          summary = `${kind} ${formatMoney(BigInt(primary.amount_minor), currency)} for "${afterP.display_name}"${methodLabel ? ` (${methodLabel}; records money only)` : ''}`;
          amounts = { kind, amount_minor: primary.amount_minor, direction: MONEY_DIRECTION[kind], paid_now: Boolean(paired), method: methodLabel, paired_payment_kind: paired?.kind ?? null, paired_payment_minor: paired?.amount_minor ?? null, occurred_at: primary.occurred_at, note: primary.note };
          balanceDelta = makeBalanceDelta(beforeP, afterP, normPlayer(pid));
          if (autoStarted) {
            pushWarning({
              code: 'timer_auto_start', severity: 'warn', step_index: i, step_name: stepName,
              message: `First buy-in automatically starts the timer for "${after.session.name}" at ${after.session.started_at}.`,
              session_id: normSession(sid), player_id: normPlayer(pid), currency: null, amount_minor: null,
              details: { session_name: after.session.name, started_at: after.session.started_at },
            });
          }
        } else if (step.op === 'entries.edit') {
          const original = beforeSession!.entries.find(e => e.id === parsedInput.entry_id)!, replacement = addedEntries.find(e => e.voids_entry_id === null)!;
          const voidRow = addedEntries.find(e => e.voids_entry_id === original.id)!;
          const pid = original.player_id, beforeP = beforeSession!.players.find(p => p.id === pid)!, afterP = after.players.find(p => p.id === pid)!;
          resultPlayerId = pid; resultEntryId = replacement.id;
          playerMeta = { ref: normPlayer(pid), display_name: afterP.display_name };
          exported = { primary: { kind: 'entry', id: replacement.id }, fields: { entry_id: { kind: 'entry', id: replacement.id }, session_id: { kind: 'session', id: sid }, player_id: { kind: 'player', id: pid } } };
          undoSteps.push({ op: 'entries.edit', step_index: i, session_id: sid, player_id: pid, original_entry_id: original.id, void_entry_id: voidRow.id, replacement_entry_id: replacement.id });
          summary = `Edit ${original.kind} for "${afterP.display_name}" (${formatMoney(BigInt(original.amount_minor), currency)}${original.method ? ` ${original.method}` : ''} -> ${formatMoney(BigInt(replacement.amount_minor), currency)}${replacement.method ? ` ${replacement.method}` : ''})`;
          amounts = { kind: original.kind, direction: MONEY_DIRECTION[original.kind], before: { amount_minor: original.amount_minor, method: original.method, occurred_at: original.occurred_at }, after: { amount_minor: replacement.amount_minor, method: replacement.method, occurred_at: replacement.occurred_at } };
          balanceDelta = makeBalanceDelta(beforeP, afterP, normPlayer(pid));
        } else {
          const isDelete = step.op === 'entries.delete';
          const target = isDelete ? beforeSession!.entries.find(e => e.id === parsedInput.entry_id)! : addedEntries.find(e => e.restores_entry_id === parsedInput.entry_id)!;
          const pid = target.player_id, beforeP = beforeSession!.players.find(p => p.id === pid)!, afterP = after.players.find(p => p.id === pid)!;
          resultPlayerId = pid; resultEntryId = isDelete ? (addedEntries[0]?.id ?? null) : target.id;
          playerMeta = { ref: normPlayer(pid), display_name: afterP.display_name };
          exported = { primary: { kind: 'entry', id: target.id }, fields: { entry_id: { kind: 'entry', id: target.id }, session_id: { kind: 'session', id: sid }, player_id: { kind: 'player', id: pid } } };
          undoSteps.push(isDelete
            ? { op: 'entries.delete', step_index: i, session_id: sid, player_id: pid, original_entry_id: target.id, void_entry_id: addedEntries[0]!.id }
            : { op: 'entries.restore', step_index: i, session_id: sid, player_id: pid, original_entry_id: parsedInput.entry_id as string, restored_entry_id: target.id });
          summary = `${isDelete ? 'Delete (void)' : 'Restore'} ${target.kind} ${formatMoney(BigInt(target.amount_minor), currency)} for "${afterP.display_name}"`;
          amounts = { kind: target.kind, amount_minor: target.amount_minor, method: target.method, direction: MONEY_DIRECTION[target.kind] };
          balanceDelta = makeBalanceDelta(beforeP, afterP, normPlayer(pid));
        }
      }

      if (stepName && exported) namedOutputs.set(stepName, exported);
      stepPreviews.push({ index: i, name: stepName, op: step.op, destructive: DESTRUCTIVE_OPS.has(step.op), summary, currency, session: sessionMeta, player: playerMeta, amounts, balance_delta: balanceDelta });
      stepResults.push({ index: i, name: stepName, op: step.op, session_id: resultSessionId, player_id: resultPlayerId, entry_id: resultEntryId, payment_entry_id: resultPaymentEntryId, revision: resultRevision });
    } catch (error) {
      return { ok: false, failure: toStepFailure(i, step, error) };
    }
  }

  const destructiveIndices = stepPreviews.filter(s => s.destructive).map(s => s.index);
  const preview: ProposalPreview = {
    note: 'Records poker amounts only; never moves real money.',
    destructive_count: destructiveIndices.length,
    display_order: [...destructiveIndices, ...stepPreviews.filter(s => !s.destructive).map(s => s.index)],
    steps: stepPreviews,
    pre_state: {
      sessions: [...preSessions.values()].sort((a, b) => a.id.localeCompare(b.id)),
      players: [...prePlayers.values()].sort((a, b) => a.id.localeCompare(b.id)),
      entries: [...preEntries.values()].sort((a, b) => a.id.localeCompare(b.id)),
    },
    sessions_after: [...finalSessions.values()].map(s => ({
      session_ref: normSession(s.session.id), name: s.session.name, played_on: s.session.played_on, currency: s.session.currency,
      status: s.session.status, location: s.session.location, game: s.session.game, big_blind_minor: s.session.big_blind_minor,
      started_at: s.session.started_at, ended_at: s.session.ended_at, closed_balanced: s.session.closed_balanced,
      sharing_enabled: s.session.share_token !== null, deleted: s.session.deleted_at != null, totals: s.totals,
      players: s.players.map(p => ({
        player_ref: normPlayer(p.id), display_name: p.display_name, state: p.state, bought_in_minor: p.bought_in_minor,
        cashed_out_minor: p.cashed_out_minor, payment_in_minor: p.payment_in_minor, payment_out_minor: p.payment_out_minor,
        expense_minor: p.expense_minor, balance_minor: p.balance_minor, buy_in_count: p.buy_in_count,
        result_minor: p.state === 'cashed_out' ? p.result_minor : null,
      })).sort((a, b) => a.player_ref.localeCompare(b.player_ref)),
      removed_players: s.removed_players.map(p => ({ player_ref: normPlayer(p.id), display_name: p.display_name })).sort((a, b) => a.player_ref.localeCompare(b.player_ref)),
    })).sort((a, b) => a.session_ref.localeCompare(b.session_ref)),
    players_after: [...finalPlayers.values()].map(p => ({ player_ref: normPlayer(p.id), display_name: p.display_name, deleted: p.deleted_at != null })).sort((a, b) => a.player_ref.localeCompare(b.player_ref)),
  };

  const undoSnapshot: ProposalUndoSnapshot = {
    version: 1,
    touched_sessions: [...finalSessions.values()].map(s => ({
      id: s.session.id, name: s.session.name,
      before_revision: preSessions.get(s.session.id)?.revision ?? null,
      after_revision: s.revision, after_deleted: s.session.deleted_at != null,
    })).sort((a, b) => a.id.localeCompare(b.id)),
    touched_players: [...undoPlayerAfter.keys()].sort().map(id => ({
      id, before: undoPlayerBefore.get(id) ?? null, after: undoPlayerAfter.get(id)!,
    })),
    created_entry_ids: [...createdEntries].sort(),
    steps: undoSteps,
  };

  return {
    ok: true, effective_steps: effectiveSteps, preview, warnings, step_results: stepResults,
    touched_sessions: [...finalSessions.values()].map(s => ({ id: s.session.id, before_revision: preSessions.get(s.session.id)?.revision ?? null, after_revision: s.revision })).sort((a, b) => a.id.localeCompare(b.id)),
    touched_players: [...undoPlayerAfter.keys()].sort().map(id => ({ id })),
    undo_snapshot: undoSnapshot,
  };
}

export function compareProposalSnapshots(
  expectedPreview: ProposalPreview, expectedWarnings: ProposalWarning[],
  actualPreview: ProposalPreview, actualWarnings: ProposalWarning[],
): { matched: boolean; reasons: string[] } {
  if (canonicalJson({ preview: expectedPreview, warnings: expectedWarnings }) === canonicalJson({ preview: actualPreview, warnings: actualWarnings })) return { matched: true, reasons: [] };
  const reasons: string[] = [];
  const expectedSessions = new Map(expectedPreview.pre_state.sessions.map(s => [s.id, s]));
  for (const actual of actualPreview.pre_state.sessions) {
    const prev = expectedSessions.get(actual.id);
    if (!prev || prev.revision !== actual.revision || canonicalJson(prev) !== canonicalJson(actual)) {
      reasons.push(`Session "${actual.name}" changed before approval (revision ${prev?.revision ?? 'unknown'} -> ${actual.revision})`);
    }
  }
  const expectedPlayers = new Map(expectedPreview.pre_state.players.map(p => [p.id, p]));
  for (const actual of actualPreview.pre_state.players) {
    const prev = expectedPlayers.get(actual.id);
    if (!prev || canonicalJson(prev) !== canonicalJson(actual)) reasons.push(`Player "${actual.display_name}" changed before approval`);
  }
  for (let i = 0; i < Math.max(expectedPreview.steps.length, actualPreview.steps.length); i++) {
    if (canonicalJson(expectedPreview.steps[i]) !== canonicalJson(actualPreview.steps[i])) {
      reasons.push(`Step ${i + 1} (${(actualPreview.steps[i] ?? expectedPreview.steps[i])?.op ?? 'unknown'}) produced a different result than approved`);
    }
  }
  if (canonicalJson(expectedWarnings) !== canonicalJson(actualWarnings)) reasons.push('Server-computed warnings changed before approval');
  return { matched: false, reasons: reasons.length ? reasons : ['Resulting state no longer matches the approved preview'] };
}
