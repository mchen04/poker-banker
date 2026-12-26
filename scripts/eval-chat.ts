import { AssertionError } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRouterState, RouterProvider, systemMessage, type ChatProvider, type CompletionRequest, type CompletionResponse, type ProviderEvent } from '../src/server/chat/index.js';
import { testDatabase } from '../tests/database.js';
import { createEvalClock, extractPageTokens, POKER_JOBS, runPokerJob, toRecorded, type DoneTurn, type RecordedRound } from './assistant-jobs.js';

export type TokenRates = readonly [inputPerMtok: number, cachedPerMtok: number, outputPerMtok: number];
export type BudgetGuardOptions = { maxUsd: number; rates: TokenRates | null };

export function parseRates(raw: string | undefined): TokenRates | null {
  if (!raw) return null;
  const parts = raw.split(',').map(s => Number(s.trim()));
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n) || n < 0)) {
    throw new Error('--usd-per-mtok must be three non-negative numbers: <input>,<cached>,<output>');
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

export function assertPricingForCap(opts: BudgetGuardOptions): void {
  if (Number.isFinite(opts.maxUsd) && opts.maxUsd <= 0) throw new Error('--max-usd must be positive.');
  if (Number.isFinite(opts.maxUsd) && opts.rates === null) {
    throw new Error('Fail closed: --max-usd requires --usd-per-mtok <input>,<cached>,<output> because Michael Router reports token counts without dollar cost.');
  }
}

export function priceResponseUsd(reply: Pick<CompletionResponse, 'cost_usd' | 'usage'>, rates: TokenRates | null): number | null {
  if (reply.cost_usd != null && Number.isFinite(reply.cost_usd) && reply.cost_usd >= 0) return reply.cost_usd;
  if (!rates || !reply.usage) return null;
  const input = reply.usage.input_tokens, output = reply.usage.output_tokens, cached = reply.usage.cached_tokens ?? 0;
  if (input == null || output == null) return null;
  return (Math.max(0, input - cached) * rates[0] + cached * rates[1] + output * rates[2]) / 1e6;
}

export class BudgetedProvider implements ChatProvider {
  readonly name;
  readonly model;
  usdSpent = 0;
  requestsSent = 0;
  budgetHit = false;
  budgetReason: string | null = null;
  rounds: RecordedRound[] = [];
  refused = 0;
  private seenToolIds = new Set<string>();
  pages: Record<string, string> = {};

  constructor(private readonly inner: ChatProvider, private readonly opts: BudgetGuardOptions) {
    assertPricingForCap(opts);
    this.name = inner.name;
    this.model = inner.model;
  }

  resetCapture() { this.rounds = []; this.refused = 0; this.seenToolIds.clear(); this.pages = {}; }
  status() { return this.inner.status(); }

  async *stream(req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    if (this.usdSpent >= this.opts.maxUsd) {
      this.budgetHit = true;
      this.budgetReason = `Budget cap reached ($${this.usdSpent.toFixed(4)} >= $${this.opts.maxUsd.toFixed(2)}) after ${this.requestsSent} requests.`;
      throw new Error(this.budgetReason);
    }
    this.requestsSent += 1;
    for (const m of req.messages) {
      if (m.role === 'tool' && m.tool_call_id && !this.seenToolIds.has(m.tool_call_id)) {
        this.seenToolIds.add(m.tool_call_id);
        this.refused += m.content?.match(/"ok":false/g)?.length ?? 0;
      }
    }
    Object.assign(this.pages, extractPageTokens(req.messages));
    for await (const event of this.inner.stream(req)) {
      if (event.type === 'complete') {
        const usd = priceResponseUsd(event.result, this.opts.rates);
        if (usd === null && Number.isFinite(this.opts.maxUsd)) {
          this.budgetHit = true;
          this.budgetReason = 'Fail closed: router response omitted dollar cost and token counts while --max-usd is active.';
          throw new Error(this.budgetReason);
        }
        this.usdSpent += usd ?? 0;
        this.rounds.push({
          text: event.result.text,
          calls: event.result.calls.map(c => ({ name: c.function.name, arguments: JSON.parse(c.function.arguments || '{}') })),
        });
      }
      yield event;
    }
  }
}

export function formatFixtureJson(data: { jobs: Record<string, { model: string; refused: number; rounds: RecordedRound[] }> }): string {
  const entries = Object.entries(data.jobs).map(([name, entry]) => {
    const rounds = entry.rounds.map(r => `      ${JSON.stringify(r)}`).join(',\n');
    return `    ${JSON.stringify(name)}: {\n      "model": ${JSON.stringify(entry.model)},\n      "refused": ${entry.refused},\n      "rounds": [\n${rounds}\n      ]\n    }`;
  });
  return `{\n  "jobs": {\n${entries.join(',\n')}\n  }\n}\n`;
}

function argOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const set = argOf(args, '--set') ?? 'jobs';
  if (set !== 'jobs') throw new Error(`Unknown --set "${set}". Supported: jobs.`);
  const repeat = Number(argOf(args, '--repeat') ?? '1');
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('--repeat must be an integer 1..20.');
  const maxUsd = argOf(args, '--max-usd') !== undefined ? Number(argOf(args, '--max-usd')) : Infinity;
  const rates = parseRates(argOf(args, '--usd-per-mtok'));
  assertPricingForCap({ maxUsd, rates });
  const only = argOf(args, '--only')?.split(',').map(s => s.trim()).filter(Boolean) ?? null;
  const model = argOf(args, '--model');
  const url = argOf(args, '--url') ?? process.env.MROUTER_URL;
  const recordTo = argOf(args, '--record') ? path.resolve(argOf(args, '--record')!) : null;
  const outDir = argOf(args, '--out') ? path.resolve(argOf(args, '--out')!) : null;

  const env: Record<string, string | undefined> = { ...process.env, ...(url ? { MROUTER_URL: url } : {}) };
  let currentClock = createEvalClock();
  const clock = () => currentClock();
  const routerErrors: unknown[] = [];
  const inner = new RouterProvider({ env, model, now: clock, state: createRouterState(), log: line => { try { routerErrors.push(JSON.parse(line)); } catch { routerErrors.push(line); } } });
  const provider = new BudgetedProvider(inner, { maxUsd, rates });
  const status = await provider.status();
  if (!status.online) {
    console.error(`Router unavailable (${status.reason ?? 'unknown'}): ${status.detail}`);
    process.exit(9);
  }

  const selected = POKER_JOBS.filter(j => !only || only.includes(j.name));
  if (!selected.length) throw new Error(`No jobs matched --only ${only?.join(',')}.`);
  const db = await testDatabase();
  const results: Record<string, unknown>[] = [];
  const recordings: Record<string, { model: string; refused: number; rounds: RecordedRound[] }> = {};
  try {
    for (const job of selected) {
      for (let rep = 1; rep <= repeat; rep++) {
        if (provider.budgetHit) break;
        currentClock = createEvalClock();
        provider.resetCapture();
        const turns: DoneTurn[] = [];
        let names: Record<string, string> = {};
        const spentBefore = provider.usdSpent, started = Date.now();
        let error: string | null = null;
        try {
          await runPokerJob(db.pool, job, {
            chatOpts: { env, provider, now: clock },
            onReady: n => { names = n; },
            onTurn: t => { turns.push(t); },
          });
        } catch (caught) {
          error = caught instanceof AssertionError ? caught.message : caught instanceof Error ? caught.message : String(caught);
        }
        const pass = error === null && !provider.budgetHit;
        const sec = Math.round((Date.now() - started) / 100) / 10;
        const rounds = turns.reduce((n, t) => n + Number(t.meta.steps ?? 0), 0);
        const models = [...new Set(turns.flatMap(t => ((t.meta.model_steps as { model?: string }[] | undefined) ?? []).map(s => s.model).filter(Boolean)))];
        const costUsd = Math.round((provider.usdSpent - spentBefore) * 1e6) / 1e6;
        results.push({ job: job.name, rep, pass, seconds: sec, rounds, refused: provider.refused, cost_usd: costUsd, models, error, ...(!pass ? { captured_rounds: provider.rounds } : {}) });
        console.log(`${pass ? 'PASS' : 'FAIL'} ${job.name} #${rep}  ${sec}s  ${rounds} rounds  refused=${provider.refused}  $${costUsd.toFixed(4)}  [${models.join(',')}]${error ? `  ${error}` : ''}`);
        if (pass && recordTo) {
          const prev = recordings[job.name];
          if (!prev || provider.refused < prev.refused || (provider.refused === prev.refused && provider.rounds.length < prev.rounds.length)) {
            recordings[job.name] = { model: String(models[0] ?? provider.model), refused: provider.refused, rounds: toRecorded(provider.rounds, { ...names, ...provider.pages }) };
          }
        }
      }
    }
  } finally { await db.stop(); }

  if (recordTo && Object.keys(recordings).length) {
    const existing = existsSync(recordTo) ? JSON.parse(readFileSync(recordTo, 'utf8')) as { jobs?: typeof recordings } : {};
    mkdirSync(path.dirname(recordTo), { recursive: true });
    writeFileSync(recordTo, formatFixtureJson({ jobs: { ...(existing.jobs ?? {}), ...recordings } }));
  }
  const passed = results.filter(r => r.pass).length;
  const summary = {
    ran_at: new Date().toISOString(), model: provider.model, set, repeat, max_usd: Number.isFinite(maxUsd) ? maxUsd : null,
    usd_per_mtok: rates, rules_sha256: createHash('sha256').update(systemMessage()).digest('hex').slice(0, 12),
    passed, total: results.length, requests_sent: provider.requestsSent, cost_usd: Math.round(provider.usdSpent * 1e6) / 1e6,
    budget_hit: provider.budgetHit, budget_reason: provider.budgetReason, router_errors: routerErrors, results,
  };
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, 'scores.json'), `${JSON.stringify(summary, null, 2)}\n`);
  }
  console.log(`\n${passed}/${results.length} passed · ${provider.requestsSent} requests · $${provider.usdSpent.toFixed(4)}${provider.budgetHit ? ` · STOPPED: ${provider.budgetReason}` : ''}`);
  process.exit(provider.budgetHit ? 7 : passed === results.length ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });
}
