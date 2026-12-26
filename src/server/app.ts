import { isIP } from 'node:net';
import { Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { z } from 'zod';
import type { Database } from './db.js';
import type { AppContext, AppEnv } from './context.js';
import { authRoutes, authenticate } from './auth.js';
import { ApiError, notFound } from './errors.js';
import * as v from './validation.js';
import { loadSession, readSnapshot, sessionByShareToken } from './store.js';
import { viewerState } from '../domain/session.js';
import {
  DEFAULT_PAGE_LIMIT, decodePageToken, getOp, isOpName, runOp,
  runPlayersDeleted, runPlayersList, runSessionGet, runSessionsDeleted, runSessionsList,
  type MutationOpName,
} from './ops/index.js';
import { mountChatRoutes, type ChatRuntimeOptions } from './chat/index.js';

type Config = { origin?: string; clientIp?: (c: AppContext) => string; onError?: (error: unknown) => void; chat?: ChatRuntimeOptions };

async function mutateOp<T extends { op_id: string }, K extends MutationOpName>(
  c: AppContext,
  pool: Database,
  name: K,
  schema: z.ZodType<T>,
  mapInput: (input: T) => unknown,
) {
  const body: unknown = await c.req.json();
  const input = schema.parse(body);
  const bankerId = c.get('banker').id;
  const result = await runOp(
    {
      pool, bankerId, source: 'http',
      idempotency: { opId: input.op_id, request: { method: c.req.method, path: c.req.path, body } },
      onServerNow: serverNow => c.header('X-PB-Server-Now', serverNow),
    },
    name,
    mapInput(input),
  );
  return c.json(result);
}

export function createApp(pool: Database, config: Config = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const url = new URL(c.req.url);
      if (process.env.VERCEL === '1') url.protocol = 'https:';
      if (c.req.header('origin') !== (config.origin ?? url.origin)) throw new ApiError(403, 'invalid_origin', 'Request origin is not allowed');
      if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new ApiError(415, 'json_required', 'Send application/json');
    }
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return c.json(
        { error: error.details !== undefined ? { code: error.code, message: error.message, details: error.details } : { code: error.code, message: error.message } },
        error.status,
      );
    }
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: { code: 'invalid_request', message: 'Request validation failed' } }, 400);
    config.onError?.(error);
    return c.json({ error: { code: 'internal_error', message: 'Something went wrong' } }, 500);
  });
  app.notFound(c => c.json({ error: { code: 'not_found', message: 'Record not found' } }, 404));
  const clientIp = config.clientIp ?? ((c: AppContext) => {
    if (process.env.VERCEL === '1') {
      const address = c.req.header('x-vercel-forwarded-for')?.split(',')[0]?.trim();
      return address && isIP(address) ? address : 'unknown';
    }
    try { return getConnInfo(c).remote.address ?? 'unknown'; } catch { return 'unknown'; }
  });
  app.route('/api/auth', authRoutes(pool, clientIp, config.chat));
  app.get('/api/view/:token', async c => {
    const token = c.req.param('token');
    if (!/^[A-Za-z0-9_-]{22}$/.test(token)) notFound();
    const query = v.sinceQuery.parse(c.req.query());
    const result = await readSnapshot(pool, async db => {
      const session = await sessionByShareToken(db, token);
      if (query.since === session.revision) return null;
      return viewerState(await loadSession(db, session.banker_id, session.id, false, session));
    });
    return result ? c.json(result) : c.body(null, 304);
  });
  app.use('/api/*', async (c, next) => { await authenticate(pool, c); await next(); });
  mountChatRoutes(app, pool, config.chat);
  app.post('/api/ops/:op', async c => {
    const opName = c.req.param('op');
    if (!isOpName(opName)) throw new ApiError(404, 'unknown_operation', 'Unknown operation');
    const op = getOp(opName)!;
    const rawBody: unknown = await c.req.json();
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new ApiError(400, 'invalid_request', 'Request validation failed');
    }
    const bankerId = c.get('banker').id;
    if (op.kind === 'mutation' && !op.managesTransaction) {
      const record = rawBody as Record<string, unknown>;
      if (record.op_id !== undefined) {
        const opId = v.opId.parse(record.op_id);
        const { op_id: _, ...input } = record;
        const result = await runOp(
          {
            pool, bankerId, source: 'http',
            idempotency: { opId, request: { method: c.req.method, path: c.req.path, body: rawBody } },
            onServerNow: serverNow => c.header('X-PB-Server-Now', serverNow),
          },
          opName,
          input,
        );
        return c.json(result);
      }
    }
    return c.json(await runOp({ pool, bankerId, source: 'http' }, opName, rawBody));
  });
  app.get('/api/sessions', async c => {
    const query = v.listQuery.parse(c.req.query());
    const bankerId = c.get('banker').id;
    const paged = query.limit !== undefined || query.page_token !== undefined;
    const cursor = query.page_token
      ? decodePageToken('sessions.list', query.page_token, v.cursor)
      : query.before ? v.cursor.parse(query.before.split(',')) : undefined;
    if (paged) {
      const result = await readSnapshot(pool, db => runSessionsList(db, bankerId, {
        q: query.q, status: query.status, limit: query.limit ?? DEFAULT_PAGE_LIMIT, cursor, includeTotal: true,
      }));
      return c.json(result);
    }
    const { sessions, next } = await runSessionsList(pool, bankerId, {
      q: query.q, status: query.status, limit: 30, cursor, includeTotal: false,
    });
    return c.json({ sessions, next });
  });
  app.get('/api/sessions/deleted', async c => {
    const query = v.deletedQuery.parse(c.req.query());
    const bankerId = c.get('banker').id;
    const paged = query.limit !== undefined || query.page_token !== undefined;
    const cursor = query.page_token
      ? decodePageToken('sessions.deleted', query.page_token, v.deletedCursor)
      : query.before ? v.deletedCursor.parse(query.before.split(',')) : undefined;
    if (paged) {
      const result = await readSnapshot(pool, db => runSessionsDeleted(db, bankerId, {
        limit: query.limit ?? DEFAULT_PAGE_LIMIT, cursor, includeTotal: true,
      }));
      return c.json(result);
    }
    const { sessions, next } = await runSessionsDeleted(pool, bankerId, { limit: 30, cursor, includeTotal: false });
    return c.json({ sessions, next });
  });
  app.post('/api/sessions', c => mutateOp(c, pool, 'sessions.create', v.sessionCreate, ({ op_id: _, ...input }) => input));
  app.post('/api/sessions/:id/delete', c => mutateOp(c, pool, 'sessions.delete', v.commandOnly, () => ({ id: c.req.param('id') })));
  app.post('/api/sessions/:id/restore', c => mutateOp(c, pool, 'sessions.restore', v.commandOnly, () => ({ id: c.req.param('id') })));
  app.get('/api/sessions/:id', async c => {
    const id = v.id.parse(c.req.param('id'));
    const query = v.sinceQuery.parse(c.req.query());
    const bankerId = c.get('banker').id;
    if (query.since) {
      const check = await pool.query<{ revision: string }>(
        'SELECT revision::text FROM game_sessions WHERE id = $1 AND banker_id = $2 AND deleted_at IS NULL',
        [id, bankerId],
      );
      if (check.rows[0]?.revision === query.since) return c.body(null, 304);
      const result = await readSnapshot(pool, db => runSessionGet(db, bankerId, id, query.since));
      return result ? c.json(result) : c.body(null, 304);
    }
    return c.json(await runOp({ pool, bankerId, source: 'http' }, 'sessions.get', { id }));
  });
  app.patch('/api/sessions/:id', c => mutateOp(c, pool, 'sessions.update', v.sessionPatch, ({ op_id: _, ...input }) => ({ id: c.req.param('id'), ...input })));
  app.post('/api/sessions/:id/start', c => mutateOp(c, pool, 'sessions.start', v.startTimer, () => ({ id: c.req.param('id') })));
  app.patch('/api/sessions/:id/timing', c => mutateOp(c, pool, 'sessions.timing', v.timingPatch, ({ op_id: _, ...input }) => ({ id: c.req.param('id'), ...input })));
  app.post('/api/sessions/:id/players', c => mutateOp(c, pool, 'seats.add', v.seatPlayer, ({ op_id: _, ...input }) => ({ session_id: c.req.param('id'), ...input })));
  app.post('/api/sessions/:id/players/:player_id/remove', c => mutateOp(c, pool, 'seats.remove', v.commandOnly, () => ({ session_id: c.req.param('id'), player_id: c.req.param('player_id') })));
  app.post('/api/sessions/:id/players/:player_id/restore', c => mutateOp(c, pool, 'seats.restore', v.commandOnly, () => ({ session_id: c.req.param('id'), player_id: c.req.param('player_id') })));
  app.post('/api/sessions/:id/entries', c => mutateOp(c, pool, 'entries.add', v.entryCreate, ({ op_id: _, ...input }) => ({ session_id: c.req.param('id'), ...input })));
  app.post('/api/sessions/:id/entries/:entry_id/undo', c => mutateOp(c, pool, 'entries.undo', v.undoEntry, ({ op_id: _, ...input }) => ({ session_id: c.req.param('id'), entry_id: c.req.param('entry_id'), ...input })));
  app.post('/api/sessions/:id/entries/:entry_id/void', async c => {
    const body: unknown = await c.req.json();
    const input = v.voidEntry.parse(body);
    const { op_id: opId, ...replacement } = input;
    const replacing = replacement.replacement_amount_minor !== undefined || replacement.replacement_method !== undefined || replacement.replacement_occurred_at !== undefined;
    const bankerId = c.get('banker').id;
    const ctx = {
      pool, bankerId, source: 'http' as const,
      idempotency: { opId, request: { method: c.req.method, path: c.req.path, body } },
      onServerNow: (serverNow: string) => c.header('X-PB-Server-Now', serverNow),
    };
    const target = { session_id: c.req.param('id'), entry_id: c.req.param('entry_id') };
    const result = replacing
      ? await runOp(ctx, 'entries.edit', { ...target, ...replacement })
      : await runOp(ctx, 'entries.delete', target);
    return c.json(result);
  });
  app.post('/api/sessions/:id/entries/:entry_id/restore', c => mutateOp(c, pool, 'entries.restore', v.commandOnly, () => ({ session_id: c.req.param('id'), entry_id: c.req.param('entry_id') })));
  app.post('/api/sessions/:id/close', c => mutateOp(c, pool, 'sessions.close', v.closeSession, ({ op_id: _, ...input }) => ({ id: c.req.param('id'), ...input })));
  app.post('/api/sessions/:id/reopen', c => mutateOp(c, pool, 'sessions.reopen', v.reopenSession, ({ op_id: _, ...input }) => ({ id: c.req.param('id'), ...input })));
  app.post('/api/sessions/:id/share', c => mutateOp(c, pool, 'sessions.share', v.shareSession, ({ op_id: _, ...input }) => ({ id: c.req.param('id'), ...input })));
  app.get('/api/suggestions', async c => {
    z.strictObject({}).parse(c.req.query());
    return c.json(await runOp({ pool, bankerId: c.get('banker').id, source: 'http' }, 'suggestions.list', {}));
  });
  app.get('/api/players/:id/report', async c => {
    const query = v.reportQuery.parse(c.req.query());
    return c.json(await runOp({ pool, bankerId: c.get('banker').id, source: 'http' }, 'players.report', { id: c.req.param('id'), ...query }));
  });
  app.get('/api/players', async c => {
    const query = v.searchQuery.parse(c.req.query());
    const bankerId = c.get('banker').id;
    const minimal = query.minimal === '1';
    const outstandingOnly = query.outstanding_only === '1' || query.outstanding_only === 'true';
    const paged = query.limit !== undefined || query.page_token !== undefined || query.outstanding_only !== undefined;
    if (paged) {
      return c.json(await runOp({ pool, bankerId, source: 'http' }, 'players.list', {
        ...(query.q !== undefined ? { q: query.q } : {}),
        ...(minimal ? { minimal: true } : {}),
        ...(outstandingOnly ? { outstanding_only: true } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.page_token !== undefined ? { page_token: query.page_token } : {}),
      }));
    }
    if (minimal) {
      const { players } = await runPlayersList(pool, bankerId, { q: query.q, minimal: true, includeTotal: false });
      return c.json({ players });
    }
    const { players } = await readSnapshot(pool, db => runPlayersList(db, bankerId, { q: query.q, minimal: false, includeTotal: false }));
    return c.json({ players });
  });
  app.post('/api/players', c => mutateOp(c, pool, 'players.create', v.playerCreate, ({ op_id: _, ...input }) => input));
  app.get('/api/players/deleted', async c => {
    const query = v.deletedQuery.parse(c.req.query());
    const bankerId = c.get('banker').id;
    const paged = query.limit !== undefined || query.page_token !== undefined;
    const cursor = query.page_token
      ? decodePageToken('players.deleted', query.page_token, v.deletedCursor)
      : query.before ? v.deletedCursor.parse(query.before.split(',')) : undefined;
    if (paged) {
      const result = await readSnapshot(pool, db => runPlayersDeleted(db, bankerId, {
        limit: query.limit ?? DEFAULT_PAGE_LIMIT, cursor, includeTotal: true,
      }));
      return c.json(result);
    }
    const { players, next } = await runPlayersDeleted(pool, bankerId, { limit: 30, cursor, includeTotal: false });
    return c.json({ players, next });
  });
  app.get('/api/players/:id', async c => c.json(await runOp({ pool, bankerId: c.get('banker').id, source: 'http' }, 'players.get', { id: c.req.param('id') })));
  app.patch('/api/players/:id', c => mutateOp(c, pool, 'players.rename', v.playerCreate, ({ op_id: _, ...input }) => ({ id: c.req.param('id'), ...input })));
  app.post('/api/players/:id/delete', c => mutateOp(c, pool, 'players.delete', v.commandOnly, () => ({ id: c.req.param('id') })));
  app.post('/api/players/:id/restore', c => mutateOp(c, pool, 'players.restore', v.commandOnly, () => ({ id: c.req.param('id') })));
  app.all('/api/*', c => c.json({ error: { code: 'not_found', message: 'Record not found' } }, 404));
  return app;
}
