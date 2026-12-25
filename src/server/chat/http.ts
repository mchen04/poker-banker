import { Hono } from 'hono';
import { z } from 'zod';
import { authenticate } from '../auth.js';
import type { AppContext, AppEnv } from '../context.js';
import type { Database } from '../db.js';
import { ApiError } from '../errors.js';
import { toTurnError } from './engine.js';
import { chatClear, chatHistory, chatStatus, chatStop, streamChat, type ChatRuntimeOptions } from './service.js';
import { encodeEvent } from './sse.js';

export type ChatStreamAppConfig = { origin?: string; onError?: (error: unknown) => void; chat?: ChatRuntimeOptions };

export async function handleChatStream(c: AppContext, pool: Database, opts: ChatRuntimeOptions = {}): Promise<Response> {
  const body: unknown = await c.req.json(), banker = c.get('banker'), abort = new AbortController();
  const signal = AbortSignal.any([c.req.raw.signal, abort.signal]);
  const events = streamChat(pool, banker, body, { ...opts, idempotencyKey: c.req.header('idempotency-key') ?? undefined, signal });
  const first = await events.next();
  if (first.done) throw new ApiError(500, 'internal_error', 'Chat ended before it started');
  let disconnected = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = <T extends { type: string }>(event: T) => { if (!disconnected) { try { controller.enqueue(encodeEvent(event)); } catch { disconnected = true; abort.abort(); } } };
      send(first.value);
      try { for await (const event of events) send(event); }
      catch (caught) { send({ type: 'error', ...toTurnError(caught, signal), partial: '' }); }
      finally { if (!disconnected) controller.close(); }
    },
    cancel() { disconnected = true; abort.abort(); },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff', 'x-pb-banker-id': banker.id },
  });
}

export function mountChatRoutes(app: Hono<AppEnv>, pool: Database, opts: ChatRuntimeOptions = {}) {
  app.post('/api/chat/stream', c => handleChatStream(c, pool, opts));
  app.post('/api/chat/stop', async c => c.json(await chatStop(pool, c.get('banker'), await c.req.json(), opts)));
  app.get('/api/chat/history', async c => c.json(await chatHistory(pool, c.get('banker'), c.req.query(), opts)));
  app.post('/api/chat/clear', async c => { const t = await c.req.text(); z.strictObject({}).parse(t === '' ? {} : JSON.parse(t)); return c.json(await chatClear(pool, c.get('banker'), opts)); });
  app.get('/api/chat/status', async c => c.json(await chatStatus(pool, c.get('banker'), opts)));
}

export function createChatStreamApp(pool: Database, config: ChatStreamAppConfig = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store'); c.header('X-Content-Type-Options', 'nosniff');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const url = new URL(c.req.url);
      if (process.env.VERCEL === '1') url.protocol = 'https:';
      if (c.req.header('origin') !== (config.origin ?? url.origin)) throw new ApiError(403, 'invalid_origin', 'Request origin is not allowed');
      if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new ApiError(415, 'json_required', 'Send application/json');
    }
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.details !== undefined ? { code: error.code, message: error.message, details: error.details } : { code: error.code, message: error.message } }, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: { code: 'invalid_request', message: 'Request validation failed' } }, 400);
    config.onError?.(error);
    return c.json({ error: { code: 'internal_error', message: 'Something went wrong' } }, 500);
  });
  app.use('/api/chat/stream', async (c, next) => { await authenticate(pool, c); await next(); });
  app.post('/api/chat/stream', c => handleChatStream(c, pool, config.chat));
  app.all('*', c => c.json({ error: { code: 'not_found', message: 'Record not found' } }, 404));
  return app;
}
