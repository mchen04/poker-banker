import { z } from 'zod';
import { ApiError } from '../errors.js';
import { MAX_PAGE_LIMIT, OP_LIST, type AnyOpSpec } from '../ops/index.js';
import { unmarked } from './outside.js';

export const PAGE_ROWS = MAX_PAGE_LIMIT;
const SMALL_ENUM_MAX = 5;
type Schema = Record<string, unknown> & { enum?: unknown[]; anyOf?: Schema[]; items?: Schema; properties?: Record<string, Schema>; required?: string[]; type?: string | string[]; description?: string; default?: unknown };
export type CommandKind = 'read' | 'change';
export type Command = { path: string; kind: CommandKind; op: AnyOpSpec; args: Record<string, Schema>; required: Set<string> };

let cachedCommands: Command[] | undefined;
export function commands(): Command[] {
  return cachedCommands ??= OP_LIST.filter(op => (op.kind === 'read' && op.assistant === 'read') || (op.kind === 'mutation' && op.assistant === 'propose')).map(op => {
    const schema = z.toJSONSchema(op.input, { io: 'input', unrepresentable: 'any' }) as { properties?: Record<string, Schema>; required?: string[] };
    return { path: op.cli.path.join(' '), kind: op.kind === 'read' ? 'read' : 'change', op, args: schema.properties ?? {}, required: new Set(schema.required) };
  });
}
const allowed = (s: Schema): unknown[] | undefined => s.enum ?? s.anyOf?.find(p => p.enum)?.enum;
const plain = (name: string) => name.toLowerCase().replace(/[^a-z]+/g, ' ').trim().replace(/^poker /, '');

export function usage({ path, args, required }: Command): string {
  return [path, ...Object.entries(args).map(([n, s]) => { const v = allowed(s); const shown = v && v.length <= SMALL_ENUM_MAX ? `${n}=${v.join('|')}` : n; return required.has(n) ? `<${shown}>` : `[${shown}]`; })].join(' ');
}
export const commandList = (): string => commands().map(cmd => `${usage(cmd)} - ${cmd.op.summary}`).join('\n');

function typeOf(schema: Schema): string {
  if (schema.enum) return schema.enum.map(v => JSON.stringify(v)).join('|');
  if (schema.anyOf) return [...new Set(schema.anyOf.map(typeOf))].join('|');
  if (schema.type === 'array') return `list of ${typeOf(schema.items ?? {})}`;
  if (schema.properties) return `{${Object.entries(schema.properties).map(([n, p]) => `${n}${schema.required?.includes(n) ? '' : '?'}: ${typeOf(p)}`).join(', ')}}`;
  return [schema.type ?? 'any'].flat().join('|');
}

function example({ path, op, args }: Command): string | undefined {
  for (const line of op.cli.examples) {
    const words = [...line.matchAll(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)].map(([w]) => w.replace(/^"([^"]*)"$|^'([^']*)'$/, '$1$2'));
    if (words.slice(0, 1 + op.cli.path.length).join(' ') !== `poker ${path}`) continue;
    const rest = words.slice(1 + op.cli.path.length), given: Record<string, unknown> = {};
    for (const pos of op.cli.positional) { const val = rest.shift(); if (val !== undefined) given[pos] = val; }
    for (let word = rest.shift(); word; word = rest.shift()) {
      const name = word.replace(/^--(no-)?/, '').replaceAll('-', '_'), schema = args[name];
      if (!schema) continue;
      const type = typeOf(schema);
      if (type === 'boolean') given[name] = rest[0] === 'true' || rest[0] === 'false' ? rest.shift() === 'true' : !word.startsWith('--no-');
      else { const raw = rest.shift(); if (raw !== undefined) given[name] = raw === 'null' ? null : /^(integer|number)$/.test(type) ? Number(raw) : raw; }
    }
    if (op.input.safeParse(given).success || line.includes('<')) return JSON.stringify({ command: path, args: given });
  }
  return undefined;
}

export function helpFor(asked: string): string {
  const words = plain(asked);
  const found = commands().filter(({ path, op }) => words && (`${plain(path)} `.startsWith(`${words} `) || plain(op.name) === words));
  if (!found.length) throw new ApiError(400, 'invalid_request', `There is no command or group "${asked}".`, { groups: [...new Set(commands().map(({ op }) => op.cli.path[0]))] });
  return found.map(cmd => {
    const lines = Object.entries(cmd.args).map(([n, s]) => `  ${n}${cmd.required.has(n) ? ' (required)' : ''}: ${typeOf(s)}${s.description ? ` - ${s.description}` : ''}`);
    const shown = example(cmd);
    return [`${cmd.path} (use with ${cmd.kind === 'read' ? 'read' : 'propose'}): ${cmd.op.summary}.`, ...(lines.length ? lines : ['  no arguments']), ...(shown ? [`  example: ${shown}`] : [])].join('\n');
  }).join('\n');
}

export function findCommand(name: unknown, kind: CommandKind): Command {
  const words = plain(String(name ?? '')), offered = commands();
  const named = offered.filter(cmd => words === plain(cmd.path) || words === plain(cmd.op.name));
  const match = named.find(c => c.kind === kind);
  if (match) return match;
  if (named.length) throw new ApiError(400, 'invalid_request', kind === 'read' ? `"${named[0]!.path}" changes something. Put it in propose.` : `"${named[0]!.path}" only looks something up. Use it with read.`);
  if (OP_LIST.some(op => words === plain(op.cli.path.join(' ')) || words === plain(op.name))) throw new ApiError(403, 'assistant_operation_forbidden', `You cannot use "${String(name)}". Only the banker can do that in the app.`);
  const wanted = words.split(' ');
  const close = offered.map(({ path }) => ({ path, shared: plain(path).split(' ').filter(w => wanted.includes(w)).length })).filter(c => c.shared > 0).sort((a, b) => b.shared - a.shared).slice(0, 4);
  throw new ApiError(400, 'invalid_request', `There is no command "${String(name)}".`, { did_you_mean: close.map(c => c.path) });
}

export const wrong = (command: Command, message: string) => new ApiError(400, 'invalid_request', message, { usage: usage(command) });
export function readArgs(command: Command, raw: unknown): Record<string, unknown> {
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) throw wrong(command, 'args must be a JSON object.');
  const args = Object.fromEntries(Object.entries(unmarked(raw ?? {}) as Record<string, unknown>).map(([k, v]) => [k.replace(/^--/, '').replaceAll('-', '_'), v]));
  const extra = Object.keys(args).filter(k => !Object.hasOwn(command.args, k));
  if (extra.length) throw wrong(command, `Unknown argument: ${extra.join(', ')}.`);
  if (command.kind === 'read' && command.args.limit && typeof args.limit === 'number' && args.limit > PAGE_ROWS) args.limit = PAGE_ROWS;
  return args;
}
export function checkReadArgs(command: Command, args: Record<string, unknown>): void {
  const parsed = command.op.input.safeParse(args);
  if (!parsed.success) throw wrong(command, parsed.error.issues.map(i => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ') || 'Invalid arguments.');
}
