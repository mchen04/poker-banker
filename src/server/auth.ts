import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { hash, verify, Algorithm } from '@node-rs/argon2';
import { z } from 'zod';
import type { Database, Transaction } from './db.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import type { AppContext, AppEnv, Banker } from './context.js';
import { username, password, loginPassword, login } from './validation.js';
import { loadSession, readSnapshot, sessionRow } from './store.js';
import { readAskAccess, recentChatMessages, type ChatRuntimeOptions } from './chat/service.js';

const lifetime = 180 * 24 * 60 * 60;
const options = { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const dummyHash = hash(randomBytes(32), options);
export const digest = (value: string) => createHash('sha256').update(value).digest();
const credentialsError = () => new ApiError(401, 'invalid_credentials', 'Credentials are invalid');

type AccountRow = Banker & { password_hash: string };
type Throttle = { key: string; failures: number; window_started_at: Date; locked_until: Date | null };

function cookie(c: AppContext, token: string) {
  setCookie(c, 'pb_session', token, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: lifetime });
}
async function startSession(db: Transaction, banker: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query("INSERT INTO auth_sessions(id,banker_id,token_hash,expires_at) VALUES ($1,$2,$3,now() + interval '180 days')", [randomUUID(), banker, digest(token)]);
  return token;
}
async function newCodes(db: Transaction, banker: string) {
  await db.query('DELETE FROM recovery_codes WHERE banker_id = $1', [banker]);
  const codes = Array.from({ length: 10 }, () => randomBytes(16).toString('hex').match(/.{8}/g)!.join('-'));
  for (const code of codes) await db.query('INSERT INTO recovery_codes(id,banker_id,code_hash) VALUES ($1,$2,$3)', [randomUUID(), banker, digest(code)]);
  return codes;
}
async function checkPassword(stored: string | undefined, input: string) {
  const dummy = await dummyHash;
  const valid = await verify(stored ?? dummy, input);
  return !!stored && valid;
}

// Cap inline bootstrap chat history so large conversations fall back to the background fetch instead of slowing Table launch.
const BOOTSTRAP_CHAT_HISTORY_MAX_BYTES = 65_536;

async function accountBootstrap(pool: Database, banker: Banker, requested: string | null | undefined, chat?: ChatRuntimeOptions) {
  const parsed = requested ? z.uuid().safeParse(requested) : null;
  const session = parsed?.success ? parsed.data : null;
  const ask_allowed = readAskAccess(chat?.env ?? process.env, banker.username, Boolean(chat?.provider)).allowed;
  return readSnapshot(pool, async db => {
    const rows = await db.query<{ id: string; name: string; played_on: string; currency: string; status: string; revision: string }>(
      `SELECT id, name, to_char(played_on,'YYYY-MM-DD') AS played_on, currency, status, revision::text FROM game_sessions
       WHERE banker_id = $1 AND deleted_at IS NULL ORDER BY played_on DESC,id DESC LIMIT 30`, [banker.id]);
    const sessions = rows.rows;
    const target = session ?? sessions[0]?.id;
    let initial_session = null;
    if (target) {
      try {
        const row = await sessionRow(db, banker.id, target);
        initial_session = await loadSession(db, banker.id, target, false, row);
      } catch (problem) {
        if (!(problem instanceof ApiError) || problem.status !== 404) throw problem;
      }
    }
    let ask_history: Awaited<ReturnType<typeof recentChatMessages>> | undefined;
    if (ask_allowed) {
      const recent = await recentChatMessages(db, banker.id);
      if (Buffer.byteLength(JSON.stringify(recent)) <= BOOTSTRAP_CHAT_HISTORY_MAX_BYTES) ask_history = recent;
    }
    if (sessions.length === 0) {
      const deleted = await db.query<{ has_deleted: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM game_sessions WHERE banker_id = $1 AND deleted_at IS NOT NULL) AS has_deleted',
        [banker.id],
      );
      return { sessions, initial_session, has_deleted_sessions: deleted.rows[0]!.has_deleted, ask_allowed, ...(ask_history !== undefined ? { ask_history } : {}) };
    }
    return { sessions, initial_session, ask_allowed, ...(ask_history !== undefined ? { ask_history } : {}) };
  });
}

async function guarded<T>(pool: Database, user: string, ip: string, attempt: (db: Transaction, account: AccountRow | undefined) => Promise<T | undefined>): Promise<T> {
  const outcome = await transaction(pool, async db => {
    const keys = [`ip:${ip}`, `username:${user}`].sort();
    const states: Throttle[] = [];
    for (const key of keys) {
      await db.query('INSERT INTO login_throttle(key) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
      const result = await db.query<Throttle>('SELECT * FROM login_throttle WHERE key = $1 FOR UPDATE', [key]);
      states.push(result.rows[0]!);
    }
    const now = Date.now();
    if (states.some(state => state.locked_until && state.locked_until.getTime() > now)) return { error: new ApiError(429, 'auth_locked', 'Try again later') };
    const account = await db.query<AccountRow>('SELECT id,username,password_hash FROM bankers WHERE username = $1 FOR UPDATE', [user]);
    const result = await attempt(db, account.rows[0]);
    if (result !== undefined) {
      await db.query('UPDATE login_throttle SET failures = 0, window_started_at = now(), locked_until = NULL WHERE key = ANY($1::text[])', [keys]);
      return { result };
    }
    let locked = false;
    for (const state of states) {
      const stale = !state.locked_until && now - state.window_started_at.getTime() >= 15 * 60 * 1000;
      const failures = (stale ? 0 : state.failures) + 1;
      const lock = failures % 5 === 0;
      const duration = Math.min(24 * 60, 15 * 2 ** Math.min(7, Math.floor(failures / 5) - 1));
      await db.query(`UPDATE login_throttle SET failures = $2,
        window_started_at = CASE WHEN $3 THEN now() ELSE window_started_at END,
        locked_until = CASE WHEN $4 THEN now() + ($5 * interval '1 minute') ELSE NULL END WHERE key = $1`,
      [state.key, failures, stale || lock || state.locked_until !== null, lock, duration]);
      locked ||= lock;
    }
    return { error: locked ? new ApiError(429, 'auth_locked', 'Try again later') : credentialsError() };
  });
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}

export async function authenticate(pool: Database, c: AppContext): Promise<Banker> {
  const token = getCookie(c, 'pb_session');
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ApiError(401, 'unauthorized', 'Sign in to continue');
  const result = await pool.query<Banker & { needs_slide: boolean }>(`SELECT b.id, b.username,
    (a.expires_at < now() + interval '179 days 23 hours') AS needs_slide
    FROM auth_sessions a JOIN bankers b ON a.banker_id = b.id
    WHERE a.token_hash = $1 AND a.expires_at > now()`, [digest(token)]);
  const found = result.rows[0];
  if (!found) throw new ApiError(401, 'unauthorized', 'Sign in to continue');
  if (found.needs_slide) await pool.query(`UPDATE auth_sessions SET last_seen_at = now(), expires_at = now() + interval '180 days'
    WHERE token_hash = $1 AND expires_at > now()`, [digest(token)]);
  const banker = { id: found.id, username: found.username };
  c.header('X-PB-Banker-ID', banker.id);
  const expectedBanker = c.req.header('X-PB-Expected-Banker-ID');
  if (expectedBanker && expectedBanker !== banker.id) throw new ApiError(409, 'account_changed', 'Account changed. Sign in to check your saved work.');
  c.set('banker', banker);
  return banker;
}

export function authRoutes(pool: Database, ip: (c: AppContext) => string, chat?: ChatRuntimeOptions) {
  const router = new Hono<AppEnv>();
  router.post('/signup', async c => {
    const input = z.strictObject({ username, password }).parse(await c.req.json());
    const passwordHash = await hash(input.password, options);
    const result = await transaction(pool, async db => {
      const banker = { id: randomUUID(), username: input.username };
      const inserted = await db.query('INSERT INTO bankers(id,username,password_hash) VALUES ($1,$2,$3) ON CONFLICT (username) DO NOTHING RETURNING id', [banker.id, banker.username, passwordHash]);
      if (!inserted.rowCount) throw new ApiError(409, 'username_unavailable', 'Choose another username');
      const recovery_codes = await newCodes(db, banker.id);
      const token = await startSession(db, banker.id);
      return { banker, recovery_codes, token };
    });
    cookie(c, result.token);
    return c.json({ banker: result.banker, recovery_codes: result.recovery_codes });
  });
  router.post('/login', async c => {
    const input = login.parse(await c.req.json());
    const result = await guarded(pool, input.username, ip(c), async (db, account) => {
      if (!await checkPassword(account?.password_hash, input.password) || !account) return;
      return { banker: { id: account.id, username: account.username }, token: await startSession(db, account.id) };
    });
    cookie(c, result.token);
    if (!input.bootstrap) return c.json({ banker: result.banker });
    return c.json({ banker: result.banker, ...await accountBootstrap(pool, result.banker, input.session, chat) });
  });
  router.post('/recover', async c => {
    const input = z.strictObject({ username, recovery_code: z.string().min(1).max(100), new_password: password }).parse(await c.req.json());
    const result = await guarded(pool, input.username, ip(c), async (db, account) => {
      const passwordHash = await hash(input.new_password, options);
      if (!account) return;
      const code = await db.query('UPDATE recovery_codes SET used_at = now() WHERE banker_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id', [account.id, digest(input.recovery_code)]);
      if (!code.rowCount) return;
      await db.query('UPDATE bankers SET password_hash = $2, password_changed_at = now() WHERE id = $1', [account.id, passwordHash]);
      await db.query('DELETE FROM auth_sessions WHERE banker_id = $1', [account.id]);
      return { banker: { id: account.id, username: account.username } };
    });
    return c.json(result);
  });
  router.use('*', async (c, next) => { await authenticate(pool, c); await next(); });
  router.get('/me', async c => {
    const banker = c.get('banker');
    if (c.req.query('bootstrap') !== '1') return c.json({ banker });
    return c.json({ banker, ...await accountBootstrap(pool, banker, c.req.query('session'), chat) });
  });
  router.post('/logout', async c => {
    const body = await c.req.text();
    z.strictObject({}).parse(body === '' ? {} : JSON.parse(body));
    await pool.query('DELETE FROM auth_sessions WHERE banker_id = $1 AND token_hash = $2', [c.get('banker').id, digest(getCookie(c, 'pb_session')!)]);
    return c.json({ ok: true });
  });
  router.post('/recovery-codes', async c => {
    const input = z.strictObject({ password: loginPassword }).parse(await c.req.json());
    const result = await guarded(pool, c.get('banker').username, ip(c), async (db, account) => {
      if (!account || !await checkPassword(account.password_hash, input.password)) return;
      return { recovery_codes: await newCodes(db, account.id) };
    });
    return c.json(result);
  });
  router.post('/password', async c => {
    const input = z.strictObject({ current_password: loginPassword, new_password: password }).parse(await c.req.json());
    await guarded(pool, c.get('banker').username, ip(c), async (db, account) => {
      if (!account || !await checkPassword(account.password_hash, input.current_password)) return;
      await db.query('UPDATE bankers SET password_hash = $2, password_changed_at = now() WHERE id = $1', [account.id, await hash(input.new_password, options)]);
      await db.query('DELETE FROM auth_sessions WHERE banker_id = $1 AND token_hash <> $2', [account.id, digest(getCookie(c, 'pb_session')!)]);
      return true;
    });
    return c.json({ ok: true });
  });
  return router;
}
