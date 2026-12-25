import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from '../../scripts/migrate.js';
import { viewerState } from '../domain/session.js';
import { createApp } from '../server/app.js';
import { digest } from '../server/auth.js';
import { chatClear, chatHistory, chatStatus, chatStop, readEvents, streamChat, type ChatEvent, type ChatRuntimeOptions } from '../server/chat/index.js';
import type { Banker } from '../server/context.js';
import { createPool, type Database } from '../server/db.js';
import { ApiError } from '../server/errors.js';
import { getOp, runOp, type OpName } from '../server/ops/index.js';
import { fingerprintsEqual } from '../server/ops/proposal-engine.js';
import { loadSession, readSnapshot, sessionByShareToken } from '../server/store.js';
import { CliUsageError, type GlobalFlags } from './args.js';
import type { CliCommandSpec } from './commands.js';

export type StoredSession = { api_url?: string | null; cookie?: string; banker?: Banker };
export type CliIo = {
  stdout: (text: string) => void; stderr: (text: string) => void;
  readStdin: () => Promise<string>; isStdinTty: boolean; env: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch; signal?: AbortSignal; chatOptions?: ChatRuntimeOptions; onSigint?: (handler: () => void) => () => void;
};
export type ResolvedMode =
  | { kind: 'db'; connectionString: string; pool?: Database }
  | { kind: 'http'; baseUrl: string; origin: string; cookie?: string; bankerId?: string };

const LOCAL_AUTH_ORIGIN = 'https://local.poker-banker';
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const sessionFilePath = (global: GlobalFlags, env: Readonly<Record<string, string | undefined>>) =>
  global.sessionFile ?? env.POKER_SESSION_FILE ?? join(homedir(), '.config', 'poker-banker', 'session.json');
const readSessionFile = async (path: string): Promise<StoredSession> => { try { return JSON.parse(await readFile(path, 'utf8')) as StoredSession; } catch { return {}; } };
async function writeSessionFile(path: string, data: StoredSession) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}
const cookiePair = (header: string | null) => header?.split(';')[0]?.trim() || undefined;
const cookieToken = (header: string | undefined) => header?.split(';').map(s => s.trim()).find(s => s.startsWith('pb_session='))?.slice('pb_session='.length);
const getPool = (mode: Extract<ResolvedMode, { kind: 'db' }>): Database => (mode.pool ??= createPool(mode.connectionString, 5));

export async function resolveMode(cmd: CliCommandSpec, global: GlobalFlags, env: Readonly<Record<string, string | undefined>>): Promise<ResolvedMode> {
  if (global.db && global.apiUrl) throw new CliUsageError('Pass either --db or --api-url, not both.');
  const stored = await readSessionFile(sessionFilePath(global, env));
  if (cmd.source === 'db') {
    if (global.apiUrl) throw new CliUsageError(`"${cmd.id}" requires direct Postgres access via --db or DATABASE_URL.`);
    const conn = global.db ?? env.POKER_DB ?? env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL;
    if (!conn) throw new CliUsageError('Provide --db <postgres-url> or set DATABASE_URL.');
    return { kind: 'db', connectionString: conn };
  }
  const apiUrl = global.apiUrl ?? (!global.db ? env.POKER_API_URL ?? stored.api_url ?? undefined : undefined);
  if (apiUrl) {
    let parsed: URL;
    try { parsed = new URL(apiUrl); } catch { throw new CliUsageError(`Invalid --api-url: ${apiUrl}`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new CliUsageError('--api-url must use http:// or https://');
    return { kind: 'http', baseUrl: parsed.toString().replace(/\/+$/, ''), origin: parsed.origin, cookie: global.cookie ?? stored.cookie, bankerId: global.bankerId ?? stored.banker?.id };
  }
  const conn = global.db ?? env.POKER_DB ?? env.DATABASE_URL;
  if (conn) return { kind: 'db', connectionString: conn };
  throw new CliUsageError('Provide --db <postgres-url>, --api-url <url>, or sign in with "poker auth login --api-url <url>".');
}

async function resolveLocalBanker(mode: Extract<ResolvedMode, { kind: 'db' }>, global: GlobalFlags, env: Readonly<Record<string, string | undefined>>): Promise<Banker> {
  const pool = getPool(mode), hint = global.banker ?? env.POKER_BANKER;
  if (hint) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hint);
    const res = await pool.query<Banker>(isUuid ? 'SELECT id, username FROM bankers WHERE id = $1' : 'SELECT id, username FROM bankers WHERE username = $1', [isUuid ? hint : hint.toLowerCase()]);
    if (!res.rows[0]) throw new ApiError(404, 'not_found', `Banker "${hint}" not found`);
    return res.rows[0];
  }
  const token = cookieToken(global.cookie ?? (await readSessionFile(sessionFilePath(global, env))).cookie);
  if (token) {
    const res = await pool.query<Banker>('SELECT b.id, b.username FROM auth_sessions a JOIN bankers b ON a.banker_id = b.id WHERE a.token_hash = $1 AND a.expires_at > now()', [digest(token)]);
    if (res.rows[0]) return res.rows[0];
  }
  throw new CliUsageError('In --db mode, pass --banker <username|uuid> (or POKER_BANKER) or sign in first with "poker auth login --db <url>".');
}

export async function httpCall(
  mode: Extract<ResolvedMode, { kind: 'http' }>, path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown; auth?: boolean; signal?: AbortSignal; headers?: Record<string, string> },
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ status: number; headers: Headers; body: unknown; raw?: Response }> {
  const method = options.method ?? 'GET', headers: Record<string, string> = { ...options.headers };
  if (method !== 'GET') { headers.origin = mode.origin; headers['content-type'] = 'application/json'; }
  if (options.auth !== false) { if (mode.cookie) headers.cookie = mode.cookie; if (mode.bankerId) headers['X-PB-Expected-Banker-ID'] = mode.bankerId; }
  const res = await fetchImpl(`${mode.baseUrl}${path}`, { method, headers, redirect: 'manual', signal: options.signal, body: options.body !== undefined ? JSON.stringify(options.body) : undefined });
  // Never follow redirects so session cookies and credentials cannot be forwarded across origins.
  if (res.status >= 300 && res.status < 400 && res.status !== 304) throw new ApiError(502, 'redirect_blocked', `Refused HTTP redirect (${res.status}) from ${path}`);
  if (res.status === 304) return { status: 304, headers: res.headers, body: null };
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) return { status: res.status, headers: res.headers, body: null, raw: res };
  const text = await res.text();
  let parsed: unknown = null;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; } }
  if (!res.ok) {
    const err = (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)?.error;
    throw new ApiError((res.status >= 400 && res.status <= 503 ? res.status : 500) as ApiError['status'], err?.code ?? 'http_error', err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

export async function lookupSessionCurrency(mode: ResolvedMode, sessionId: string, global: GlobalFlags, io: CliIo): Promise<string> {
  if (mode.kind === 'db') return (await runOp({ pool: getPool(mode), bankerId: (await resolveLocalBanker(mode, global, io.env)).id, source: 'cli' }, 'sessions.get', { id: sessionId })).session.currency;
  return ((await httpCall(mode, '/api/ops/sessions.get', { method: 'POST', body: { id: sessionId } }, io.fetch)).body as { session: { currency: string } }).session.currency;
}

export async function executeOpCommand(mode: ResolvedMode, opName: OpName, input: Record<string, unknown>, global: GlobalFlags, io: CliIo): Promise<unknown> {
  const op = getOp(opName)!;
  if (mode.kind === 'http') {
    if (global.dryRun && op.kind === 'mutation' && opName !== 'proposals.undo') {
      return { dry_run: true, mode: 'http', op: opName, method: 'POST', path: `/api/ops/${opName}`, input: op.input.parse(input) };
    }
    const payload = op.kind === 'mutation' && !op.managesTransaction && input.op_id === undefined ? { op_id: randomUUID(), ...input } : input;
    return (await httpCall(mode, `/api/ops/${opName}`, { method: 'POST', body: payload }, io.fetch)).body;
  }
  const pool = getPool(mode), banker = await resolveLocalBanker(mode, global, io.env);
  if (global.dryRun && op.kind === 'mutation') {
    if (opName === 'proposals.undo') return runOp({ pool, bankerId: banker.id, source: 'cli' }, 'proposals.undo', { ...input, dry_run: true } as never);
    if (opName === 'proposals.approve') {
      const parsed = op.input.parse(input) as { id: string; fingerprint: string; op_id: string };
      const shown = await runOp({ pool, bankerId: banker.id, source: 'cli' }, 'proposals.show', { id: parsed.id });
      if (shown.proposal.status !== 'waiting') throw new ApiError(409, 'proposal_not_waiting', `Proposal is ${shown.proposal.status}`);
      if (!fingerprintsEqual(parsed.fingerprint, shown.proposal.fingerprint)) throw new ApiError(409, 'fingerprint_mismatch', 'Proposal fingerprint does not match');
      if (shown.proposal.is_expired) throw new ApiError(409, 'proposal_expired', 'Proposal has expired');
      return { dry_run: true, mode: 'db', op: opName, input: parsed, proposal: shown.proposal };
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await runOp({ pool, db: client, bankerId: banker.id, source: 'cli' }, opName, input);
      await client.query('ROLLBACK');
      return { dry_run: true, mode: 'db', op: opName, input, result };
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; }
    finally { client.release(); }
  }
  return runOp({ pool, bankerId: banker.id, source: 'cli' }, opName, input);
}

export async function executeAskCommand(mode: ResolvedMode, subcommand: string, input: Record<string, unknown>, global: GlobalFlags, io: CliIo): Promise<{ result: unknown; streamed?: boolean; interrupted?: boolean; failed?: boolean }> {
  if (subcommand === 'send') {
    const turnId = (typeof input.turn_id === 'string' ? input.turn_id : randomUUID()).toLowerCase(), message = String(input.message);
    if (global.dryRun) return { result: { dry_run: true, command: 'ask send', message, turn_id: turnId } };
    const abort = new AbortController();
    let stopSent = false, interrupted = false, stopPromise: Promise<unknown> | undefined, forceTimer: ReturnType<typeof setTimeout> | undefined;
    const requestStop = () => {
      interrupted = true;
      if (!stopSent) {
        stopSent = true;
        stopPromise = (mode.kind === 'db'
          ? resolveLocalBanker(mode, global, io.env).then(b => chatStop(getPool(mode), b, { turn_id: turnId }, { env: io.env, ...io.chatOptions }))
          : httpCall(mode, '/api/chat/stop', { method: 'POST', body: { turn_id: turnId } }, io.fetch)).catch(() => {});
        forceTimer = setTimeout(() => abort.abort(), 5000);
        forceTimer.unref();
      } else abort.abort();
    };
    io.signal?.addEventListener('abort', requestStop, { once: true });
    const removeSigint = io.onSigint ? io.onSigint(requestStop) : (() => { process.on('SIGINT', requestStop); return () => process.off('SIGINT', requestStop); })();
    let doneEvent: Extract<ChatEvent, { type: 'done' }> | undefined, errEvent: Extract<ChatEvent, { type: 'error' }> | undefined, wroteDelta = false;
    const handleEvent = (event: ChatEvent) => {
      if (global.streamJson) io.stdout(`${JSON.stringify(event)}\n`);
      else if (!global.json) {
        if (event.type === 'delta') { io.stdout(event.text); wroteDelta = true; }
        else if (event.type === 'status') io.stderr(`[status] ${event.text}\n`);
        else if (event.type === 'proposal') { if (wroteDelta) { io.stdout('\n'); wroteDelta = false; } const ans = event.proposal.answer ? `\n${event.proposal.answer}\n` : ''; io.stdout(`${ans}\nProposal ${event.proposal.id}: ${event.proposal.title}\nFingerprint: ${event.proposal.fingerprint}\n`); }
        else if (event.type === 'error') { if (wroteDelta) { io.stdout('\n'); wroteDelta = false; } io.stderr(`[${event.code}] ${event.message}\n`); }
      }
      if (event.type === 'done') doneEvent = event;
      if (event.type === 'error') errEvent = event;
    };
    try {
      if (mode.kind === 'db') {
        const banker = await resolveLocalBanker(mode, global, io.env);
        for await (const event of streamChat(getPool(mode), banker, { message, turn_id: turnId }, { env: io.env, ...io.chatOptions, signal: abort.signal })) handleEvent(event);
      } else {
        const res = await httpCall(mode, '/api/chat/stream', { method: 'POST', body: { message, turn_id: turnId }, signal: abort.signal, headers: { 'idempotency-key': turnId } }, io.fetch);
        if (!res.raw?.body) throw new ApiError(500, 'invalid_stream', 'Expected SSE response from /api/chat/stream');
        for await (const frame of readEvents(res.raw.body)) handleEvent(JSON.parse(frame.data) as ChatEvent);
      }
    } catch (error) { if (!interrupted) throw error; }
    finally { if (forceTimer) clearTimeout(forceTimer); removeSigint(); io.signal?.removeEventListener('abort', requestStop); await stopPromise; }
    if (!global.json && !global.streamJson && wroteDelta) io.stdout('\n');
    return { result: doneEvent ?? (errEvent ? { error: errEvent, turn_id: turnId } : { turn_id: turnId, stopped: interrupted }), streamed: !global.json, interrupted, failed: Boolean(errEvent) && !interrupted };
  }
  if (global.dryRun && (subcommand === 'stop' || subcommand === 'clear')) return { result: { dry_run: true, command: `ask ${subcommand}`, input } };
  if (mode.kind === 'db') {
    const banker = await resolveLocalBanker(mode, global, io.env), pool = getPool(mode), opts: ChatRuntimeOptions = { env: io.env, ...io.chatOptions };
    if (subcommand === 'stop') return { result: await chatStop(pool, banker, { turn_id: input.turn_id }, opts) };
    if (subcommand === 'history') return { result: await chatHistory(pool, banker, { ...(input.limit !== undefined ? { limit: String(input.limit) } : {}), ...(typeof input.page_token === 'string' ? { page_token: input.page_token } : {}) }, opts) };
    if (subcommand === 'clear') return { result: await chatClear(pool, banker, opts) };
    if (subcommand === 'status') return { result: await chatStatus(pool, banker, opts) };
  } else {
    if (subcommand === 'stop') return { result: (await httpCall(mode, '/api/chat/stop', { method: 'POST', body: { turn_id: input.turn_id } }, io.fetch)).body };
    if (subcommand === 'history') {
      const qs = new URLSearchParams({ ...(input.limit !== undefined ? { limit: String(input.limit) } : {}), ...(typeof input.page_token === 'string' ? { page_token: input.page_token } : {}) }).toString();
      return { result: (await httpCall(mode, `/api/chat/history${qs ? `?${qs}` : ''}`, { method: 'GET' }, io.fetch)).body };
    }
    if (subcommand === 'clear') return { result: (await httpCall(mode, '/api/chat/clear', { method: 'POST', body: {} }, io.fetch)).body };
    if (subcommand === 'status') return { result: (await httpCall(mode, '/api/chat/status', { method: 'GET' }, io.fetch)).body };
  }
  throw new CliUsageError(`Unknown ask subcommand: ${subcommand}`);
}

export async function executeAuthCommand(mode: ResolvedMode, subcommand: string, input: Record<string, unknown>, global: GlobalFlags, io: CliIo): Promise<unknown> {
  const sessPath = sessionFilePath(global, io.env);
  if (global.dryRun && subcommand !== 'status') return { dry_run: true, command: `auth ${subcommand}`, mode: mode.kind, input: typeof input.username === 'string' ? { username: input.username } : {} };
  const routes: Record<string, { method: 'GET' | 'POST'; path: string; auth: boolean }> = {
    signup: { method: 'POST', path: '/api/auth/signup', auth: false }, login: { method: 'POST', path: '/api/auth/login', auth: false },
    logout: { method: 'POST', path: '/api/auth/logout', auth: true }, status: { method: 'GET', path: `/api/auth/me${input.bootstrap ? '?bootstrap=1' : ''}`, auth: true },
    recover: { method: 'POST', path: '/api/auth/recover', auth: false }, password: { method: 'POST', path: '/api/auth/password', auth: true },
    'recovery-codes': { method: 'POST', path: '/api/auth/recovery-codes', auth: true },
  };
  const route = routes[subcommand];
  if (!route) throw new CliUsageError(`Unknown auth subcommand: ${subcommand}`);
  const saveOrClear = async (setCookie: string | null, body: unknown, apiUrl: string | null) => {
    if (subcommand === 'signup' || subcommand === 'login') {
      const cookie = cookiePair(setCookie), banker = (body as { banker?: Banker })?.banker;
      if (cookie && banker) await writeSessionFile(sessPath, { api_url: apiUrl, cookie, banker });
    } else if (subcommand === 'logout') await rm(sessPath, { force: true });
  };
  if (mode.kind === 'http') {
    const res = await httpCall(mode, route.path, { method: route.method, body: route.method === 'POST' ? input : undefined, auth: route.auth }, io.fetch);
    await saveOrClear(res.headers.get('set-cookie'), res.body, mode.baseUrl);
    return res.body;
  }
  if (subcommand === 'status' && (global.banker ?? io.env.POKER_BANKER) && !input.bootstrap) return { banker: await resolveLocalBanker(mode, global, io.env) };
  const stored = await readSessionFile(sessPath), app = createApp(getPool(mode), { origin: LOCAL_AUTH_ORIGIN, clientIp: () => '127.0.0.1' });
  const headers: Record<string, string> = route.method === 'POST' ? { origin: LOCAL_AUTH_ORIGIN, 'content-type': 'application/json' } : {};
  if (route.auth) {
    const cookie = global.cookie ?? stored.cookie, bid = global.bankerId ?? stored.banker?.id;
    if (cookie) headers.cookie = cookie;
    if (bid) headers['X-PB-Expected-Banker-ID'] = bid;
  }
  const res = await app.request(`${LOCAL_AUTH_ORIGIN}${route.path}`, { method: route.method, headers, body: route.method === 'POST' ? JSON.stringify(input) : undefined });
  const body = await res.json() as Record<string, unknown>;
  if (!res.ok) {
    const err = body.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined;
    throw new ApiError(res.status as ApiError['status'], err?.code ?? 'auth_error', err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  await saveOrClear(res.headers.get('set-cookie'), body, null);
  return body;
}

export async function executeViewerCommand(mode: ResolvedMode, input: Record<string, unknown>, io: CliIo): Promise<unknown> {
  const token = String(input.token), since = typeof input.since === 'string' ? input.since : undefined;
  if (mode.kind === 'http') {
    const res = await httpCall(mode, `/api/view/${encodeURIComponent(token)}${since ? `?since=${encodeURIComponent(since)}` : ''}`, { method: 'GET', auth: false }, io.fetch);
    return res.status === 304 ? { unchanged: true, since } : res.body;
  }
  if (!/^[A-Za-z0-9_-]{22}$/.test(token)) throw new ApiError(404, 'not_found', 'Record not found');
  const result = await readSnapshot(getPool(mode), async db => {
    const s = await sessionByShareToken(db, token);
    return since === s.revision ? null : viewerState(await loadSession(db, s.banker_id, s.id, false, s));
  });
  return result ?? { unchanged: true, since };
}

export async function executeDbCommand(mode: Extract<ResolvedMode, { kind: 'db' }>, subcommand: string, global: GlobalFlags): Promise<unknown> {
  const pool = getPool(mode), files = (await readdir(MIGRATIONS_DIR)).filter(f => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const hasTable = (await pool.query<{ present: boolean }>("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present")).rows[0]?.present ?? false;
  const applied = hasTable ? (await pool.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version) : [];
  const appliedSet = new Set(applied), pending = files.filter(f => !appliedSet.has(f));
  if (subcommand === 'status') return { applied, pending, total_migrations: files.length, up_to_date: pending.length === 0 };
  if (subcommand === 'migrate') {
    if (global.dryRun) return { dry_run: true, applied, pending, would_apply: pending };
    await migrate(pool, MIGRATIONS_DIR);
    return { applied_now: pending, total_applied: files.length };
  }
  throw new CliUsageError(`Unknown db subcommand: ${subcommand}`);
}
