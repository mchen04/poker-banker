import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeOwnedServer } from '../scripts/close-server';
import { runCli } from '../src/cli/index';
import type { CliIo } from '../src/cli/transport';
import { createApp } from '../src/server/app';
import { createRouterState } from '../src/server/chat/index';
import { testDatabase } from './database';

const execFileAsync = promisify(execFile);
type FakeReply = { delayMs?: number; chunks?: string[]; calls?: { id: string; name: string; args: Record<string, unknown> }[] };

let database: Awaited<ReturnType<typeof testDatabase>>;
let dbUrl = '', apiUrl = '', routerUrl = '', redirectUrl = '', tempDir = '';
let routerServer: ReturnType<typeof createServer>, redirectServer: ReturnType<typeof createServer>, apiServer: ReturnType<typeof serve>;
let redirectHits = 0;
let routerHandler: (body: { messages: { role: string }[] }) => FakeReply | Promise<FakeReply> = () => ({ chunks: ['Hello ', 'from Ask.'] });

async function cli(argv: string[], opts: Partial<CliIo> & { stdin?: string } = {}) {
  let out = '', err = '';
  const { stdin, ...rest } = opts;
  const code = await runCli(argv, {
    stdout: s => { out += s; }, stderr: s => { err += s; },
    readStdin: async () => stdin ?? '', isStdinTty: stdin === undefined,
    env: { ...process.env, ...(rest.env ?? {}) }, ...rest,
  });
  return { code, out, err, json: () => JSON.parse(out) as Record<string, any> };
}

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'poker-cli-'));
  database = await testDatabase();
  dbUrl = (database.pool.options as { connectionString?: string }).connectionString!;

  routerServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const raw = await new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'automatic' }] })); return; }
    const reply = await routerHandler(raw ? JSON.parse(raw) : { messages: [] });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-model': 'claude-opus-5-6' });
    for (const chunk of reply.chunks ?? []) {
      if (reply.delayMs) await new Promise(r => setTimeout(r, reply.delayMs));
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ model: 'claude-opus-5-6', choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`);
    }
    if (reply.calls?.length) {
      res.write(`data: ${JSON.stringify({ model: 'claude-opus-5-6', choices: [{ index: 0, delta: { tool_calls: reply.calls.map((c, index) => ({ index, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, finish_reason: 'tool_calls' }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ model: 'claude-opus-5-6', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } })}\n\ndata: [DONE]\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => routerServer.listen(0, '127.0.0.1', resolve));
  routerUrl = `http://127.0.0.1:${(routerServer.address() as { port: number }).port}`;

  redirectServer = createServer((req, res) => {
    if (req.url === '/target') { redirectHits++; res.writeHead(200); res.end('{"leaked":true}'); return; }
    res.writeHead(302, { location: `${redirectUrl}/target` }); res.end();
  });
  await new Promise<void>(resolve => redirectServer.listen(0, '127.0.0.1', resolve));
  redirectUrl = `http://127.0.0.1:${(redirectServer.address() as { port: number }).port}`;

  const chatEnv = { ASK_ENABLED: 'true', ASK_ALLOWED_BANKERS: 'local-banker,http-banker', ASK_DAILY_CAP: '50', MROUTER_URL: routerUrl, MROUTER_PASSWORD: 'FAKE-cli-test-password' };
  const app = createApp(database.pool, { chat: { env: chatEnv, routerState: createRouterState(), stopPollMs: 25, log: () => {} } });
  await new Promise<void>(resolve => { apiServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, info => { apiUrl = `http://127.0.0.1:${info.port}`; resolve(); }); });
});

afterAll(async () => {
  await Promise.all([
    apiServer ? closeOwnedServer(apiServer) : undefined, routerServer ? closeOwnedServer(routerServer) : undefined,
    redirectServer ? closeOwnedServer(redirectServer) : undefined, tempDir ? rm(tempDir, { recursive: true, force: true }) : undefined,
  ]);
  await database?.stop();
});

// Intent (POB-32): verify all 10 CLI groups, currency parsing, proposals, ask streaming/stop, and --dry-run in local --db mode.
describe('poker CLI local --db mode', () => {
  it('covers db, auth, players, sessions, seats, entries, suggestions, viewer, parseMoney, proposals, ask stream/stop, and dry-run', async () => {
    await database.pool.query('CREATE DATABASE cli_migrate_test');
    const freshDbUrl = dbUrl.replace(/\/postgres$/, '/cli_migrate_test');
    try {
      expect((await cli(['db', 'status', '--db', freshDbUrl, '--json'])).json()).toMatchObject({ up_to_date: false, applied: [] });
      const dryMig = await cli(['db', 'migrate', '--db', freshDbUrl, '--dry-run', '--json']);
      expect(dryMig.json().dry_run).toBe(true);
      expect(dryMig.json().would_apply.length).toBeGreaterThanOrEqual(6);
      expect((await cli(['db', 'status', '--db', freshDbUrl, '--json'])).json().applied).toEqual([]);
      expect((await cli(['db', 'migrate', '--db', freshDbUrl, '--json'])).json().applied_now.length).toBeGreaterThanOrEqual(6);
      expect((await cli(['db', 'status', '--db', freshDbUrl, '--json'])).json()).toMatchObject({ up_to_date: true, pending: [] });
    } finally { await database.pool.query('DROP DATABASE IF EXISTS cli_migrate_test'); }

    const sessFile = join(tempDir, 'local-session.json');
    const chatEnv = { ASK_ENABLED: 'true', ASK_ALLOWED_BANKERS: 'local-banker', ASK_DAILY_CAP: '50', MROUTER_URL: routerUrl, MROUTER_PASSWORD: 'FAKE-cli-test-password' };
    const localChat = { env: chatEnv, routerState: createRouterState(), stopPollMs: 25, log: () => {} };
    const run = (args: string[], extra: Partial<CliIo> & { stdin?: string } = {}) =>
      cli(['--db', dbUrl, '--session-file', sessFile, '--json', ...args], { env: chatEnv, chatOptions: localChat, ...extra });

    const pw1 = 'BankerPass1234!', pw2 = 'BankerPass5678!', pw3 = 'BankerPass9012!';
    const signup = await run(['auth', 'signup', '--username', 'local-banker', '--password-stdin'], { stdin: `${pw1}\n` });
    expect(signup.code, signup.err).toBe(0);
    const { banker, recovery_codes: codes1 } = signup.json();
    expect(codes1).toHaveLength(10);
    expect((await stat(sessFile)).mode & 0o777).toBe(0o600);
    expect((await run(['auth', 'status'])).json().banker.id).toBe(banker.id);
    const regen = await run(['auth', 'recovery-codes', '--password', pw1]);
    expect(regen.json().recovery_codes).toHaveLength(10);
    expect((await run(['auth', 'password', '--current-password', pw1, '--new-password', pw2])).json()).toEqual({ ok: true });
    expect((await run(['auth', 'logout'])).json()).toEqual({ ok: true });
    expect((await run(['auth', 'recover', '--username', 'local-banker', '--recovery-code', regen.json().recovery_codes[0], '--new-password', pw3])).code).toBe(0);
    expect((await run(['auth', 'login', '--username', 'local-banker', '--password', pw3])).code).toBe(0);

    const maya = (await run(['players', 'create', '--display-name', 'Maya'])).json().player;
    expect((await run(['players', 'rename', maya.id, '--display-name', 'Maya K'])).json().player.display_name).toBe('Maya K');
    expect((await run(['players', 'list', '--q', 'Maya'])).json().players).toHaveLength(1);
    const tmpP = (await run(['players', 'create', '--display-name', 'Temp'])).json().player;
    expect((await run(['players', 'delete', tmpP.id])).code).toBe(0);
    expect((await run(['players', 'deleted'])).json().players[0].id).toBe(tmpP.id);
    expect((await run(['players', 'restore', tmpP.id])).code).toBe(0);
    expect((await run(['sessions', 'create', '--name', 'Bad', '--played-on', '2026-11-10', '--currency', 'JPY', '--big-blind', '2.50'])).code).toBe(2);

    const created = await run(['sessions', 'create', '--name', 'Friday Night', '--played-on', '2026-11-10', '--currency', 'USD', '--location', 'Mikes', '--game', 'NLH', '--big-blind', '$2']);
    expect(created.code, created.err).toBe(0);
    const sid = created.json().session.id;
    expect(created.json().session.big_blind_minor).toBe('200');
    expect((await run(['sessions', 'list', '--status', 'open'])).json().sessions[0].id).toBe(sid);
    expect((await run(['sessions', 'update', sid, '--big-blind', '5.00'])).json().session.big_blind_minor).toBe('500');
    expect((await run(['suggestions'])).json()).toEqual({ locations: ['Mikes'], games: ['NLH'] });
    expect((await run(['sessions', 'start', sid])).json().session.started_at).not.toBeNull();
    expect((await run(['sessions', 'timing', sid, '--started-at', '2026-11-10T18:00:00Z', '--ended-at', 'null'])).code).toBe(0);
    const token = (await run(['sessions', 'share', sid, '--action', 'enable'])).json().session.share_token as string;
    const viewed = await run(['viewer', 'get', token]);
    expect(viewed.code, viewed.err).toBe(0);
    expect(viewed.json().session.name).toBe('Friday Night');
    expect((await run(['viewer', 'get', token, '--since', viewed.json().revision])).json()).toEqual({ unchanged: true, since: viewed.json().revision });
    // Regression: base64url share tokens starting with "-" or "--" must parse as positional <token>, not unknown options.
    await database.pool.query('UPDATE game_sessions SET share_token = $2 WHERE id = $1', [sid, '--Abcdef0123456789_-ab']);
    expect((await run(['viewer', 'get', '--Abcdef0123456789_-ab'])).json().session.id).toBe(sid);
    await database.pool.query('UPDATE game_sessions SET share_token = $2 WHERE id = $1', [sid, '-Abcdef0123456789_-abc']);
    expect((await run(['viewer', 'get', '-Abcdef0123456789_-abc'])).json().session.id).toBe(sid);
    await database.pool.query('UPDATE game_sessions SET share_token = $2 WHERE id = $1', [sid, token]);

    expect((await run(['seats', 'add', sid, '--player-id', maya.id])).code).toBe(0);
    const leoId = (await run(['seats', 'add', sid, '--new-player-name', 'Leo'])).json().players.find((p: { display_name: string }) => p.display_name === 'Leo').id;
    expect((await run(['seats', 'remove', sid, leoId])).code).toBe(0);
    expect((await run(['seats', 'restore', sid, leoId])).code).toBe(0);

    expect((await run(['entries', 'add', sid, '--player-id', maya.id, '--kind', 'buy_in', '--amount', '$100', '--method', 'venmo', '--occurred-at', '2026-11-10T18:10:00Z'])).code).toBe(0);
    expect((await run(['entries', 'add', sid, '--player-id', leoId, '--kind', 'buy_in', '--amount', '100.00', '--unpaid', '--occurred-at', '2026-11-10T18:15:00Z'])).code).toBe(0);
    const expRes = (await run(['entries', 'add', sid, '--player-id', leoId, '--kind', 'expense', '--amount', '$15', '--note', 'Pizza'])).json();
    expect((await run(['entries', 'undo', sid, expRes.entries.find((e: { kind: string }) => e.kind === 'expense').id, '--expected-revision', expRes.revision])).code).toBe(0);
    const listed = (await run(['entries', 'list', sid, '--kind', 'buy_in', '--live', 'true'])).json();
    expect(listed.total).toBe(2);
    expect((await run(['entries', 'edit', sid, listed.entries.find((e: { player_id: string }) => e.player_id === leoId).id, '--replacement-amount', '$120'])).code).toBe(0);
    const payEntry = (await run(['entries', 'add', sid, '--player-id', leoId, '--kind', 'payment_in', '--amount', '20', '--method', 'cash'])).json().entries.find((e: { kind: string; player_id: string }) => e.kind === 'payment_in' && e.player_id === leoId);
    expect((await run(['entries', 'delete', sid, payEntry.id])).code).toBe(0);
    expect((await run(['entries', 'restore', sid, payEntry.id])).code).toBe(0);

    expect((await run(['entries', 'add', sid, '--player-id', maya.id, '--kind', 'cash_out', '--amount', '$200', '--occurred-at', '2026-11-10T20:00:00Z'])).code).toBe(0);
    const zeroOut = (await run(['entries', 'add', sid, '--player-id', leoId, '--kind', 'cash_out', '--amount', '0', '--occurred-at', '2026-11-10T20:00:00Z'])).json();
    const closed = await run(['sessions', 'close', sid, '--expected-revision', zeroOut.revision, '--accept-discrepancy', '-$20']);
    expect(closed.json().session).toMatchObject({ status: 'closed', closed_balanced: false });
    expect((await run(['players', 'get', maya.id])).json().player.id).toBe(maya.id);
    expect((await run(['players', 'report', maya.id, '--group', 'location'])).json().groups[0].key).toBe('Mikes');
    expect((await run(['sessions', 'reopen', sid, '--reason', 'Review'])).json().session.status).toBe('open');
    expect((await run(['sessions', 'delete', sid])).code).toBe(0);
    expect((await run(['sessions', 'deleted'])).json().sessions[0].id).toBe(sid);
    expect((await run(['sessions', 'restore', sid])).code).toBe(0);

    const stepFile = join(tempDir, 'proposal.json');
    await writeFile(stepFile, JSON.stringify({ title: 'Create Sunday', steps: [{ name: 'g', op: 'sessions.create', input: { name: 'Sunday', played_on: '2026-11-15', currency: 'USD' } }, { op: 'seats.add', input: { session_id: { step: 'g' }, player_id: maya.id } }] }));
    const p1 = (await run(['proposals', 'create', '--steps-file', stepFile])).json().proposal;
    expect((await run(['proposals', 'show', p1.id])).json().proposal.fingerprint).toBe(p1.fingerprint);
    expect((await run(['proposals', 'cancel', p1.id])).json().proposal.status).toBe('cancelled');
    const p2 = (await run(['proposals', 'create', '--title', 'Stdin Job'], { stdin: JSON.stringify([{ op: 'players.create', input: { display_name: 'June' } }]) })).json().proposal;
    expect((await run(['proposals', 'list'])).json().total).toBe(2);

    const counts = async () => (await database.pool.query('SELECT (SELECT count(*) FROM game_sessions WHERE banker_id=$1) s, (SELECT count(*) FROM players WHERE banker_id=$1) p, (SELECT count(*) FROM ledger_entries WHERE banker_id=$1) e, (SELECT count(*) FROM proposals WHERE banker_id=$1) pr, (SELECT count(*) FROM chat_turns WHERE banker_id=$1) ct', [banker.id])).rows[0];
    const beforeDry = await counts();
    expect((await run(['sessions', 'create', '--dry-run', '--name', 'Ghost', '--played-on', '2026-11-20', '--currency', 'USD'])).json().dry_run).toBe(true);
    expect((await run(['proposals', 'create', '--dry-run', '--steps-file', stepFile])).json().dry_run).toBe(true);
    expect((await run(['proposals', 'approve', p2.id, '--fingerprint', p2.fingerprint, '--dry-run'])).json().dry_run).toBe(true);
    expect((await run(['ask', 'send', '--dry-run', 'hello'])).json().dry_run).toBe(true);
    expect(await counts()).toEqual(beforeDry);

    expect((await run(['proposals', 'approve', p2.id, '--fingerprint', p2.fingerprint])).json().proposal.status).toBe('approved');
    expect((await run(['proposals', 'undo', p2.id, '--dry-run'])).json().dry_run).toBe(true);
    expect((await run(['proposals', 'show', p2.id])).json().proposal.status).toBe('approved');
    expect((await run(['proposals', 'undo', p2.id])).json().proposal.status).toBe('undone');

    expect((await run(['ask', 'status'])).json()).toMatchObject({ enabled: true, allowed: true, online: true });
    let round = 0;
    routerHandler = () => (round++ === 0
      ? { calls: [{ id: 'c1', name: 'propose', args: { title: 'Add Sam', answer: 'Maya owes $0.', steps: [{ command: 'players create', args: { display_name: 'Sam' } }] } }] }
      : { chunks: ['Ready to approve.'] });
    const streamed = await cli(['--db', dbUrl, '--session-file', sessFile, '--stream-json', 'ask', 'send', 'Add Sam'], { env: chatEnv, chatOptions: localChat });
    expect(streamed.code, streamed.err).toBe(0);
    expect(streamed.out.trim().split('\n').map(l => (JSON.parse(l) as { type: string }).type)).toEqual(expect.arrayContaining(['start', 'proposal', 'delta', 'done']));

    routerHandler = () => ({ delayMs: 120, chunks: ['One ', 'Two ', 'Three ', 'Four ', 'Five'] });
    const slowTurnId = randomUUID();
    const stoppedRun = await cli(['--db', dbUrl, '--session-file', sessFile, '--stream-json', 'ask', 'send', 'Slow turn', '--turn-id', slowTurnId], {
      env: chatEnv, chatOptions: localChat, onSigint: fn => { setTimeout(() => fn(), 150); return () => {}; },
    });
    expect(stoppedRun.code).toBe(130);
    expect((await database.pool.query('SELECT status FROM chat_turns WHERE banker_id = $1 AND id = $2', [banker.id, slowTurnId])).rows[0]!.status).toBe('stopped');
    expect((await run(['ask', 'stop', slowTurnId])).json().status).toBe('finished');
    expect((await run(['ask', 'history'])).json().total).toBeGreaterThanOrEqual(4);
    expect((await run(['ask', 'clear'])).json().deleted_messages).toBeGreaterThanOrEqual(4);
  });
});

// Intent (POB-32): verify remote --api-url HTTP mode across all groups, redirect refusal, SSE streaming/stop, dry-run, and real bin/poker.mjs.
describe('poker CLI remote --api-url HTTP mode and real bin/poker.mjs', () => {
  it('covers HTTP mode, redirect blocking, proposals, ask streaming/Ctrl-C stop, dry-run, and bin/poker.mjs subprocess', async () => {
    const sessFile = join(tempDir, 'http-session.json');
    const run = (args: string[], extra: Partial<CliIo> & { stdin?: string } = {}) =>
      cli(['--api-url', apiUrl, '--session-file', sessFile, '--json', ...args], extra);

    redirectHits = 0;
    const redir = await cli(['--api-url', redirectUrl, '--json', 'sessions', 'list']);
    expect(redir.code).toBe(1);
    expect(redir.err).toContain('redirect_blocked');
    expect(redirectHits).toBe(0);

    const signup = await run(['auth', 'signup', '--username', 'http-banker', '--password', 'HttpBankerPass123!']);
    expect(signup.code, signup.err).toBe(0);
    const bankerId = signup.json().banker.id as string;
    expect((await run(['auth', 'status'])).json().banker.id).toBe(bankerId);
    const player = (await run(['players', 'create', '--display-name', 'Bea'])).json().player;
    const sid = (await run(['sessions', 'create', '--name', 'HTTP Game', '--played-on', '2026-11-12', '--currency', 'USD', '--location', 'Club', '--game', 'PLO', '--big-blind', '$5'])).json().session.id as string;
    expect((await run(['seats', 'add', sid, '--player-id', player.id])).code).toBe(0);
    expect((await run(['entries', 'add', sid, '--player-id', player.id, '--kind', 'buy_in', '--amount', '$50', '--method', 'cash'])).code).toBe(0);
    expect((await run(['entries', 'list', sid])).json().total).toBe(2);
    expect((await run(['suggestions'])).json()).toEqual({ locations: ['Club'], games: ['PLO'] });
    const token = (await run(['sessions', 'share', sid, '--action', 'enable'])).json().session.share_token as string;
    expect((await cli(['--api-url', apiUrl, '--json', 'viewer', 'get', token])).json().session.name).toBe('HTTP Game');

    const prop = (await run(['proposals', 'create', '--title', 'HTTP Job'], { stdin: JSON.stringify([{ op: 'players.create', input: { display_name: 'Theo' } }]) })).json().proposal;
    expect((await run(['sessions', 'create', '--dry-run', '--name', 'NeverSaved', '--played-on', '2026-11-20', '--currency', 'USD'])).json()).toMatchObject({ dry_run: true, mode: 'http', op: 'sessions.create' });
    expect((await run(['sessions', 'list'])).json().total).toBe(1);
    expect((await run(['proposals', 'approve', prop.id, '--fingerprint', prop.fingerprint])).json().proposal.status).toBe('approved');
    expect((await run(['proposals', 'undo', prop.id, '--dry-run'])).json()).toMatchObject({ dry_run: true });
    expect((await run(['proposals', 'show', prop.id])).json().proposal.status).toBe('approved');
    expect((await run(['proposals', 'undo', prop.id])).json().proposal.status).toBe('undone');

    expect((await run(['ask', 'status'])).json()).toMatchObject({ enabled: true, allowed: true, online: true });
    routerHandler = () => ({ chunks: ['HTTP ', 'streamed.'] });
    const textOut = await cli(['--api-url', apiUrl, '--session-file', sessFile, 'ask', 'send', 'Summary?']);
    expect(textOut.code, textOut.err).toBe(0);
    expect(textOut.out.trim()).toBe('HTTP streamed.');

    routerHandler = () => ({ delayMs: 120, chunks: ['A', 'B', 'C', 'D', 'E'] });
    const httpTurn = randomUUID();
    const stopHttp = await cli(['--api-url', apiUrl, '--session-file', sessFile, '--stream-json', 'ask', 'send', 'Stop me', '--turn-id', httpTurn], {
      onSigint: fn => { setTimeout(() => fn(), 150); return () => {}; },
    });
    expect(stopHttp.code).toBe(130);
    expect((await database.pool.query('SELECT status FROM chat_turns WHERE banker_id = $1 AND id = $2', [bankerId, httpTurn])).rows[0]!.status).toBe('stopped');
    expect((await run(['ask', 'history'])).json().total).toBeGreaterThanOrEqual(4);
    expect((await run(['ask', 'clear'])).json().deleted_messages).toBeGreaterThanOrEqual(4);
    expect((await run(['auth', 'logout'])).json()).toEqual({ ok: true });

    expect((await execFileAsync(process.execPath, ['bin/poker.mjs', '--help'])).stdout).toContain('Command groups:');
    expect(JSON.parse((await execFileAsync(process.execPath, ['bin/poker.mjs', 'db', 'status', '--db', dbUrl, '--json'])).stdout)).toMatchObject({ up_to_date: true });
    const binProp = await new Promise<{ code: number; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['bin/poker.mjs', 'proposals', 'create', '--db', dbUrl, '--banker', 'http-banker', '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', d => { out += String(d); });
      child.on('error', reject);
      child.on('close', code => resolve({ code: code ?? 1, out }));
      child.stdin.end(JSON.stringify({ title: 'Bin Stdin', steps: [{ op: 'players.create', input: { display_name: 'Nora' } }] }));
    });
    expect(binProp.code).toBe(0);
    expect(JSON.parse(binProp.out).proposal.title).toBe('Bin Stdin');
  });
});

// Intent (POB-37): poker sessions create seats nine players in one request across --db and --api-url modes, rolls back on a failed seat, and keeps --dry-run side-effect free.
describe('poker CLI atomic session creation with seated players', () => {
  it('seats nine players in one call in --db and --api-url modes, rolls back failed seats, and preserves commas in names', async () => {
    const help = await cli(['sessions', 'create', '--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('--player-ids <string>...');
    expect(help.out).toContain('--new-player-names <string>...');

    const sessFile = join(tempDir, 'seat-cli-session.json');
    const signup = await cli(['--api-url', apiUrl, '--session-file', sessFile, '--json', 'auth', 'signup', '--username', 'seat-cli-banker', '--password-stdin'], { stdin: `${randomUUID()}\n` });
    expect(signup.code, signup.err).toBe(0);
    const bankerId = signup.json().banker.id as string;

    const existingIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      const created = await cli(['--db', dbUrl, '--banker', bankerId, '--json', 'players', 'create', '--display-name', `Seat ${i}`]);
      expect(created.code, created.err).toBe(0);
      existingIds.push(created.json().player.id as string);
    }

    const counts = async () => (await database.pool.query<{ s: string; p: string; sp: string }>(
      'SELECT (SELECT count(*) FROM game_sessions WHERE banker_id=$1) s, (SELECT count(*) FROM players WHERE banker_id=$1) p, (SELECT count(*) FROM session_players WHERE banker_id=$1) sp',
      [bankerId],
    )).rows[0]!;

    const localRun = await cli([
      '--db', dbUrl, '--banker', bankerId, '--json',
      'sessions', 'create', '--name', 'Nine Local', '--played-on', '2026-11-16', '--currency', 'USD',
      ...existingIds.flatMap(id => ['--player-ids', id]),
      '--new-player-names', 'New 8', '--new-player-names', 'Chen, 9',
    ]);
    expect(localRun.code, localRun.err).toBe(0);
    expect(localRun.json().revision).toBe('1');
    expect(localRun.json().players.map((p: { display_name: string }) => p.display_name)).toEqual([
      'Seat 1', 'Seat 2', 'Seat 3', 'Seat 4', 'Seat 5', 'Seat 6', 'Seat 7', 'New 8', 'Chen, 9',
    ]);

    const afterLocal = await counts();
    expect(afterLocal).toEqual({ s: '1', p: '9', sp: '9' });

    const dry = await cli([
      '--db', dbUrl, '--banker', bankerId, '--json', '--dry-run',
      'sessions', 'create', '--name', 'Dry Nine', '--played-on', '2026-11-17', '--currency', 'USD',
      '--player-ids', JSON.stringify(existingIds.slice(0, 2)),
      '--new-player-names', 'Dry Ghost',
    ]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.json().dry_run).toBe(true);
    expect(dry.json().result.players.map((p: { display_name: string }) => p.display_name)).toEqual(['Seat 1', 'Seat 2', 'Dry Ghost']);
    expect(await counts()).toEqual(afterLocal);

    const localFail = await cli([
      '--db', dbUrl, '--banker', bankerId, '--json',
      'sessions', 'create', '--name', 'Failed Local', '--played-on', '2026-11-18', '--currency', 'USD',
      '--player-ids', existingIds[0]!, '--player-ids', randomUUID(),
      '--new-player-names', 'Ghost Seat',
    ]);
    expect(localFail.code).toBe(1);
    expect(JSON.parse(localFail.err).error.code).toBe('not_found');
    expect(await counts()).toEqual(afterLocal);

    const httpCalls: { method: string; path: string }[] = [];
    const countingFetch: typeof fetch = (input, init) => {
      httpCalls.push({ method: init?.method ?? 'GET', path: new URL(String(input)).pathname });
      return globalThis.fetch(input, init);
    };

    const httpRun = await cli([
      '--api-url', apiUrl, '--session-file', sessFile, '--json',
      'sessions', 'create', '--name', 'Nine HTTP', '--played-on', '2026-11-19', '--currency', 'USD',
      ...existingIds.flatMap(id => ['--player-ids', id]),
      '--new-player-names', 'HTTP 8', '--new-player-names', 'HTTP 9',
    ], { fetch: countingFetch });
    expect(httpRun.code, httpRun.err).toBe(0);
    expect(httpCalls).toEqual([{ method: 'POST', path: '/api/ops/sessions.create' }]);
    expect(httpRun.json().revision).toBe('1');
    expect(httpRun.json().players.map((p: { display_name: string }) => p.display_name)).toEqual([
      'Seat 1', 'Seat 2', 'Seat 3', 'Seat 4', 'Seat 5', 'Seat 6', 'Seat 7', 'HTTP 8', 'HTTP 9',
    ]);

    const afterHttp = await counts();
    expect(afterHttp).toEqual({ s: '2', p: '11', sp: '18' });

    httpCalls.length = 0;
    const httpFail = await cli([
      '--api-url', apiUrl, '--session-file', sessFile, '--json',
      'sessions', 'create', '--name', 'Failed HTTP', '--played-on', '2026-11-20', '--currency', 'USD',
      '--player-ids', existingIds[0]!, '--player-ids', existingIds[0]!,
      '--new-player-names', 'Dup Ghost',
    ], { fetch: countingFetch });
    expect(httpFail.code).toBe(1);
    expect(httpCalls).toEqual([{ method: 'POST', path: '/api/ops/sessions.create' }]);
    expect(JSON.parse(httpFail.err).error.code).toBe('already_seated');
    expect(await counts()).toEqual(afterHttp);
  });
});
