import { execute } from './processes';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { testDatabase } from './database';

const origin = 'https://poker-banker.example';
let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => { database = await testDatabase(); });
afterAll(async () => { await database?.stop(); });

async function invoke(body: string) {
  const { stdout } = await execute(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import pg from 'pg';
    import { withShutdownDeadline } from './scripts/owned-process.ts';
    const pools = [];
    const Pool = pg.Pool;
    pg.Pool = class extends Pool {
      constructor(...args) { super(...args); pools.push(this); }
    };
    let result;
    try {
      const entry = await import('./api/[...route].ts');
      const response = await entry.POST(new Request('${origin}/api/auth/signup', {
        method: 'POST', headers: { origin: '${origin}', 'content-type': 'application/json' }, body: process.argv[1],
      }));
      const cookie = response.headers.get('set-cookie');
      const body = await response.json();
      const me = response.status === 200 ? await entry.GET(new Request('${origin}/api/auth/me', {
        headers: { cookie: cookie.split(';')[0] },
      })) : undefined;
      result = { methods: Object.keys(entry).sort(), status: response.status, body, cookie,
        me: me ? { status: me.status, body: await me.json() } : null };
    } finally {
      try {
        const results = await Promise.allSettled(pools.map(pool => withShutdownDeadline('Vercel test pool shutdown', () => pool.end())));
        const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (failures.length) throw new AggregateError(failures, 'Vercel test pools failed to close');
      } finally { pg.Pool = Pool; }
    }
    console.log(JSON.stringify({ ...result, poolsEnded: pools.length > 0 && pools.every(pool => pool.ended) }));
    process.exit(0);
  `, body], {
    env: { ...process.env, DATABASE_URL: database.pool.options.connectionString, APP_ORIGIN: origin, VERCEL: '1' },
    timeout: 5000,
  });
  return JSON.parse(stdout) as {
    methods: string[];
    poolsEnded: boolean;
    status: number;
    body: { banker?: { id: string; username: string }; recovery_codes?: string[]; error?: { code: string } };
    cookie: string | null;
    me: { status: number; body: { banker: { id: string; username: string } } } | null;
  };
}

it.each(['{"username":"x","password":"y"}', '{'])('returns validation errors promptly through the real Web Request entry for %s', async body => {
  const result = await invoke(body);
  expect(result.poolsEnded).toBe(true);
  expect(result.status).toBe(400);
  expect(result.body).toEqual({ error: { code: 'invalid_request', message: 'Request validation failed' } });
  expect(result.cookie).toBeNull();
}, 10000);

it('signs up through the real entry and authenticates the returned cookie against disposable PostgreSQL', async () => {
  const username = `vercel-${randomUUID().slice(0, 12)}`;
  const result = await invoke(JSON.stringify({ username, password: randomUUID() }));
  expect(result.poolsEnded).toBe(true);
  expect(result.methods).toEqual(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
  expect(result.status).toBe(200);
  expect(result.body.banker).toMatchObject({ username });
  expect(result.body.recovery_codes).toHaveLength(10);
  expect(result.cookie).toContain('Secure');
  expect(result.cookie).toContain('HttpOnly');
  expect(result.me).toEqual({ status: 200, body: { banker: result.body.banker } });
  const stored = await database.pool.query('SELECT id,username FROM bankers WHERE username = $1', [username]);
  expect(stored.rows).toEqual([result.body.banker]);
}, 10000);

it('routes /api/chat/stream with maxDuration 300 in vercel.json and serves SSE through api/chat/stream.ts', async () => {
  const { readFile } = await import('node:fs/promises');
  const vercel = JSON.parse(await readFile('vercel.json', 'utf8')) as { functions: Record<string, { maxDuration: number }>; routes: { src: string; dest?: string }[] };
  expect(vercel.functions['api/chat/stream.ts']).toEqual({ maxDuration: 300 });
  expect(vercel.functions['api/[...route].ts']).toEqual({ maxDuration: 30 });
  expect(vercel.routes.findIndex(r => r.src === '/api/chat/stream' && r.dest === '/api/chat/stream')).toBeLessThan(vercel.routes.findIndex(r => r.dest === '/api/[...route]'));

  const username = `stream-${randomUUID().slice(0, 12)}`;
  const signup = await invoke(JSON.stringify({ username, password: randomUUID() }));
  const { createServer } = await import('node:http');
  const router = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-model': 'claude-opus-5-6' });
    res.end('data: {"model":"claude-opus-5-6","choices":[{"index":0,"delta":{"content":"Ready."},"finish_reason":null}]}\n\ndata: {"model":"claude-opus-5-6","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => router.listen(0, '127.0.0.1', resolve));
  try {
    const { stdout } = await execute(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import pg from 'pg'; import { withShutdownDeadline } from './scripts/owned-process.ts';
      const pools = [], Pool = pg.Pool; pg.Pool = class extends Pool { constructor(...a) { super(...a); pools.push(this); } };
      let out;
      try {
        const entry = await import('./api/chat/stream.ts');
        const unauth = await entry.POST(new Request('${origin}/api/chat/stream', { method: 'POST', headers: { origin: '${origin}', 'content-type': 'application/json' }, body: '{"message":"hi"}' }));
        const ok = await entry.POST(new Request('${origin}/api/chat/stream', { method: 'POST', headers: { origin: '${origin}', 'content-type': 'application/json', cookie: process.argv[1], 'X-PB-Expected-Banker-ID': process.argv[2] }, body: '{"message":"hi"}' }));
        out = { unauth: unauth.status, status: ok.status, ct: ok.headers.get('content-type'), banker: ok.headers.get('x-pb-banker-id'), body: await ok.text() };
      } finally { try { await Promise.all(pools.map(p => withShutdownDeadline('Vercel stream pool shutdown', () => p.end()))); } finally { pg.Pool = Pool; } }
      console.log(JSON.stringify({ ...out, poolsEnded: pools.length > 0 && pools.every(p => p.ended) })); process.exit(0);
    `, signup.cookie!.split(';')[0]!, signup.body.banker!.id], {
      env: { ...process.env, DATABASE_URL: database.pool.options.connectionString, APP_ORIGIN: origin, VERCEL: '1', ASK_ALLOWED_BANKERS: username, MROUTER_URL: `http://127.0.0.1:${(router.address() as { port: number }).port}`, MROUTER_PASSWORD: randomUUID() },
      timeout: 8000,
    });
    const r = JSON.parse(stdout) as { unauth: number; status: number; ct: string; banker: string; body: string; poolsEnded: boolean };
    expect(r).toMatchObject({ poolsEnded: true, unauth: 401, status: 200, banker: signup.body.banker!.id });
    expect(r.ct).toContain('text/event-stream');
    expect(r.body).toContain('event: start');
    expect(r.body).toContain('event: done');

    const { stdout: unconfOut } = await execute(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import pg from 'pg'; import { withShutdownDeadline } from './scripts/owned-process.ts';
      const pools = [], Pool = pg.Pool; pg.Pool = class extends Pool { constructor(...a) { super(...a); pools.push(this); } };
      let out;
      try {
        const entry = await import('./api/chat/stream.ts');
        const res = await entry.POST(new Request('${origin}/api/chat/stream', { method: 'POST', headers: { origin: '${origin}', 'content-type': 'application/json', cookie: process.argv[1], 'X-PB-Expected-Banker-ID': process.argv[2] }, body: '{"message":"hi"}' }));
        out = { status: res.status, body: await res.json() };
      } finally { try { await Promise.all(pools.map(p => withShutdownDeadline('Vercel stream pool shutdown', () => p.end()))); } finally { pg.Pool = Pool; } }
      console.log(JSON.stringify({ ...out, poolsEnded: pools.length > 0 && pools.every(p => p.ended) })); process.exit(0);
    `, signup.cookie!.split(';')[0]!, signup.body.banker!.id], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: database.pool.options.connectionString, APP_ORIGIN: origin, VERCEL: '1', ASK_ALLOWED_BANKERS: username },
      timeout: 8000,
    });
    expect(JSON.parse(unconfOut)).toMatchObject({ poolsEnded: true, status: 503, body: { error: { code: 'not_configured' } } });
  } finally { await new Promise<void>(resolve => router.close(() => resolve())); }
}, 15000);
