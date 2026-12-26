import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseMoney } from '../domain/money.js';
import { CLI_GROUPS, matchCliCommand, type CliCommandSpec, type CliGroup } from './commands.js';

export class CliUsageError extends Error {
  constructor(message: string) { super(message); this.name = 'CliUsageError'; }
}

export type GlobalFlags = {
  db?: string; apiUrl?: string; banker?: string; sessionFile?: string;
  cookie?: string; bankerId?: string; json: boolean; streamJson: boolean; dryRun: boolean; help: boolean;
};

export type ParsedInvocation = {
  global: GlobalFlags; command?: CliCommandSpec; group?: CliGroup;
  positionals: string[]; flags: Record<string, string | string[] | boolean>;
};

const GLOBAL_VALUES = new Map<string, keyof GlobalFlags>([['db', 'db'], ['api-url', 'apiUrl'], ['banker', 'banker'], ['session-file', 'sessionFile'], ['cookie', 'cookie'], ['banker-id', 'bankerId']]);
const GLOBAL_BOOLS = new Map<string, keyof GlobalFlags>([['json', 'json'], ['stream-json', 'streamJson'], ['dry-run', 'dryRun'], ['help', 'help']]);

function splitFlag(token: string) {
  const eq = token.indexOf('=');
  return eq < 0 ? { name: token.slice(2) } : { name: token.slice(2, eq), inline: token.slice(eq + 1) };
}

function consumeGlobal(token: string, argv: readonly string[], index: number, global: GlobalFlags): number | null {
  if (token === '-h') { global.help = true; return index; }
  if (!token.startsWith('--') || token === '--') return null;
  const { name, inline } = splitFlag(token);
  const boolKey = GLOBAL_BOOLS.get(name);
  if (boolKey) {
    if (inline !== undefined && inline !== 'true' && inline !== 'false') throw new CliUsageError(`--${name} must be true or false`);
    (global as Record<string, unknown>)[boolKey] = inline === undefined ? true : inline === 'true';
    return index;
  }
  const valueKey = GLOBAL_VALUES.get(name);
  if (!valueKey) return null;
  const value = inline ?? argv[index + 1];
  if (value === undefined) throw new CliUsageError(`Missing value for --${name}`);
  (global as Record<string, unknown>)[valueKey] = value;
  return inline !== undefined ? index : index + 1;
}

export function parseArgv(argv: readonly string[]): ParsedInvocation {
  const global: GlobalFlags = { json: false, streamJson: false, dryRun: false, help: false };
  const lead: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const next = consumeGlobal(argv[i]!, argv, i, global);
    if (next !== null) { i = next + 1; continue; }
    if (argv[i]!.startsWith('-')) break;
    lead.push(argv[i++]!);
    if (matchCliCommand(lead) || lead.length >= 2) break;
  }
  const matched = matchCliCommand(lead);
  if (!matched) {
    for (let j = i; j < argv.length; j++) { const next = consumeGlobal(argv[j]!, argv, j, global); if (next !== null) j = next; }
    const g = lead[0] as CliGroup | undefined;
    if (g && CLI_GROUPS.includes(g)) {
      if (lead.length === 1) return { global, group: g, positionals: [], flags: {} };
      throw new CliUsageError(`Unknown ${g} command "${lead.slice(1).join(' ')}". Run "poker ${g} --help".`);
    }
    if (!lead.length) return { global, positionals: [], flags: {} };
    throw new CliUsageError(`Unknown command "${lead.join(' ')}". Run "poker --help".`);
  }
  const command = matched.command;
  const optByFlag = new Map(command.options.map(o => [o.flag, o]));
  const positionals = lead.slice(matched.consumed);
  const flags: Record<string, string | string[] | boolean> = {};
  let rawMode = false;
  for (; i < argv.length; i++) {
    const token = argv[i]!;
    if (!rawMode && token === '--') { rawMode = true; continue; }
    if (!rawMode) {
      const next = consumeGlobal(token, argv, i, global);
      if (next !== null) { i = next; continue; }
    }
    if (!rawMode && token.startsWith('--')) {
      const { name, inline } = splitFlag(token);
      if (name.startsWith('no-') && optByFlag.get(name.slice(3))?.type === 'boolean') { flags[name.slice(3)] = false; continue; }
      const opt = optByFlag.get(name);
      if (!opt) {
        // 22-char base64url share tokens can legitimately start with "--".
        if (command.id === 'viewer get' && positionals.length === 0 && /^[A-Za-z0-9_-]{22}$/.test(token)) { positionals.push(token); continue; }
        throw new CliUsageError(`Unknown option --${name} for "${command.id}". Run "poker ${command.id} --help".`);
      }
      if (opt.type === 'boolean') {
        if (inline !== undefined) {
          if (inline !== 'true' && inline !== 'false') throw new CliUsageError(`--${name} must be true or false`);
          flags[opt.flag] = inline === 'true';
        } else flags[opt.flag] = argv[i + 1] === 'true' || argv[i + 1] === 'false' ? argv[++i] === 'true' : true;
      } else if (opt.type === 'string[]') {
        const val = inline ?? argv[++i];
        if (val === undefined) throw new CliUsageError(`Missing value for --${name}`);
        const prev = Array.isArray(flags[opt.flag]) ? (flags[opt.flag] as string[]) : [];
        if (val.startsWith('[')) {
          let parsed: unknown;
          try { parsed = JSON.parse(val); } catch { parsed = undefined; }
          if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
            flags[opt.flag] = [...prev, ...parsed];
            continue;
          }
        }
        flags[opt.flag] = [...prev, val];
      } else {
        const val = inline ?? argv[++i];
        if (val === undefined) throw new CliUsageError(`Missing value for --${name}`);
        flags[opt.flag] = val;
      }
      continue;
    }
    if (!rawMode && token.startsWith('-') && token !== '-') {
      // Allow hyphen-prefixed positional values (e.g. base64url viewer tokens or negative ask prompts) when a positional slot is open.
      if (positionals.length < command.positional.length) { positionals.push(token); continue; }
      throw new CliUsageError(`Unknown option ${token} for "${command.id}".`);
    }
    positionals.push(token);
  }
  return { global, command, group: command.group, positionals, flags };
}

export function parseHumanMoney(raw: string, currency: string, signed = false): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new CliUsageError(`Enter an amount in ${currency}.`);
  try {
    if (!signed) return parseMoney(trimmed, currency).toString();
    const negative = /^[-−]/.test(trimmed);
    const body = negative || trimmed.startsWith('+') ? trimmed.slice(1).trimStart() : trimmed;
    const minor = parseMoney(body, currency);
    return negative && minor > 0n ? `-${minor.toString()}` : minor.toString();
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : `Invalid amount "${raw}"`);
  }
}

export async function buildCommandInput(
  cmd: CliCommandSpec, positionals: readonly string[], flags: Record<string, string | string[] | boolean>, global: GlobalFlags,
  deps: { readStdin: () => Promise<string>; isStdinTty: boolean; resolveSessionCurrency: (sessionId: string) => Promise<string> },
): Promise<Record<string, unknown>> {
  if (positionals.length > cmd.positional.length) throw new CliUsageError(`Unexpected argument "${positionals[cmd.positional.length]}" for "${cmd.id}".`);
  const input: Record<string, unknown> = {};
  cmd.positional.forEach((field, idx) => { if (positionals[idx] !== undefined) input[field] = positionals[idx]; });
  for (const opt of cmd.options) {
    const raw = flags[opt.flag];
    if (raw === undefined || opt.field.startsWith('_')) continue;
    if (input[opt.field] !== undefined) throw new CliUsageError(`Specify <${opt.field}> positionally or with --${opt.flag}, not both.`);
    if (opt.type === 'boolean') input[opt.field] = Boolean(raw);
    else if (opt.type === 'integer') { const n = Number(raw); if (!Number.isInteger(n)) throw new CliUsageError(`--${opt.flag} must be an integer`); input[opt.field] = n; }
    else if (opt.type === 'string[]') input[opt.field] = Array.isArray(raw) ? raw : [String(raw)];
    else input[opt.field] = opt.nullable && String(raw) === 'null' ? null : String(raw);
  }
  if (flags.unpaid === true) {
    if (flags['paid-now'] !== undefined) throw new CliUsageError('Use either --unpaid or --paid-now, not both.');
    input.paid_now = false;
  }
  for (const mf of cmd.moneyFlags ?? []) {
    const raw = flags[mf.flag];
    if (raw === undefined) continue;
    if (input[mf.targetField] !== undefined) throw new CliUsageError(`Use either --${mf.flag} or --${mf.targetField.replaceAll('_', '-')}, not both.`);
    const str = String(raw);
    if (mf.nullable && str === 'null') { input[mf.targetField] = null; continue; }
    let currency = typeof flags.currency === 'string' ? flags.currency.toUpperCase() : mf.currencyFrom === 'arg' && typeof input.currency === 'string' ? input.currency.toUpperCase() : undefined;
    if (!currency && mf.currencyFrom === 'session') {
      const sid = mf.sessionField ? input[mf.sessionField] : undefined;
      if (typeof sid !== 'string') throw new CliUsageError(`Provide <${mf.sessionField}> or --currency with --${mf.flag}.`);
      currency = await deps.resolveSessionCurrency(sid);
    }
    if (!currency) throw new CliUsageError(`Provide --currency to parse --${mf.flag}.`);
    input[mf.targetField] = parseHumanMoney(str, currency, mf.signed === true);
  }
  if (cmd.opName === 'proposals.create') {
    const filePath = typeof flags['steps-file'] === 'string' ? flags['steps-file'] : typeof flags.file === 'string' ? flags.file : undefined;
    const rawJson = typeof flags['steps-json'] === 'string' ? flags['steps-json']
      : filePath && filePath !== '-' ? await readFile(filePath, 'utf8')
      : filePath === '-' || !deps.isStdinTty ? await deps.readStdin()
      : (() => { throw new CliUsageError('Provide --steps-file <path>, --file <path>, --steps-json <json>, or pipe JSON to stdin.'); })();
    let parsed: unknown;
    try { parsed = JSON.parse(rawJson); } catch { throw new CliUsageError('Proposal input must be valid JSON.'); }
    if (Array.isArray(parsed)) input.steps = parsed;
    else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (obj.steps !== undefined) input.steps = obj.steps;
      if (input.title === undefined && typeof obj.title === 'string') input.title = obj.title;
      if (input.answer === undefined && typeof obj.answer === 'string') input.answer = obj.answer;
    } else throw new CliUsageError('Proposal JSON must be { title, steps } or an array of steps.');
    if (typeof input.title !== 'string' || !input.title.trim()) throw new CliUsageError('Provide --title or include "title" in the proposal JSON.');
    if (!Array.isArray(input.steps)) throw new CliUsageError('Proposal JSON must include a "steps" array.');
  }
  if (cmd.opName === 'proposals.approve' && input.op_id === undefined) input.op_id = randomUUID();
  if (cmd.opName === 'proposals.undo' && global.dryRun) input.dry_run = true;
  if (cmd.id === 'ask send' && input.message === '-') input.message = (await deps.readStdin()).trim();
  if (cmd.source === 'auth' && input.password_stdin === true) {
    if (input.password !== undefined) throw new CliUsageError('Use either --password or --password-stdin, not both.');
    input.password = (await deps.readStdin()).replace(/\r?\n$/, '');
    delete input.password_stdin;
  }
  for (const pos of cmd.positional) if (input[pos] === undefined) throw new CliUsageError(`Missing required argument <${pos}> for "${cmd.id}".`);
  for (const opt of cmd.options) if (opt.required && input[opt.field] === undefined) throw new CliUsageError(`Missing required option --${opt.flag} for "${cmd.id}".`);
  if ((cmd.id === 'auth signup' || cmd.id === 'auth login') && (typeof input.password !== 'string' || !input.password.length)) throw new CliUsageError('Provide --password or --password-stdin.');
  return input;
}
