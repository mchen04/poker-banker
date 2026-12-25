import { ZodError } from 'zod';
import { ApiError } from '../server/errors.js';
import { buildCommandInput, CliUsageError, parseArgv } from './args.js';
import { formatCommandHelp, formatGlobalHelp, formatGroupHelp } from './commands.js';
import { formatOutput } from './format.js';
import { executeAskCommand, executeAuthCommand, executeDbCommand, executeOpCommand, executeViewerCommand, lookupSessionCurrency, resolveMode, type CliIo, type ResolvedMode } from './transport.js';

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv: readonly string[], overrides: Partial<CliIo> = {}): Promise<number> {
  const io: CliIo = {
    stdout: t => { process.stdout.write(t); }, stderr: t => { process.stderr.write(t); },
    readStdin: readProcessStdin, isStdinTty: Boolean(process.stdin.isTTY), env: process.env, ...overrides,
  };
  let mode: ResolvedMode | undefined;
  try {
    const parsed = parseArgv(argv);
    if (parsed.global.help || !parsed.command) {
      io.stdout(`${parsed.command ? formatCommandHelp(parsed.command) : parsed.group ? formatGroupHelp(parsed.group) : formatGlobalHelp()}\n`);
      return 0;
    }
    const cmd = parsed.command;
    mode = await resolveMode(cmd, parsed.global, io.env);
    const input = await buildCommandInput(cmd, parsed.positionals, parsed.flags, parsed.global, {
      readStdin: io.readStdin, isStdinTty: io.isStdinTty,
      resolveSessionCurrency: id => lookupSessionCurrency(mode!, id, parsed.global, io),
    });
    const asJson = parsed.global.json || parsed.global.streamJson;
    if (cmd.source === 'ask') {
      const { result, streamed, interrupted, failed } = await executeAskCommand(mode, cmd.path[1]!, input, parsed.global, io);
      if (!streamed) io.stdout(`${formatOutput(cmd, result, asJson)}\n`);
      return interrupted ? 130 : failed ? 1 : 0;
    }
    const result = cmd.source === 'op' ? await executeOpCommand(mode, cmd.opName!, input, parsed.global, io)
      : cmd.source === 'auth' ? await executeAuthCommand(mode, cmd.path[1]!, input, parsed.global, io)
      : cmd.source === 'viewer' ? await executeViewerCommand(mode, input, io)
      : mode.kind === 'db' ? await executeDbCommand(mode, cmd.path[1]!, parsed.global)
      : (() => { throw new CliUsageError(`"${cmd.id}" requires --db or DATABASE_URL.`); })();
    io.stdout(`${formatOutput(cmd, result, asJson)}\n`);
    return 0;
  } catch (error) {
    const jsonMode = argv.includes('--json') || argv.includes('--stream-json');
    const emitErr = (code: string, message: string, details?: Record<string, unknown>) => {
      io.stderr(jsonMode ? `${JSON.stringify({ error: { code, message, ...(details ? { details } : {}) } })}\n` : `Error (${code}): ${message}\n`);
    };
    if (error instanceof CliUsageError) { emitErr('usage_error', error.message); return 2; }
    if (error instanceof ZodError) { emitErr('invalid_request', error.issues.map(i => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ') || 'Invalid input'); return 2; }
    if (error instanceof ApiError) { emitErr(error.code, error.message, error.details); return 1; }
    emitErr('internal_error', error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    if (mode?.kind === 'db' && mode.pool) await mode.pool.end().catch(() => {});
  }
}

export async function main(argv: readonly string[]): Promise<void> {
  process.exitCode = await runCli(argv);
}
