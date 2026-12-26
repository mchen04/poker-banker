import { z } from 'zod';
import { OP_LIST, type AnyOpSpec, type AssistantPolicy, type OpName } from '../server/ops/index.js';

export type CliGroup = 'sessions' | 'seats' | 'entries' | 'players' | 'suggestions' | 'proposals' | 'ask' | 'auth' | 'viewer' | 'db';
export type RouteRef = { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string };
export type OptionType = 'string' | 'string[]' | 'integer' | 'boolean';
export type CliOptionSpec = { flag: string; field: string; type: OptionType; required?: boolean; nullable?: boolean; enumValues?: readonly string[]; description: string };
export type MoneyFlagSpec = { flag: string; targetField: string; signed?: boolean; currencyFrom: 'arg' | 'session'; sessionField?: string; nullable?: boolean; description: string };
export type CliCommandSpec = {
  id: string; path: readonly string[]; group: CliGroup; kind: 'read' | 'mutation';
  source: 'op' | 'ask' | 'auth' | 'viewer' | 'db'; opName?: OpName; assistant: AssistantPolicy | 'not_offered';
  summary: string; positional: readonly string[]; options: readonly CliOptionSpec[];
  moneyFlags?: readonly MoneyFlagSpec[]; examples: readonly string[]; routes: readonly RouteRef[]; undoSummary: string;
};

type JsonSchema = { type?: string | string[]; enum?: unknown[]; anyOf?: JsonSchema[]; properties?: Record<string, JsonSchema>; required?: string[]; description?: string };
const r = (method: RouteRef['method'], path: string): RouteRef => ({ method, path });
const o = (flag: string, field: string, type: OptionType, description: string, extra: Partial<CliOptionSpec> = {}): CliOptionSpec => ({ flag, field, type, description, ...extra });

const OP_ROUTES: Record<OpName, readonly RouteRef[]> = {
  'sessions.list': [r('GET', '/api/sessions')], 'sessions.deleted': [r('GET', '/api/sessions/deleted')], 'sessions.get': [r('GET', '/api/sessions/:id')],
  'sessions.create': [r('POST', '/api/sessions')], 'sessions.update': [r('PATCH', '/api/sessions/:id')], 'sessions.start': [r('POST', '/api/sessions/:id/start')],
  'sessions.timing': [r('PATCH', '/api/sessions/:id/timing')], 'sessions.close': [r('POST', '/api/sessions/:id/close')], 'sessions.reopen': [r('POST', '/api/sessions/:id/reopen')],
  'sessions.share': [r('POST', '/api/sessions/:id/share')], 'sessions.delete': [r('POST', '/api/sessions/:id/delete')], 'sessions.restore': [r('POST', '/api/sessions/:id/restore')],
  'seats.add': [r('POST', '/api/sessions/:id/players')], 'seats.remove': [r('POST', '/api/sessions/:id/players/:player_id/remove')], 'seats.restore': [r('POST', '/api/sessions/:id/players/:player_id/restore')],
  'entries.list': [r('POST', '/api/ops/entries.list')], 'entries.add': [r('POST', '/api/sessions/:id/entries')],
  'entries.edit': [r('POST', '/api/sessions/:id/entries/:entry_id/void')], 'entries.delete': [r('POST', '/api/sessions/:id/entries/:entry_id/void')],
  'entries.restore': [r('POST', '/api/sessions/:id/entries/:entry_id/restore')], 'entries.undo': [r('POST', '/api/sessions/:id/entries/:entry_id/undo')],
  'players.list': [r('GET', '/api/players')], 'players.deleted': [r('GET', '/api/players/deleted')], 'players.get': [r('GET', '/api/players/:id')],
  'players.report': [r('GET', '/api/players/:id/report')], 'players.create': [r('POST', '/api/players')], 'players.rename': [r('PATCH', '/api/players/:id')],
  'players.delete': [r('POST', '/api/players/:id/delete')], 'players.restore': [r('POST', '/api/players/:id/restore')], 'suggestions.list': [r('GET', '/api/suggestions')],
  'proposals.create': [r('POST', '/api/ops/proposals.create')], 'proposals.list': [r('POST', '/api/ops/proposals.list')], 'proposals.show': [r('POST', '/api/ops/proposals.show')],
  'proposals.approve': [r('POST', '/api/ops/proposals.approve')], 'proposals.cancel': [r('POST', '/api/ops/proposals.cancel')], 'proposals.undo': [r('POST', '/api/ops/proposals.undo')],
};

const OP_UNDO: Record<OpName, string> = {
  'sessions.list': '—', 'sessions.deleted': '—', 'sessions.get': '—', 'suggestions.list': '—',
  'sessions.create': 'Soft-delete game (+ new players)', 'sessions.update': 'Restore prior fields + event', 'sessions.start': 'Restore unset start + event',
  'sessions.timing': 'Restore prior times + event', 'sessions.close': 'Reopen + restore end + event', 'sessions.reopen': 'Restore closed state + event',
  'sessions.share': 'Restore prior link state', 'sessions.delete': 'Restore game (link stays off)', 'sessions.restore': 'Re-delete game',
  'seats.add': 'Un-seat/mark removed + soft-delete new player', 'seats.remove': 'Re-seat + append restore rows', 'seats.restore': 'Re-remove + append void rows',
  'entries.list': '—', 'entries.add': 'Append void rows (+ timer restore if auto-started)', 'entries.edit': 'Void replacement + restore original',
  'entries.delete': 'Append restore row', 'entries.restore': 'Append void row', 'entries.undo': 'Not offered (jobs use proposals undo)',
  'players.list': '—', 'players.deleted': '—', 'players.get': '—', 'players.report': '—',
  'players.create': 'Soft-delete player', 'players.rename': 'Restore prior name + events', 'players.delete': 'Restore player', 'players.restore': 'Re-delete if unseated',
  'proposals.create': '—', 'proposals.list': '—', 'proposals.show': '—', 'proposals.approve': 'Use proposals undo within 7 days', 'proposals.cancel': '—', 'proposals.undo': 'Idempotent',
};

const OP_MONEY_FLAGS: Partial<Record<OpName, readonly MoneyFlagSpec[]>> = {
  'sessions.create': [{ flag: 'big-blind', targetField: 'big_blind_minor', currencyFrom: 'arg', nullable: true, description: 'Big blind in currency units (parsed via parseMoney)' }],
  'sessions.update': [{ flag: 'big-blind', targetField: 'big_blind_minor', currencyFrom: 'session', sessionField: 'id', nullable: true, description: 'Big blind in currency units (or null)' }],
  'sessions.close': [{ flag: 'accept-discrepancy', targetField: 'accept_discrepancy_minor', signed: true, currencyFrom: 'session', sessionField: 'id', description: 'Signed chip discrepancy in currency units (e.g. -$20)' }],
  'entries.add': [{ flag: 'amount', targetField: 'amount_minor', currencyFrom: 'session', sessionField: 'session_id', description: 'Amount in currency units (e.g. $100, parsed via parseMoney)' }],
  'entries.edit': [{ flag: 'replacement-amount', targetField: 'replacement_amount_minor', currencyFrom: 'session', sessionField: 'session_id', description: 'Replacement amount in currency units (parsed via parseMoney)' }],
};

const EXTRA_OP_OPTIONS: Partial<Record<OpName, readonly CliOptionSpec[]>> = {
  'sessions.update': [o('currency', '_currency', 'string', 'ISO currency override for --big-blind')],
  'sessions.close': [o('currency', '_currency', 'string', 'ISO currency override for --accept-discrepancy')],
  'entries.add': [o('currency', '_currency', 'string', 'ISO currency override for --amount'), o('unpaid', '_unpaid', 'boolean', 'Shorthand for --paid-now false')],
  'entries.edit': [o('currency', '_currency', 'string', 'ISO currency override for --replacement-amount')],
  'proposals.create': [
    o('steps-file', '_steps_file', 'string', 'JSON file with { title?, answer?, steps } or steps array (- for stdin)'),
    o('file', '_file', 'string', 'Alias for --steps-file (path or - for stdin)'),
    o('steps-json', '_steps_json', 'string', 'Inline proposal or steps JSON'),
  ],
};

function optionMeta(schema: JsonSchema): { type: OptionType; nullable: boolean; enumValues?: string[] } {
  const parts = schema.anyOf ?? [schema];
  const nullable = parts.some(p => p.type === 'null' || (Array.isArray(p.type) && p.type.includes('null')));
  const core = parts.find(p => p.type !== 'null') ?? schema;
  const types = Array.isArray(core.type) ? core.type.filter(t => t !== 'null') : [core.type];
  const rawEnum = core.enum ?? parts.find(p => p.enum)?.enum;
  return {
    type: types.includes('boolean') ? 'boolean' : types.includes('integer') ? 'integer' : types.includes('array') ? 'string[]' : 'string',
    nullable,
    enumValues: rawEnum?.every(v => typeof v === 'string') ? (rawEnum as string[]) : undefined,
  };
}

function opToCliCommand(op: AnyOpSpec): CliCommandSpec {
  const name = op.name as OpName;
  const json = z.toJSONSchema(op.input, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  const reqSet = new Set(json.required ?? []), posSet = new Set(op.cli.positional);
  const moneyFlags = OP_MONEY_FLAGS[name];
  const options: CliOptionSpec[] = [];
  for (const [field, schema] of Object.entries(json.properties ?? {})) {
    if (posSet.has(field) || (name === 'proposals.create' && field === 'steps')) continue;
    const meta = optionMeta(schema);
    const required = reqSet.has(field) && !(name === 'proposals.approve' && field === 'op_id') && !(name === 'proposals.create' && field === 'title') && !moneyFlags?.some(m => m.targetField === field);
    options.push({ flag: field.replaceAll('_', '-'), field, type: meta.type, required, nullable: meta.nullable, enumValues: meta.enumValues, description: schema.description ?? field });
  }
  for (const mf of moneyFlags ?? []) options.push(o(mf.flag, `_money_${mf.targetField}`, 'string', mf.description, { nullable: mf.nullable }));
  for (const extra of EXTRA_OP_OPTIONS[name] ?? []) options.push(extra);
  return {
    id: op.cli.path.join(' '), path: op.cli.path, group: op.group as CliGroup, kind: op.kind, source: 'op', opName: name,
    assistant: op.assistant, summary: op.summary, positional: op.cli.positional, options, moneyFlags, examples: op.cli.examples,
    routes: OP_ROUTES[name], undoSummary: OP_UNDO[name],
  };
}

const extra = (
  path: readonly string[], kind: 'read' | 'mutation', source: CliCommandSpec['source'], assistant: CliCommandSpec['assistant'],
  summary: string, positional: readonly string[], options: readonly CliOptionSpec[], examples: readonly string[], routes: readonly RouteRef[], undoSummary = 'Never offered to assistant',
): CliCommandSpec => ({ id: path.join(' '), path, group: path[0] as CliGroup, kind, source, assistant, summary, positional, options, examples, routes, undoSummary });

const EXTRA_COMMANDS: readonly CliCommandSpec[] = [
  extra(['ask', 'send'], 'mutation', 'ask', 'deny', 'Send a message to the assistant with SSE streaming and Ctrl-C stop', ['message'], [o('message', 'message', 'string', 'Message text (- reads stdin)'), o('turn-id', 'turn_id', 'string', 'Optional UUID for idempotency or stop')], ['poker ask send "Who owes the bank?"', 'poker ask send "Start Friday Night" --stream-json'], [r('POST', '/api/chat/stream')]),
  extra(['ask', 'stop'], 'mutation', 'ask', 'deny', 'Stop an active assistant turn durably', ['turn_id'], [o('turn-id', 'turn_id', 'string', 'Running turn UUID')], ['poker ask stop <turn-id>'], [r('POST', '/api/chat/stop')]),
  extra(['ask', 'history'], 'read', 'ask', 'deny', 'Read assistant chat history with keyset paging', [], [o('limit', 'limit', 'integer', 'Messages per page (1-200)'), o('page-token', 'page_token', 'string', 'Opaque page token')], ['poker ask history --limit 20'], [r('GET', '/api/chat/history')]),
  extra(['ask', 'clear'], 'mutation', 'ask', 'deny', 'Clear assistant chat history for the signed-in banker', [], [], ['poker ask clear'], [r('POST', '/api/chat/clear')]),
  extra(['ask', 'status'], 'read', 'ask', 'deny', 'Check assistant availability, router health, and daily turn usage', [], [], ['poker ask status'], [r('GET', '/api/chat/status')]),
  extra(['auth', 'signup'], 'mutation', 'auth', 'not_offered', 'Create a banker account and print one-time recovery codes', [], [o('username', 'username', 'string', 'Banker username (3-32 chars)', { required: true }), o('password', 'password', 'string', 'Password (10-256 chars)'), o('password-stdin', 'password_stdin', 'boolean', 'Read password from stdin')], ['poker auth signup --username justin --password-stdin'], [r('POST', '/api/auth/signup')]),
  extra(['auth', 'login'], 'mutation', 'auth', 'not_offered', 'Sign in as a banker and store the session cookie', [], [o('username', 'username', 'string', 'Banker username', { required: true }), o('password', 'password', 'string', 'Password'), o('password-stdin', 'password_stdin', 'boolean', 'Read password from stdin'), o('bootstrap', 'bootstrap', 'boolean', 'Include initial sessions snapshot')], ['poker auth login --username justin --password-stdin'], [r('POST', '/api/auth/login')]),
  extra(['auth', 'logout'], 'mutation', 'auth', 'not_offered', 'Sign out, revoke server session, and clear stored session file', [], [], ['poker auth logout'], [r('POST', '/api/auth/logout')]),
  extra(['auth', 'status'], 'read', 'auth', 'not_offered', 'Show the currently signed-in banker account', [], [o('bootstrap', 'bootstrap', 'boolean', 'Include initial sessions snapshot')], ['poker auth status'], [r('GET', '/api/auth/me')]),
  extra(['auth', 'recover'], 'mutation', 'auth', 'not_offered', 'Reset a banker password with a one-time recovery code', [], [o('username', 'username', 'string', 'Banker username', { required: true }), o('recovery-code', 'recovery_code', 'string', 'One-time recovery code', { required: true }), o('new-password', 'new_password', 'string', 'New password (10-256 chars)', { required: true })], ['poker auth recover --username justin --recovery-code <code> --new-password <pass>'], [r('POST', '/api/auth/recover')]),
  extra(['auth', 'password'], 'mutation', 'auth', 'not_offered', 'Change the signed-in banker password and revoke other sessions', [], [o('current-password', 'current_password', 'string', 'Current password', { required: true }), o('new-password', 'new_password', 'string', 'New password (10-256 chars)', { required: true })], ['poker auth password --current-password <old> --new-password <new>'], [r('POST', '/api/auth/password')]),
  extra(['auth', 'recovery-codes'], 'mutation', 'auth', 'not_offered', 'Regenerate ten one-time recovery codes for the signed-in banker', [], [o('password', 'password', 'string', 'Current password', { required: true })], ['poker auth recovery-codes --password <current>'], [r('POST', '/api/auth/recovery-codes')]),
  extra(['viewer', 'get'], 'read', 'viewer', 'not_offered', 'Fetch a shared read-only viewer game without banker login', ['token'], [o('since', 'since', 'string', 'Optional revision for unchanged check')], ['poker viewer get <22-char-token>'], [r('GET', '/api/view/:token')], 'Viewers never see Ask'),
  extra(['db', 'status'], 'read', 'db', 'not_offered', 'Check applied and pending Postgres migrations', [], [], ['poker db status --db postgres://127.0.0.1:55432/postgres'], []),
  extra(['db', 'migrate'], 'mutation', 'db', 'not_offered', 'Apply pending Postgres migrations in order', [], [], ['poker db migrate --db postgres://127.0.0.1:55432/postgres'], []),
];

export const CLI_COMMANDS: readonly CliCommandSpec[] = [...OP_LIST.map(opToCliCommand), ...EXTRA_COMMANDS];
export const CLI_GROUPS: readonly CliGroup[] = ['sessions', 'seats', 'entries', 'players', 'suggestions', 'proposals', 'ask', 'auth', 'viewer', 'db'];

export function matchCliCommand(tokens: readonly string[]): { command: CliCommandSpec; consumed: number } | undefined {
  for (const cmd of CLI_COMMANDS) {
    if (cmd.path.length <= tokens.length && cmd.path.every((part, i) => tokens[i] === part)) return { command: cmd, consumed: cmd.path.length };
  }
  return undefined;
}

export function formatGlobalHelp(): string {
  return [
    'Usage: poker <group> [command] [args] [options]', '',
    'Global options:',
    '  --db <url>            Direct local Postgres mode (or POKER_DB / DATABASE_URL)',
    '  --api-url <url>       Remote HTTP mode (or POKER_API_URL; redirects blocked)',
    '  --banker <name|id>    Banker username or UUID in --db mode (or POKER_BANKER)',
    '  --session-file <path> Session cookie file (default ~/.config/poker-banker/session.json)',
    '  --cookie <header>     Explicit pb_session cookie for HTTP mode',
    '  --banker-id <uuid>    Expected banker UUID (X-PB-Expected-Banker-ID)',
    '  --json | --stream-json  JSON or NDJSON streaming output',
    '  --dry-run             Validate/rehearse mutations without saving',
    '  -h, --help            Show CLI, group, or command help', '',
    'Command groups:',
    ...CLI_GROUPS.map(g => `  ${g.padEnd(13)} ${CLI_COMMANDS.filter(c => c.group === g).map(c => c.path.slice(1).join(' ') || '(default)').join(', ')}`),
  ].join('\n');
}

export const formatGroupHelp = (group: CliGroup): string =>
  [`Usage: poker ${group} <command> [args] [options]`, '', ...CLI_COMMANDS.filter(c => c.group === group).map(c => `  ${c.id.padEnd(22)} ${c.summary}`)].join('\n');

export function formatCommandHelp(cmd: CliCommandSpec): string {
  const pos = cmd.positional.map(p => `<${p}>`).join(' ');
  const lines = [`Usage: poker ${cmd.id}${pos ? ` ${pos}` : ''} [options]`, '', cmd.summary];
  if (cmd.options.length) {
    lines.push('', 'Options:', ...cmd.options.map(opt => {
      const val = opt.type === 'boolean' ? '' : opt.enumValues ? ` <${opt.enumValues.join('|')}>` : opt.type === 'string[]' ? ' <string>...' : ` <${opt.type}>`;
      return `  --${(opt.flag + val).padEnd(28)} ${opt.description}${opt.required ? ' (required)' : ''}`;
    }));
  }
  if (cmd.examples.length) lines.push('', 'Examples:', ...cmd.examples.map(e => `  ${e}`));
  return lines.join('\n');
}
