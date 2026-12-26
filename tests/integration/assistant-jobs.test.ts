// Intent: replay all 12 multi-step poker assistant jobs from recorded model replies on every PR ($0, <2 s)
// with plain placeholder tokens, and verify fail-closed local token pricing when --max-usd is set.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEvalClock, extractPageTokens, POKER_JOBS, runPokerJob, toRecorded, toReplayed, type RecordedRound } from '../../scripts/assistant-jobs';
import { assertPricingForCap, BudgetedProvider, parseRates, priceResponseUsd } from '../../scripts/eval-chat';
import { createRouterState, RouterProvider, type ChatProvider } from '../../src/server/chat/index';
import { encodePageToken } from '../../src/server/ops/index';
import recorded from '../fixtures/assistant-jobs.json';
import { testDatabase } from '../database';

type FixtureEntry = { model: string; refused: number; rounds: RecordedRound[] };
const FIXTURES = recorded.jobs as Record<string, FixtureEntry>;
const FAKE_ROUTER_PW = randomUUID();

let database: Awaited<ReturnType<typeof testDatabase>>;
let routerUrl = '';
let routerServer: ReturnType<typeof createServer>;
let onRouterCall: (body: { messages: { role: string; content: string | null }[] }) => { round: RecordedRound; model: string };

beforeAll(async () => {
  database = await testDatabase();
  routerServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const raw = await new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'automatic' }] })); return; }
    const body = raw ? JSON.parse(raw) as { messages: { role: string; content: string | null }[] } : { messages: [] };
    const { round, model } = onRouterCall(body);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-model': model });
    if (round.text) res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: round.text }, finish_reason: null }] })}\n\n`);
    if (round.calls.length) {
      res.write(`data: ${JSON.stringify({
        model,
        choices: [{ index: 0, delta: { tool_calls: round.calls.map((c, index) => ({ index, id: `call_${index}_${randomUUID().slice(0, 6)}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) }, finish_reason: 'tool_calls' }],
      })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 800 } } })}\n\ndata: [DONE]\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => routerServer.listen(0, '127.0.0.1', resolve));
  routerUrl = `http://127.0.0.1:${(routerServer.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => routerServer.close(() => resolve()));
  await database?.stop();
});

describe('twelve poker assistant jobs with recorded fixtures', () => {
  it.each(POKER_JOBS.map(job => [job.name, job] as const))('%s', async (name, job) => {
    const entry = FIXTURES[name];
    expect(entry, `Missing recorded fixture for ${name}`).toBeDefined();
    const script = [...entry!.rounds];
    let known: Record<string, string> = {};
    let lastMessages: { role: string; content: string | null }[] = [];
    onRouterCall = body => {
      lastMessages = body.messages;
      const next = script.shift();
      if (!next) throw new Error(`Recorded script exhausted early on ${name}`);
      return { round: toReplayed([next], { ...known, ...extractPageTokens(body.messages) })[0]!, model: entry!.model };
    };
    // Offset by 5s so proposal_now follows recorded context.now timestamps (matching real model round-trip time).
    const clock = createEvalClock(5_000);
    const env = { MROUTER_URL: routerUrl, MROUTER_PASSWORD: FAKE_ROUTER_PW };
    const provider = new RouterProvider({ env, now: clock, state: createRouterState(), log: () => {} });
    await runPokerJob(database.pool, job, {
      chatOpts: { env, provider, now: clock },
      onReady: names => { known = names; },
    });
    expect(script).toHaveLength(0);
    const toolText = lastMessages.filter(m => m.role === 'tool').map(m => m.content ?? '').join('\n');
    expect(toolText.match(/"ok":false/g)?.length ?? 0).toBe(entry!.refused);
  });
});

describe('plain placeholder page tokens and fail-closed local eval pricing', () => {
  it('stores plain placeholders in fixtures and round-trips keyset page tokens cleanly', () => {
    const rawFixture = readFileSync('tests/fixtures/assistant-jobs.json', 'utf8');
    expect(rawFixture).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(rawFixture).not.toMatch(/eyJ[A-Za-z0-9_-]{16,}/);
    const liveCursor = encodePageToken('players.list', ['maya', randomUUID()]);
    const fakeMessages = [{ role: 'tool', content: JSON.stringify({ next_page_token: liveCursor }) }];
    const extracted = extractPageTokens(fakeMessages);
    expect(extracted).toEqual({ 'page:1': liveCursor });
    const rounds: RecordedRound[] = [{ text: '', calls: [{ name: 'read', arguments: { commands: [{ command: 'players list', args: { page_token: liveCursor } }] } }] }];
    const stored = toRecorded(rounds, extracted);
    expect(JSON.stringify(stored)).toContain('{{page:1}}');
    expect(JSON.stringify(stored)).not.toContain(liveCursor);
    const freshCursor = encodePageToken('players.list', ['leo', randomUUID()]);
    const replayed = toReplayed(stored, { 'page:1': freshCursor });
    expect(JSON.stringify(replayed)).toContain(freshCursor);
  });

  it('prices tokens locally from --usd-per-mtok and fails closed when --max-usd lacks pricing or hits cap', async () => {
    expect(() => assertPricingForCap({ maxUsd: 10, rates: null })).toThrow(/--usd-per-mtok/);
    expect(() => parseRates('4,0.2')).toThrow(/three non-negative/);
    const rates = parseRates('4,0.2,20')!;
    expect(priceResponseUsd({ cost_usd: null, usage: { input_tokens: 10_000, cached_tokens: 5_000, output_tokens: 1_000 } }, rates)).toBeCloseTo(0.041, 6);
    expect(priceResponseUsd({ cost_usd: null, usage: null }, rates)).toBeNull();

    const makeStub = (withUsage: boolean): ChatProvider => ({
      name: 'stub', model: 'automatic',
      status: async () => ({ online: true, provider: 'stub', model: 'automatic', detail: 'ok', checked_at: new Date().toISOString() }),
      async *stream() {
        yield { type: 'complete', result: { text: 'ok', calls: [], latency_ms: 1, model: 'claude-opus-5-6', requested_model: 'automatic', cost_usd: null, usage: withUsage ? { input_tokens: 50_000, cached_tokens: 0, output_tokens: 10_000 } : null } };
      },
    });
    const noUsage = new BudgetedProvider(makeStub(false), { maxUsd: 10, rates });
    await expect(async () => { for await (const _ of noUsage.stream({ messages: [], tools: [] })) {} }).rejects.toThrow(/Fail closed/);
    expect(noUsage.budgetHit).toBe(true);

    const capped = new BudgetedProvider(makeStub(true), { maxUsd: 0.30, rates });
    for await (const _ of capped.stream({ messages: [], tools: [] })) {}
    expect(capped.usdSpent).toBeCloseTo(0.40, 6);
    await expect(async () => { for await (const _ of capped.stream({ messages: [], tools: [] })) {} }).rejects.toThrow(/Budget cap reached/);
    expect(capped.requestsSent).toBe(1);
  });
});
