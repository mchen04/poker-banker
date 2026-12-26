import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Banker } from '../context.js';
import { transaction, type Database, type Transaction } from '../db.js';
import { ApiError, conflict } from '../errors.js';
import { decodePageToken, encodePageToken, runOp, sanitizeForAssistant } from '../ops/index.js';
import { isoTime, isoTimeMicro, loadSession, serverTime } from '../store.js';
import * as v from '../validation.js';
import { runAssistantStream, tally, toTurnError, type AssistantHistoryItem, type ModelStepRecord, type ProposalRef, type TurnResult } from './engine.js';
import { CHAT_MODEL, chatNote, loadRouterConfig, RouterProvider, type ChatProvider, type RouterState } from './router.js';

const HISTORY_MESSAGES = 40, DEFAULT_HISTORY_LIMIT = 50, MAX_HISTORY_LIMIT = 200;
const DEFAULT_DAILY_CAP = 50, MAX_DAILY_CAP = 10_000, DEFAULT_STOP_POLL_MS = 350, MAX_CONTENT_CHARS = 32_000, STALE_TURN_MS = 330_000;

export type ChatRuntimeOptions = { env?: Readonly<Record<string, string | undefined>>; provider?: ChatProvider; now?: () => number; stopPollMs?: number; routerState?: RouterState; log?: (line: string) => void };
export type ChatMessageRecord = { id: string; role: 'user' | 'assistant'; content: string; meta: Record<string, unknown>; created_at: string };
export type ChatPayload = { reply: string; model: string | null; requested_model: string; meta: Record<string, unknown>; user_message: ChatMessageRecord; message: ChatMessageRecord };
export type ChatEvent =
  | { type: 'start'; turn_id: string; user_message_id: string; message_id: string; replayed: boolean }
  | { type: 'delta'; step: number; text: string; model: string | null } | { type: 'status'; text: string }
  | { type: 'proposal'; proposal: ProposalRef }
  | { type: 'error'; code: string; message: string; retry_after: string | null; partial: string; details?: Record<string, unknown> }
  | ({ type: 'done'; replayed: boolean } & ChatPayload);
export type AskAccess = { enabled: boolean; allowed: boolean; dailyCap: number };

function routerConfigured(env: Readonly<Record<string, string | undefined>>): boolean {
  try { loadRouterConfig(env); return true; } catch { return false; }
}

export function readAskAccess(env: Readonly<Record<string, string | undefined>> = process.env, username: string, hasCustomProvider = false): AskAccess {
  const configured = hasCustomProvider || routerConfigured(env);
  const allowlist = new Set((env.ASK_ALLOWED_BANKERS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  const rawCap = env.ASK_DAILY_CAP?.trim(), parsed = rawCap ? Number(rawCap) : DEFAULT_DAILY_CAP;
  return {
    enabled: configured,
    allowed: configured && allowlist.has(username.toLowerCase()),
    dailyCap: !rawCap ? DEFAULT_DAILY_CAP : Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_DAILY_CAP ? parsed : 0,
  };
}
function assertAskAccess(opts: ChatRuntimeOptions, banker: Banker): AskAccess {
  const access = readAskAccess(opts.env ?? process.env, banker.username, Boolean(opts.provider));
  if (!access.enabled) throw new ApiError(503, 'not_configured', 'Ask is not configured on this server');
  if (!access.allowed) throw new ApiError(403, 'ask_not_allowed', 'Ask is not enabled for this account');
  return access;
}

const providerFor = (opts: ChatRuntimeOptions): ChatProvider => opts.provider ?? new RouterProvider({ env: opts.env, now: opts.now, state: opts.routerState, log: opts.log });
const lockBankerChat = (db: Transaction, bankerId: string) => db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat:${bankerId}`]);
const streamInputSchema = z.strictObject({ message: z.string().trim().min(1).max(2000), turn_id: v.id.optional() });
const stopInputSchema = z.strictObject({ turn_id: v.id });
const historyQuerySchema = z.strictObject({
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).refine(n => n >= 1 && n <= MAX_HISTORY_LIMIT, 'Limit must be 1 to 200').optional(),
  page_token: z.string().min(1).max(512).optional(),
});
type MessageRow = { id: string; role: 'user' | 'assistant'; content: string; meta: Record<string, unknown>; created_at: string; created_at_us?: string };
const formatMessage = (r: MessageRow): ChatMessageRecord => ({ id: r.id, role: r.role, content: r.content, meta: r.meta ?? {}, created_at: r.created_at });

async function reapStaleRunningTurns(db: Transaction, bankerId: string, nowIso: string) {
  const cutoffIso = new Date(Date.parse(nowIso) - STALE_TURN_MS).toISOString();
  const stale = await db.query<{ id: string; stop_key: string | null }>(`SELECT id, stop_key FROM chat_turns WHERE banker_id = $1 AND status = 'running' AND created_at <= $2::timestamptz FOR UPDATE`, [bankerId, cutoffIso]);
  for (const row of stale.rows) {
    const msgs = (await db.query<MessageRow>(`SELECT id, role, content, meta, ${isoTime('created_at')} AS created_at FROM chat_messages WHERE banker_id = $1 AND turn_id = $2 ORDER BY created_at ASC, id ASC`, [bankerId, row.id])).rows;
    const err = row.stop_key ? { code: 'aborted', message: 'Stopped.', retry_after: null } : { code: 'timeout', message: 'The previous Ask turn timed out.', retry_after: null };
    const assistant = msgs.find(m => m.role === 'assistant'), user = msgs.find(m => m.role === 'user');
    const meta: Record<string, unknown> = { ...(assistant?.meta ?? {}), turn_id: row.id, requested_model: CHAT_MODEL, running: false, interrupted: true, error: err };
    const updated = assistant ? (await db.query<MessageRow>(`UPDATE chat_messages SET meta = $3::jsonb WHERE id = $1 AND banker_id = $2 RETURNING id, role, content, meta, ${isoTime('created_at')} AS created_at`, [assistant.id, bankerId, JSON.stringify(meta)])).rows[0] : undefined;
    const finalAssistant = updated ? formatMessage(updated) : assistant ? formatMessage({ ...assistant, meta }) : { id: randomUUID(), role: 'assistant' as const, content: '', meta, created_at: nowIso };
    const finalUser = user ? formatMessage(user) : { id: randomUUID(), role: 'user' as const, content: '', meta: { turn_id: row.id }, created_at: nowIso };
    const payload: ChatPayload = { reply: finalAssistant.content, model: (meta.model as string | null) ?? null, requested_model: CHAT_MODEL, meta, user_message: finalUser, message: finalAssistant };
    await db.query(`UPDATE chat_turns SET status = $3, response = $4::jsonb, finished_at = $5::timestamptz, updated_at = $5::timestamptz WHERE banker_id = $1 AND id = $2`, [bankerId, row.id, row.stop_key ? 'stopped' : 'error', JSON.stringify({ data: payload }), nowIso]);
  }
}

async function buildAssistantContext(db: Transaction, bankerId: string, nowIso: string) {
  const today = nowIso.slice(0, 10), weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  const openRows = await db.query<{ id: string; name: string; played_on: string; currency: string; location: string | null; game: string | null; big_blind_minor: string | null; started_at: string | null; revision: string; sharing_enabled: boolean }>(
    `SELECT id, name, to_char(played_on, 'YYYY-MM-DD') AS played_on, currency, location, game, big_blind_minor::text, ${isoTime('started_at')} AS started_at, revision::text, (share_token IS NOT NULL) AS sharing_enabled
     FROM game_sessions WHERE banker_id = $1 AND deleted_at IS NULL AND status = 'open' ORDER BY played_on DESC, id DESC LIMIT 10`, [bankerId]);
  let activeSession: unknown = null;
  if (openRows.rows[0]) {
    const st = await loadSession(db, bankerId, openRows.rows[0].id);
    activeSession = sanitizeForAssistant({
      id: st.session.id, name: st.session.name, played_on: st.session.played_on, currency: st.session.currency, revision: st.revision,
      location: st.session.location, game: st.session.game, big_blind_minor: st.session.big_blind_minor, started_at: st.session.started_at, sharing_enabled: st.session.share_token !== null,
      totals: st.totals, players: st.players.map(p => ({ id: p.id, display_name: p.display_name, state: p.state, bought_in_minor: p.bought_in_minor, cashed_out_minor: p.cashed_out_minor, balance_minor: p.balance_minor })),
    });
  }
  const waiting = (await db.query<{ id: string; title: string; step_count: number; warning_count: number }>(
    `SELECT id, title, jsonb_array_length(steps)::int AS step_count, jsonb_array_length(warnings)::int AS warning_count FROM proposals WHERE banker_id = $1 AND status = 'waiting' AND expires_at > $2::timestamptz LIMIT 1`, [bankerId, nowIso])).rows[0];
  return { today, weekday, now: nowIso, open_sessions: openRows.rows, ...(activeSession ? { active_session: activeSession } : {}), ...(waiting ? { waiting_proposal: waiting } : {}) };
}

async function historyForModel(db: Transaction, bankerId: string, nowIso: string): Promise<AssistantHistoryItem[]> {
  const rows = (await db.query<MessageRow>(`SELECT id, role, content, meta, ${isoTime('created_at')} AS created_at FROM chat_messages WHERE banker_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`, [bankerId, HISTORY_MESSAGES])).rows.reverse();
  const ids = rows.flatMap(r => { const id = (r.meta?.proposal as { id?: unknown } | undefined)?.id; return typeof id === 'string' && v.id.safeParse(id).success ? [id] : []; });
  const statuses = new Map<string, string>();
  if (ids.length) {
    const found = await db.query<{ id: string; status: string }>(`SELECT id, CASE WHEN status = 'waiting' AND expires_at <= $3::timestamptz THEN 'expired' ELSE status END AS status FROM proposals WHERE banker_id = $1 AND id = ANY($2::uuid[])`, [bankerId, ids, nowIso]);
    for (const row of found.rows) statuses.set(row.id, row.status);
  }
  return rows.map(row => {
    const p = row.meta?.proposal as { id?: string; title?: string } | undefined;
    return { role: row.role, content: row.content, ...(p?.id && p.title ? { proposal: { id: p.id, title: p.title, status: statuses.get(p.id) ?? 'no longer kept' } } : {}) };
  });
}

export async function chatStatus(pool: Database, banker: Banker, opts: ChatRuntimeOptions = {}) {
  const env = opts.env ?? process.env, checkedAt = new Date((opts.now ?? Date.now)()).toISOString(), access = readAskAccess(env, banker.username, Boolean(opts.provider));
  if (!access.enabled || !access.allowed) {
    return {
      enabled: access.enabled, allowed: false, online: false, provider: 'router', model: CHAT_MODEL,
      detail: access.enabled ? 'Ask is not enabled for this account.' : 'Ask is not configured on this server.',
      reason: access.enabled ? 'not_allowed' : 'not_configured', request_id: null, checked_at: checkedAt, daily_usage: null, note: chatNote(),
    };
  }
  const usageDate = checkedAt.slice(0, 10);
  const used = (await pool.query<{ turn_count: number }>('SELECT turn_count FROM chat_daily_usage WHERE banker_id = $1 AND usage_date = $2::date', [banker.id, usageDate])).rows[0]?.turn_count ?? 0;
  return { enabled: true, allowed: true, ...await providerFor(opts).status(), daily_usage: { date: usageDate, used, limit: access.dailyCap, remaining: Math.max(0, access.dailyCap - used) }, note: chatNote() };
}

export async function recentChatMessages(db: Database | Transaction, bankerId: string, limit = DEFAULT_HISTORY_LIMIT): Promise<ChatMessageRecord[]> {
  // Break same-microsecond ties so an assistant reply always sorts after its user prompt once reversed into chronological order.
  const rows = (await db.query<MessageRow>(
    `SELECT id, role, content, meta, ${isoTime('created_at')} AS created_at FROM chat_messages WHERE banker_id = $1 ORDER BY created_at DESC, (role = 'assistant') DESC, id DESC LIMIT $2`,
    [bankerId, limit],
  )).rows;
  return rows.reverse().map(formatMessage);
}

export async function chatHistory(pool: Database, banker: Banker, rawQuery: Record<string, string | undefined>, opts: ChatRuntimeOptions = {}) {
  assertAskAccess(opts, banker);
  const query = historyQuerySchema.parse(rawQuery), limit = query.limit ?? DEFAULT_HISTORY_LIMIT;
  const cursor = query.page_token ? decodePageToken('chat.history', query.page_token, v.deletedCursor) : undefined;
  const total = (await pool.query<{ total: number }>('SELECT count(*)::int AS total FROM chat_messages WHERE banker_id = $1', [banker.id])).rows[0]!.total;
  const rows = (await pool.query<MessageRow>(`SELECT id, role, content, meta, ${isoTime('created_at')} AS created_at, ${isoTimeMicro('created_at')} AS created_at_us FROM chat_messages WHERE banker_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid)) ORDER BY created_at DESC, id DESC LIMIT $4`, [banker.id, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1])).rows;
  const hasMore = rows.length > limit, pageRows = rows.slice(0, limit).reverse(), oldest = pageRows[0];
  return { messages: pageRows.map(formatMessage), total, has_more: hasMore, next_page_token: hasMore && oldest ? encodePageToken('chat.history', [oldest.created_at_us!, oldest.id]) : null, note: chatNote() };
}

export async function chatClear(pool: Database, banker: Banker, opts: ChatRuntimeOptions = {}) {
  assertAskAccess(opts, banker);
  return transaction(pool, async db => {
    await lockBankerChat(db, banker.id);
    await reapStaleRunningTurns(db, banker.id, opts.now ? new Date(opts.now()).toISOString() : await serverTime(db));
    if ((await db.query('SELECT id FROM chat_turns WHERE banker_id = $1 AND status = $2 LIMIT 1', [banker.id, 'running'])).rowCount) conflict('chat_turn_running', 'Another chat turn is still running. Wait or stop it before clearing chat.');
    return { deleted_messages: (await db.query('DELETE FROM chat_messages WHERE banker_id = $1', [banker.id])).rowCount ?? 0 };
  });
}

export async function chatStop(pool: Database, banker: Banker, rawBody: unknown, opts: ChatRuntimeOptions = {}) {
  assertAskAccess(opts, banker);
  const turnId = stopInputSchema.parse(rawBody).turn_id.toLowerCase();
  return transaction(pool, async db => {
    await lockBankerChat(db, banker.id);
    await reapStaleRunningTurns(db, banker.id, opts.now ? new Date(opts.now()).toISOString() : await serverTime(db));
    const row = (await db.query<{ status: string }>('SELECT status FROM chat_turns WHERE banker_id = $1 AND id = $2 FOR UPDATE', [banker.id, turnId])).rows[0];
    if (!row) return { turn_id: turnId, status: 'unknown' as const, stop_requested: false };
    if (row.status !== 'running') return { turn_id: turnId, status: 'finished' as const, stop_requested: false };
    await db.query(`UPDATE chat_turns SET stop_key = 'chat-stop:' || id::text, stop_requested_at = COALESCE(stop_requested_at, clock_timestamp()), updated_at = clock_timestamp() WHERE banker_id = $1 AND id = $2`, [banker.id, turnId]);
    return { turn_id: turnId, status: 'requested' as const, stop_requested: true };
  });
}

export async function* streamChat(pool: Database, banker: Banker, rawBody: unknown, opts: ChatRuntimeOptions & { idempotencyKey?: string; signal?: AbortSignal } = {}): AsyncGenerator<ChatEvent> {
  const access = assertAskAccess(opts, banker), parsed = streamInputSchema.parse(rawBody);
  if (parsed.turn_id && opts.idempotencyKey && parsed.turn_id.toLowerCase() !== opts.idempotencyKey.toLowerCase()) throw new ApiError(400, 'invalid_request', 'turn_id and Idempotency-Key must match');
  const turnId = (parsed.turn_id ?? opts.idempotencyKey ?? randomUUID()).toLowerCase();
  if (!v.id.safeParse(turnId).success) throw new ApiError(400, 'invalid_request', 'turn_id must be a UUID');
  const requestHash = createHash('sha256').update(JSON.stringify({ message: parsed.message, turn_id: turnId })).digest(), clock = opts.now ?? Date.now;

  const reserved = await transaction(pool, async db => {
    await lockBankerChat(db, banker.id);
    const effectiveNow = opts.now ? new Date(opts.now()).toISOString() : await serverTime(db);
    await reapStaleRunningTurns(db, banker.id, effectiveNow);
    const existing = (await db.query<{ request_hash: Buffer; status: string; response: { data?: ChatPayload } | null }>('SELECT request_hash, status, response FROM chat_turns WHERE banker_id = $1 AND id = $2 FOR UPDATE', [banker.id, turnId])).rows[0];
    if (existing) {
      if (!existing.request_hash.equals(requestHash)) conflict('turn_id_conflict', 'That turn ID was already used for a different message');
      if (existing.status === 'running' || !existing.response?.data) conflict('chat_turn_running', 'That chat turn is already running');
      return { replay: existing.response.data };
    }
    if ((await db.query('SELECT id FROM chat_turns WHERE banker_id = $1 AND status = $2 LIMIT 1', [banker.id, 'running'])).rowCount) conflict('chat_turn_running', 'Another chat turn is still running. Wait or stop it first.');
    const usageDate = effectiveNow.slice(0, 10);
    await db.query('INSERT INTO chat_daily_usage(banker_id, usage_date, turn_count) VALUES ($1, $2::date, 0) ON CONFLICT (banker_id, usage_date) DO NOTHING', [banker.id, usageDate]);
    const used = (await db.query<{ turn_count: number }>('SELECT turn_count FROM chat_daily_usage WHERE banker_id = $1 AND usage_date = $2::date FOR UPDATE', [banker.id, usageDate])).rows[0]!.turn_count;
    if (used >= access.dailyCap) throw new ApiError(429, 'daily_limit_reached', 'You have reached today’s Ask limit. Try again tomorrow.', { date: usageDate, used, limit: access.dailyCap, remaining: 0 });
    await db.query('UPDATE chat_daily_usage SET turn_count = turn_count + 1, updated_at = clock_timestamp() WHERE banker_id = $1 AND usage_date = $2::date', [banker.id, usageDate]);
    await db.query('INSERT INTO chat_turns(banker_id, id, request_hash, status) VALUES ($1, $2, $3, $4)', [banker.id, turnId, requestHash, 'running']);
    const history = await historyForModel(db, banker.id, effectiveNow), context = await buildAssistantContext(db, banker.id, effectiveNow);
    const userMsg = formatMessage((await db.query<MessageRow>(`INSERT INTO chat_messages(id, banker_id, turn_id, role, content, meta, created_at) VALUES ($1,$2,$3,'user',$4,$5::jsonb,clock_timestamp()) RETURNING id, role, content, meta, ${isoTime('created_at')} AS created_at`, [randomUUID(), banker.id, turnId, parsed.message, JSON.stringify({ turn_id: turnId })])).rows[0]!);
    const assistantMsg = formatMessage((await db.query<MessageRow>(`INSERT INTO chat_messages(id, banker_id, turn_id, role, content, meta, created_at) VALUES ($1,$2,$3,'assistant','',$4::jsonb,clock_timestamp()) RETURNING id, role, content, meta, ${isoTime('created_at')} AS created_at`, [randomUUID(), banker.id, turnId, JSON.stringify({ turn_id: turnId, requested_model: CHAT_MODEL, running: true })])).rows[0]!);
    return { replay: null as null, history, context, userMsg, assistantMsg, effectiveNow, usageDate };
  });

  if (reserved.replay) {
    const data = reserved.replay;
    yield { type: 'start', turn_id: turnId, user_message_id: data.user_message.id, message_id: data.message.id, replayed: true };
    if (data.reply) yield { type: 'delta', step: 0, text: data.reply, model: data.model };
    if (data.meta.proposal) yield { type: 'proposal', proposal: data.meta.proposal as ProposalRef };
    const savedErr = data.meta.error as { code: string; message: string; retry_after: string | null; details?: Record<string, unknown> } | undefined;
    if (savedErr) yield { type: 'error', ...savedErr, partial: data.reply };
    yield { type: 'done', ...data, replayed: true };
    return;
  }

  const provider = providerFor(opts), stopKey = `chat-stop:${turnId}`, started = clock(), abort = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, abort.signal]) : abort.signal;
  let reply = '', model: string | null = null, lastStep = 0, proposal: ProposalRef | undefined;
  const modelSteps: ModelStepRecord[] = [];
  let errEvent: Extract<ChatEvent, { type: 'error' }> | undefined, turn: TurnResult | undefined, finalData!: ChatPayload;
  const pollStop = async () => {
    if (signal.aborted) return;
    if ((await pool.query('SELECT 1 FROM chat_turns WHERE banker_id = $1 AND stop_key = $2', [banker.id, stopKey])).rowCount) abort.abort();
  };
  const checkStop = async () => {
    if (signal.aborted) throw new ApiError(409, 'aborted', 'Stopped.');
    await pollStop();
    if (signal.aborted) throw new ApiError(409, 'aborted', 'Stopped.');
  };
  let polling: Promise<void> | undefined;
  const timer = setInterval(() => { if (!polling) polling = pollStop().catch(() => {}).finally(() => { polling = undefined; }); }, opts.stopPollMs ?? DEFAULT_STOP_POLL_MS);
  timer.unref();
  const saveProgress = () => pool.query('UPDATE chat_messages SET content = $3, meta = $4::jsonb WHERE id = $1 AND banker_id = $2', [reserved.assistantMsg.id, banker.id, reply.slice(0, MAX_CONTENT_CHARS), JSON.stringify({ turn_id: turnId, requested_model: CHAT_MODEL, model, model_steps: modelSteps, running: true, ...(proposal ? { proposal } : {}) })]);

  try {
    yield { type: 'start', turn_id: turnId, user_message_id: reserved.userMsg.id, message_id: reserved.assistantMsg.id, replayed: false };
    for await (const event of runAssistantStream({
      message: parsed.message, context: reserved.context, history: reserved.history, provider, signal, checkStop, now: opts.now,
      run: (opName, opInput) => runOp({ pool, bankerId: banker.id, source: 'assistant', now: opts.now ? reserved.effectiveNow : undefined }, opName as never, opInput),
    })) {
      if (event.type === 'delta') { reply += event.text; model = event.model; lastStep = event.step; yield event; }
      else if (event.type === 'step') { modelSteps.push(event.record); await saveProgress(); }
      else if (event.type === 'proposal') { proposal = event.proposal; await saveProgress(); yield event; }
      else if (event.type === 'status') yield event;
      else if (event.type === 'error') errEvent = event;
      else turn = event.result;
    }
  } catch (caught) { errEvent = { type: 'error', ...toTurnError(caught, signal), partial: reply }; }
  finally {
    clearInterval(timer); abort.abort(); await polling;
    if (!turn && !errEvent) errEvent = { type: 'error', code: 'aborted', message: 'Stopped.', retry_after: null, partial: reply };
    if (!turn && lastStep > modelSteps.length) modelSteps.push({ step: lastStep, model, requested_model: CHAT_MODEL, latency_ms: clock() - started, interrupted: true });
    const result = turn ?? { reply, model, model_steps: modelSteps, steps: modelSteps.length, latency_ms: clock() - started, ...tally(modelSteps), provider: provider.name, interrupted: true };
    const storedReply = result.reply.slice(0, MAX_CONTENT_CHARS);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        finalData = await transaction(pool, async db => {
          const turnRow = (await db.query<{ status: string; stop_key: string | null; response: { data?: ChatPayload } | null }>('SELECT status, stop_key, response FROM chat_turns WHERE banker_id = $1 AND id = $2 FOR UPDATE', [banker.id, turnId])).rows[0];
          if (turnRow && turnRow.status !== 'running' && turnRow.response?.data) return turnRow.response.data;
          const wasStopped = Boolean(turnRow?.stop_key) || errEvent?.code === 'aborted';
          const effErr = errEvent ?? (wasStopped ? { type: 'error' as const, code: 'aborted', message: 'Stopped.', retry_after: null, partial: storedReply } : undefined);
          const meta: Record<string, unknown> = {
            turn_id: turnId, steps: result.steps, latency_ms: result.latency_ms, model_latency_ms: result.model_latency_ms, provider: result.provider,
            model: result.model, requested_model: CHAT_MODEL, model_steps: result.model_steps, usage: result.usage, cost_usd: result.cost_usd,
            interrupted: result.interrupted || Boolean(effErr), running: false, ...(proposal ? { proposal } : {}),
            ...(turn?.stopped ? { stopped: turn.stopped, can_continue: turn.stopped !== 'corrections' } : {}),
            ...(effErr ? { error: { code: effErr.code, message: effErr.message, retry_after: effErr.retry_after, ...(effErr.details ? { details: effErr.details } : {}) } } : {}),
          };
          const updatedMsg = (await db.query<MessageRow>(`UPDATE chat_messages SET content = $3, meta = $4::jsonb WHERE id = $1 AND banker_id = $2 RETURNING id, role, content, meta, ${isoTime('created_at')} AS created_at`, [reserved.assistantMsg.id, banker.id, storedReply, JSON.stringify(meta)])).rows[0];
          const payload: ChatPayload = { reply: storedReply, model: result.model, requested_model: CHAT_MODEL, meta, user_message: reserved.userMsg, message: updatedMsg ? formatMessage(updatedMsg) : { ...reserved.assistantMsg, content: storedReply, meta } };
          await db.query('UPDATE chat_turns SET status = $3, response = $4::jsonb, finished_at = clock_timestamp(), updated_at = clock_timestamp() WHERE banker_id = $1 AND id = $2', [banker.id, turnId, wasStopped ? 'stopped' : effErr ? 'error' : 'completed', JSON.stringify({ data: payload })]);
          await db.query('UPDATE chat_daily_usage SET input_tokens = input_tokens + $3, output_tokens = output_tokens + $4, cached_tokens = cached_tokens + $5, updated_at = clock_timestamp() WHERE banker_id = $1 AND usage_date = $2::date', [banker.id, reserved.usageDate, result.usage.input_tokens, result.usage.output_tokens, result.usage.cached_tokens]);
          return payload;
        });
        break;
      } catch {
        if (attempt === 2) {
          const fallbackMeta: Record<string, unknown> = { turn_id: turnId, requested_model: CHAT_MODEL, running: false, interrupted: true, error: { code: 'internal_error', message: 'Failed to save reply', retry_after: null } };
          finalData = { reply: storedReply, model: result.model, requested_model: CHAT_MODEL, meta: fallbackMeta, user_message: reserved.userMsg, message: { ...reserved.assistantMsg, content: storedReply, meta: fallbackMeta } };
        }
      }
    }
  }
  const savedErr = finalData.meta.error as { code: string; message: string; retry_after: string | null; details?: Record<string, unknown> } | undefined;
  if (savedErr) yield { type: 'error', ...savedErr, partial: finalData.reply };
  yield { type: 'done', ...finalData, replayed: false };
}
