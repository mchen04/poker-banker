import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ApiError } from '../errors.js';
import { readEvents } from './sse.js';

export const CHAT_MODEL = 'automatic', CHAT_ROUTE = 'Michael Router', STATUS_TTL_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000, MIN_CALL_MS = 5_000, HEALTH_TIMEOUT_MS = 5_000, MAX_OUTPUT_TOKENS = 16_000, MIN_PASSWORD_LENGTH = 12;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/, LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const chatNote = () => `Ask uses ${CHAT_MODEL} (Claude Opus 5.6 with Kimi K3.1 Pro backup) through ${CHAT_ROUTE} on this server. Nothing saves without your Approve tap.`;
export type FunctionCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type ModelMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: FunctionCall[]; tool_call_id?: string };
export type FunctionTool = { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };
export type CompletionRequest = { messages: ModelMessage[]; tools: FunctionTool[]; toolChoice?: 'auto' | 'none'; deadline?: number; signal?: AbortSignal };
export type CompletionResponse = { text: string; calls: FunctionCall[]; latency_ms: number; model: string | null; requested_model: string; usage?: { input_tokens?: number; output_tokens?: number; cached_tokens?: number } | null; cost_usd?: number | null; request_id?: string | null; router_model?: string | null; chunk_model?: string | null };
export type ProviderEvent = { type: 'delta'; text: string; model: string | null } | { type: 'complete'; result: CompletionResponse };
export type ProviderStatus = { online: boolean; provider: string; model: string; config_sources?: { url: string; password: string }; detail: string; reason?: string | null; request_id?: string | null; checked_at: string };
export interface ChatProvider { readonly name: 'router' | 'stub'; readonly model: string; stream(req: CompletionRequest): AsyncGenerator<ProviderEvent>; status(): Promise<ProviderStatus>; }

const MESSAGES = {
  not_configured: `Ask isn't set up yet: the ${CHAT_MODEL} route is not configured.`,
  billing: `Ask can't answer: a model provider behind ${CHAT_ROUTE} has a billing problem.`,
  provider_key: `Ask can't answer: ${CHAT_ROUTE}'s model provider credentials were rejected.`,
  declined: `A model provider declined to answer through ${CHAT_ROUTE}. Try asking another way.`,
  router_auth: `Ask can't use ${CHAT_ROUTE}: this app's Router password or settings are wrong.`,
  router_busy: `${CHAT_ROUTE} is too busy to take this request right now.`,
  router_down: `${CHAT_ROUTE} can't take requests right now. Try again in a moment.`,
  unreachable: `Can't reach ${CHAT_ROUTE} right now. Try again in a moment.`,
  rejected: `${CHAT_ROUTE} turned down the app's request. This is a bug in the app.`,
  out_of_time: 'The Ask turn ran out of time. Try again in a moment.',
  rate_limited: `${CHAT_ROUTE} can't take more requests right now (rate limited).`,
  timeout: `${CHAT_ROUTE} took too long to answer. Try again in a moment.`,
  unavailable: `That model isn't available through ${CHAT_ROUTE} right now.`,
  provider_error: `A model provider couldn't answer just now. Try again in a moment.`,
  unusable: `${CHAT_ROUTE} sent an incomplete or invalid step. Nothing was saved.`,
} satisfies Record<string, string>;
export type RouterFailure = keyof typeof MESSAGES;
export const routerMessage = (kind: RouterFailure): string => MESSAGES[kind];

const FAILURE_HTTP: Record<RouterFailure, readonly [429 | 500 | 502 | 503, string]> = {
  not_configured: [503, 'not_configured'], billing: [503, 'not_configured'], provider_key: [503, 'not_configured'],
  router_auth: [503, 'not_configured'], router_busy: [429, 'rate_limited'], rate_limited: [429, 'rate_limited'],
  router_down: [503, 'upstream'], unreachable: [503, 'upstream'], rejected: [500, 'internal'],
  declined: [502, 'upstream'], out_of_time: [502, 'upstream'], timeout: [502, 'upstream'],
  unavailable: [502, 'upstream'], provider_error: [502, 'upstream'], unusable: [502, 'upstream'],
};
const KNOWN_CODES = new Set([
  'invalid_json', 'model_required', 'invalid_model', 'model_not_routable', 'invalid_parameter', 'unsupported_parameter', 'unsupported_content',
  'invalid_tool_arguments', 'missing_credentials', 'invalid_credentials', 'not_found', 'method_not_allowed', 'payload_too_large', 'auth_backoff',
  'source_blocked', 'auth_busy', 'internal_error', 'server_misconfigured', 'store_unavailable', 'provider_not_configured', 'provider_auth_failed',
  'provider_billing', 'provider_forbidden', 'provider_rate_limited', 'provider_error', 'upstream_unreachable', 'upstream_timeout', 'overloaded_error',
]);

export function classify(status: number, code: string | null, source: string | null = null): { kind: RouterFailure } {
  const upstream = source === 'upstream';
  if (code === 'provider_not_configured') return { kind: 'not_configured' };
  if (code === 'provider_billing' || status === 402) return { kind: 'billing' };
  if (code === 'provider_auth_failed') return { kind: 'provider_key' };
  if (code === 'provider_forbidden' || status === 403) return { kind: 'declined' };
  if (code === 'auth_busy') return { kind: 'router_busy' };
  if (status === 401 || (status >= 300 && status < 400) || code === 'auth_backoff' || code === 'source_blocked' || code === 'server_misconfigured') return { kind: 'router_auth' };
  if (status === 400 || status === 413) return { kind: 'rejected' };
  if (code === 'provider_rate_limited' || (status === 429 && upstream)) return { kind: 'rate_limited' };
  if (status === 429) return { kind: 'router_busy' };
  if (code === 'upstream_timeout' || status === 504 || (status === 408 && upstream)) return { kind: 'timeout' };
  if (upstream && (status === 404 || status === 410)) return { kind: 'unavailable' };
  if (status === 404 || status === 405) return { kind: 'router_auth' };
  if (status >= 500) return { kind: upstream || code === 'provider_error' || code === 'upstream_unreachable' ? 'provider_error' : 'router_down' };
  return { kind: 'rejected' };
}

export type RouterErrorDetails = { route: 'michael-router'; model: string | null; reason: RouterFailure | 'config'; router_status: number | null; router_code: string | null; request_id: string | null; retry_after_s?: number; retry_after?: string };
const safeCode = (c: string | null | undefined) => (c == null ? null : KNOWN_CODES.has(c) ? c : 'other');
const waitSuffix = (v: string | number | null | undefined) => (v != null && /^\d+$/.test(String(v)) ? ` Try again in ${v} second${String(v) === '1' ? '' : 's'}.` : ' Try again later.');

export function failure(kind: RouterFailure, model: string | null = null, info: { status?: number | null; code?: string | null; requestId?: string | null; retryAfter?: string | number | null } = {}): ApiError {
  const message = routerMessage(kind) + (kind === 'rate_limited' || kind === 'router_busy' ? waitSuffix(info.retryAfter) : '');
  const details: RouterErrorDetails = {
    route: 'michael-router', model, reason: kind, router_status: info.status ?? null, router_code: safeCode(info.code), request_id: info.requestId ?? null,
    ...(info.retryAfter != null ? { retry_after: String(info.retryAfter), ...(/^\d+$/.test(String(info.retryAfter)) ? { retry_after_s: Number(info.retryAfter) } : {}) } : {}),
  };
  const [status, code] = FAILURE_HTTP[kind];
  return new ApiError(status, code, message, details as unknown as Record<string, unknown>);
}

const configError = (message: string) => new ApiError(503, 'not_configured', message, { route: 'michael-router', model: null, reason: 'config', router_status: null, router_code: null, request_id: null });
export type RouterConfig = { base: string; password: string; key: string; sources: { url: string; password: string } };
export type RouterState = { status: Map<string, { at: number; value: ProviderStatus }>; refused: Map<string, { until: number }> };
const SHARED: RouterState = { status: new Map(), refused: new Map() };
export const createRouterState = (): RouterState => ({ status: new Map(), refused: new Map() });
export type RouterProviderOptions = { env?: Readonly<Record<string, string | undefined>>; fetch?: typeof fetch; log?: (line: string) => void; now?: () => number; state?: RouterState; model?: string };

function envPair(env: Readonly<Record<string, string | undefined>>, canonical: string, alias: string) {
  if (env[canonical] !== undefined && env[alias] !== undefined && env[canonical] !== env[alias]) throw configError(`Ask isn't set up: ${canonical} and ${alias} conflict.`);
  return { value: env[canonical] ?? env[alias], source: env[canonical] !== undefined ? canonical : env[alias] !== undefined ? alias : canonical };
}

function readPasswordFile(file: string, source: string): string {
  if (!path.isAbsolute(file)) throw configError(`Ask isn't set up: ${source} must be an absolute path.`);
  let st; try { st = statSync(file); } catch { throw configError(`Ask isn't set up: the file named by ${source} can't be read.`); }
  if (!st.isFile()) throw configError(`Ask isn't set up: ${source} is not a file.`);
  if (st.mode & 0o077) throw configError(`Ask isn't set up: the ${CHAT_ROUTE} password file must be readable by its owner only (chmod 600).`);
  try { return readFileSync(file, 'utf8').trim(); } catch { throw configError(`Ask isn't set up: the file named by ${source} can't be read.`); }
}

export function loadRouterConfig(env: Readonly<Record<string, string | undefined>> = process.env): RouterConfig {
  const address = envPair(env, 'MROUTER_URL', 'MICHAEL_ROUTER_URL'), secret = envPair(env, 'MROUTER_PASSWORD', 'MICHAEL_ROUTER_PASSWORD'), passwordFile = envPair(env, 'MROUTER_PASSWORD_FILE', 'MICHAEL_ROUTER_PASSWORD_FILE');
  const rawUrl = address.value?.trim();
  if (!rawUrl) throw configError(`Ask isn't set up: ${address.source} (the ${CHAT_ROUTE} address) is missing.`);
  let url: URL; try { url = new URL(rawUrl); } catch { throw configError(`Ask isn't set up: ${address.source} is not a valid address.`); }
  if (url.username || url.password || url.search || url.hash) throw configError(`Ask isn't set up: ${address.source} must be a plain address, with no user, query or fragment.`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw configError(`Ask isn't set up: ${address.source} must use https (plain http only for loopback).`);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}`, file = passwordFile.value?.trim();
  if (secret.value !== undefined && file) throw configError(`Ask isn't set up: set ${secret.source} or ${passwordFile.source}, not both.`);
  const password = secret.value !== undefined ? secret.value.trim() : file ? readPasswordFile(file, passwordFile.source) : '';
  if (secret.value === undefined && !file) throw configError(`Ask isn't set up: the ${CHAT_ROUTE} password is missing (MROUTER_PASSWORD or MROUTER_PASSWORD_FILE).`);
  if (password.length < MIN_PASSWORD_LENGTH || /\s/.test(password)) throw configError(`Ask isn't set up: the ${CHAT_ROUTE} password setting is empty or malformed.`);
  return { base, password, key: createHash('sha256').update(`${base}\n${password}`).digest('hex'), sources: { url: address.source, password: secret.value !== undefined ? secret.source : passwordFile.source } };
}

const requestIdOf = (res: Response) => { const id = res.headers.get('x-router-request-id'); return id && /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : null; };
const modelOf = (v: unknown) => (typeof v === 'string' && MODEL_ID.test(v) ? v : null);
const errorCodeOf = (body: string) => { try { const c = (JSON.parse(body) as { error?: { code?: unknown } })?.error?.code; return typeof c === 'string' ? c : null; } catch { return null; } };

export class RouterProvider implements ChatProvider {
  readonly name = 'router' as const;
  readonly model: string;
  private readonly env: Readonly<Record<string, string | undefined>>; private readonly fetch: typeof fetch;
  private readonly log: (line: string) => void; private readonly now: () => number; private readonly state: RouterState;
  constructor(opts: RouterProviderOptions = {}) { this.model = opts.model ?? CHAT_MODEL; this.env = opts.env ?? process.env; this.fetch = opts.fetch ?? fetch; this.log = opts.log ?? (l => console.warn(l)); this.now = opts.now ?? Date.now; this.state = opts.state ?? SHARED; }
  private report(where: string, error: ApiError) { const d = error.details as RouterErrorDetails | undefined; this.log(JSON.stringify({ event: 'chat_router_error', where, reason: d?.reason, status: d?.router_status, code: d?.router_code, request_id: d?.request_id })); }
  private async send(cfg: RouterConfig, pathname: string, init: RequestInit, timeout: number, signal?: AbortSignal): Promise<Response> {
    if ((this.state.refused.get(cfg.key)?.until ?? 0) > this.now()) throw failure('router_auth', this.model);
    try {
      return await this.fetch(`${cfg.base}${pathname}`, {
        ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${cfg.password}` },
        redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      });
    } catch (error) {
      if (signal?.aborted) throw new ApiError(409, 'aborted', 'Stopped.');
      throw failure((error as Error)?.name === 'TimeoutError' || (error as Error)?.name === 'AbortError' ? 'timeout' : 'unreachable', this.model);
    }
  }
  private async refusal(cfg: RouterConfig, response: Response): Promise<ApiError> {
    const code = errorCodeOf(await response.text().catch(() => ''));
    const kind = classify(response.status, code, response.headers.get('x-router-error-source')).kind, retryAfter = response.headers.get('retry-after');
    if (response.status === 401) this.state.refused.set(cfg.key, { until: Infinity });
    else if (code === 'auth_backoff' || code === 'source_blocked') this.state.refused.set(cfg.key, { until: this.now() + (retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 3600) * 1000 });
    return failure(kind, this.model, { status: response.status, code, requestId: requestIdOf(response), retryAfter });
  }
  async *stream(req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    const started = this.now(), left = (req.deadline ?? started + CALL_TIMEOUT_MS) - started;
    if (left < MIN_CALL_MS) throw failure('out_of_time', this.model);
    const cfg = loadRouterConfig(this.env);
    const response = await this.send(cfg, '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, messages: req.messages, ...(req.tools.length ? { tools: req.tools, tool_choice: req.toolChoice ?? 'auto' } : {}), max_tokens: MAX_OUTPUT_TOKENS, stream: true, stream_options: { include_usage: true } }),
    }, Math.min(left, CALL_TIMEOUT_MS), req.signal);
    if (!response.ok) { const error = await this.refusal(cfg, response); this.report('chat', error); throw error; }
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) throw failure('unusable', this.model);
    const routerModel = modelOf(response.headers.get('x-router-model'));
    let chunkModel: string | null = null, text = '', finish: string | null = null, done = false, usage: CompletionResponse['usage'] = null, cost: number | null = null;
    const calls = new Map<number, FunctionCall>();
    const answeredBy = () => (routerModel && routerModel !== CHAT_MODEL ? routerModel : chunkModel && chunkModel !== CHAT_MODEL ? chunkModel : null);
    try {
      for await (const event of readEvents(response.body)) {
        if (req.signal?.aborted) throw new ApiError(409, 'aborted', 'Stopped.');
        if (event.data === '[DONE]') { done = true; break; }
        const chunk = JSON.parse(event.data);
        if (!chunk || typeof chunk !== 'object' || chunk.error || !Array.isArray(chunk.choices)) throw failure('unusable', answeredBy());
        const nextModel = modelOf(chunk.model);
        if (nextModel) { if (chunkModel && nextModel !== chunkModel && (text || calls.size)) throw failure('unusable', answeredBy()); chunkModel = nextModel; }
        if (chunk.usage != null) {
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
          usage = { input_tokens: num(chunk.usage.prompt_tokens), output_tokens: num(chunk.usage.completion_tokens), cached_tokens: num(chunk.usage.prompt_tokens_details?.cached_tokens) };
          cost = num(chunk.usage.cost) ?? cost;
        }
        if (chunk.choices.length > 1) throw failure('unusable', answeredBy());
        const choice = chunk.choices[0]; if (!choice) continue;
        if (choice.index !== undefined && choice.index !== 0) throw failure('unusable', answeredBy());
        const delta = choice.delta; if (!delta || typeof delta !== 'object' || delta.refusal) throw failure('unusable', answeredBy());
        if (delta.content != null) {
          if (typeof delta.content !== 'string' || finish || (text += delta.content).length > 256_000) throw failure('unusable', answeredBy());
          if (delta.content) yield { type: 'delta', text: delta.content, model: answeredBy() };
        }
        if (delta.tool_calls != null) {
          if (!Array.isArray(delta.tool_calls) || finish) throw failure('unusable', answeredBy());
          for (const part of delta.tool_calls) {
            if (!Number.isInteger(part?.index) || part.index < 0 || part.index >= 8 || (part.type != null && part.type !== 'function')) throw failure('unusable', answeredBy());
            const call = calls.get(part.index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
            if (part.id != null) { if (typeof part.id !== 'string' || (call.id && call.id !== part.id)) throw failure('unusable', answeredBy()); call.id = part.id; }
            for (const key of ['name', 'arguments'] as const) if (part.function?.[key] != null) { if (typeof part.function[key] !== 'string') throw failure('unusable', answeredBy()); call.function[key] += part.function[key]; }
            if (call.function.arguments.length > 256_000 || call.function.name.length > 128) throw failure('unusable', answeredBy());
            calls.set(part.index, call);
          }
        }
        if (choice.finish_reason != null) { if (finish || !['stop', 'tool_calls'].includes(choice.finish_reason)) throw failure('unusable', answeredBy()); finish = choice.finish_reason; }
      }
      const ordered = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
      if (!done || !finish || (calls.size && finish !== 'tool_calls') || (!text.trim() && !calls.size) || ordered.some(c => !c.id || !c.function.name) || new Set(ordered.map(c => c.id)).size !== ordered.length) throw failure('unusable', answeredBy());
      yield { type: 'complete', result: { text, calls: ordered, latency_ms: this.now() - started, model: answeredBy(), requested_model: this.model, router_model: routerModel, chunk_model: chunkModel, usage, cost_usd: cost, request_id: requestIdOf(response) } };
    } catch (error) {
      if (req.signal?.aborted) throw new ApiError(409, 'aborted', 'Stopped.');
      if (error instanceof ApiError) throw error;
      throw failure((error as Error)?.name === 'TimeoutError' ? 'timeout' : 'unusable', answeredBy());
    }
  }
  async status(): Promise<ProviderStatus> {
    const checked = new Date(this.now()).toISOString();
    const build = (error: ApiError | null, cfg?: RouterConfig, requestId?: string | null): ProviderStatus => ({
      online: !error, provider: this.name, model: this.model, ...(cfg ? { config_sources: cfg.sources } : {}),
      detail: error?.message ?? `Ask is set up with ${this.model}.`, reason: (error?.details as RouterErrorDetails | undefined)?.reason ?? (error ? 'config' : null), request_id: requestId ?? null, checked_at: checked,
    });
    let cfg: RouterConfig; try { cfg = loadRouterConfig(this.env); } catch (error) { return build(error as ApiError); }
    if ((this.state.refused.get(cfg.key)?.until ?? 0) > this.now()) return build(failure('router_auth', CHAT_MODEL), cfg);
    const cached = this.state.status.get(cfg.key);
    if (cached && this.now() - cached.at < STATUS_TTL_MS) return { ...cached.value, config_sources: cfg.sources };
    let result: ProviderStatus;
    try {
      const response = await this.send(cfg, '/v1/models', { method: 'GET' }, HEALTH_TIMEOUT_MS);
      if (!response.ok) throw await this.refusal(cfg, response);
      if (!Array.isArray(((await response.json()) as { data?: unknown })?.data)) throw failure('unreachable', CHAT_MODEL);
      result = build(null, cfg, requestIdOf(response));
    } catch (error) { const safe = error instanceof ApiError ? error : failure('unreachable', CHAT_MODEL); this.report('discovery', safe); result = build(safe, cfg); }
    this.state.status.set(cfg.key, { at: this.now(), value: result });
    return result;
  }
}
