import { closeOwnedServer } from '../scripts/close-server';
import { spawn } from './processes';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createPool } from '../src/server/db';
import { stopOwnedProcess, withShutdownDeadline } from '../scripts/owned-process';
import { testDatabase } from './database';

let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => { database = await testDatabase(); });
afterAll(async () => { await database?.stop(); });

it('handles an idle backend termination without an uncaught exception and reconnects for the next query', async () => {
  const script = `
    import { createPool } from './src/server/db.ts';
    import { withShutdownDeadline } from './scripts/owned-process.ts';
    let pool;
    let closing;
    const close = () => closing ??= withShutdownDeadline('Idle pool test shutdown', () => pool?.end());
    process.once('SIGTERM', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
    const uncaught = [];
    const logged = [];
    process.on('uncaughtException', error => { uncaught.push(error.code ?? 'unknown'); });
    console.error = (...values) => { logged.push(values.map(value => typeof value === 'string' ? value : '<non-string>')); };
    process.once('message', async input => {
      try {
        pool = createPool(input.connectionString);
        const client = await pool.connect();
        const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
        const ended = new Promise(resolve => client.once('end', resolve));
        client.release();
        process.send({ type: 'ready', pid: rows[0].pid });
        await ended;
        await new Promise(resolve => setImmediate(resolve));
        const next = await pool.query('SELECT 1 AS value, pg_backend_pid() AS pid');
        await close();
        process.send({ type: 'result', uncaught, logged, ...next.rows[0], poolEnded: pool.ended });
      } catch (error) {
        process.send({ type: 'failed', code: error.code ?? 'unknown' });
      } finally { try { await close(); } catch { process.exitCode = 1; } process.disconnect(); }
    });
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(10000) });
    child.send({ connectionString: database.pool.options.connectionString });
    const [first] = await ready as [{ type: string; pid: number }];
    expect(first.type).toBe('ready');
    const finished = once(child, 'message', { signal: AbortSignal.timeout(10000) });
    const killed = await database.pool.query('SELECT pg_terminate_backend($1) AS terminated', [first.pid]);
    expect(killed.rows[0].terminated).toBe(true);
    const [result] = await finished as [{ type: string; uncaught: string[]; logged: string[][]; value: number; pid: number; poolEnded: boolean }];
    expect(result.type).toBe('result');
    expect(result.uncaught).toEqual([]);
    expect(result.logged).toEqual([['57P01']]);
    expect(result.value).toBe(1);
    expect(result.pid).not.toBe(first.pid);
    expect(result.poolEnded).toBe(true);
  } finally { await stopOwnedProcess(child); }
});

it('logs only the error code or a fixed safe message without exposing error or connection details', async () => {
  const pool = createPool(database.pool.options.connectionString);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const message = `must-not-log ${database.pool.options.connectionString}`;
    expect(() => pool.emit('error', Object.assign(new Error(message), { code: '57P01' }))).not.toThrow();
    expect(log).toHaveBeenLastCalledWith('57P01');
    expect(() => pool.emit('error', new Error(message))).not.toThrow();
    expect(log).toHaveBeenLastCalledWith('Database connection error');
    expect(() => pool.emit('error', Object.assign(new Error(message), { code: message }))).not.toThrow();
    expect(log).toHaveBeenLastCalledWith('Database connection error');
    expect(() => pool.emit('error', Object.assign(new Error(message), { code: 'ECONNRESET' }))).not.toThrow();
    expect(log).toHaveBeenLastCalledWith('ECONNRESET');
    expect(log.mock.calls.flat().every(value => typeof value === 'string' && !value.includes('must-not-log') && !value.includes('postgresql://'))).toBe(true);
    log.mockImplementationOnce(() => { throw new Error('Log sink unavailable'); });
    expect(() => pool.emit('error', Object.assign(new Error(message), { code: '57P01' }))).not.toThrow();
  } finally { try { await withShutdownDeadline('Test pool shutdown', () => pool.end()); } finally { log.mockRestore(); } }
});

it.each([0, 1])('ends the local app child pool before its embedded database when the child exits %s', async childExit => {
  const directory = await mkdtemp(resolve('.cache/db-launcher-'));
  const marker = resolve(directory, 'child-stopped.json');
  const diagnostics = resolve(directory, 'launcher-exit.json');
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await closeOwnedServer(server);
  const script = `
    import { writeFile } from 'node:fs/promises';
    import { withShutdownDeadline } from ${JSON.stringify(new URL('../scripts/owned-process.ts', import.meta.url).href)};
    import { createPool } from ${JSON.stringify(new URL('../src/server/db.ts', import.meta.url).href)};
    const pool = createPool();
    await pool.query('SELECT 1');
    process.on('SIGTERM', () => { void (async () => {
      const result = await withShutdownDeadline('Test shutdown query', () => pool.query('SELECT 1 AS value'));
      await withShutdownDeadline('Test pool shutdown', () => pool.end());
      await withShutdownDeadline('Test shutdown marker', () => writeFile(${JSON.stringify(marker)}, JSON.stringify({ value: result.rows[0].value, ended: pool.ended })));
      process.exit(${childExit});
    })().catch(() => process.exit(1)); });
    console.log('APP_READY:' + process.pid);
  `;
  const launcher = `
    import { writeFileSync } from 'node:fs';
    const rejected = [];
    process.on('unhandledRejection', error => rejected.push(error instanceof Error ? error.message : 'Unknown failure'));
    process.on('exit', code => writeFileSync(${JSON.stringify(diagnostics)}, JSON.stringify({ code, rejected })));
    await import(${JSON.stringify(new URL('../scripts/db-local.ts', import.meta.url).href)});
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', launcher, 'db-local', process.execPath, '--import', 'tsx', '--input-type=module', '-e', script], { cwd: directory, env: { ...process.env, PG_LOCAL_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let appPid: number | undefined;
  let output = '';
  let diagnosticsOutput = '';
  const ready = new Promise<void>((done, reject) => {
    child.stdout!.on('data', chunk => { output += String(chunk); const match = /APP_READY:(\d+)/.exec(output); if (match) { appPid = Number(match[1]); done(); } });
    child.once('error', reject);
    child.once('exit', () => { if (!appPid) reject(new Error('Local app exited before readiness')); });
  });
  child.stderr!.on('data', bytes => { diagnosticsOutput += String(bytes); });
  try {
    await ready;
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
    child.kill('SIGTERM');
    const [code] = await exited;
    expect(JSON.parse(await readFile(diagnostics, 'utf8')), diagnosticsOutput).toEqual({ code: childExit, rejected: [] });
    expect(code).toBe(childExit);
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({ value: 1, ended: true });
  } finally {
    try { await stopOwnedProcess(child).catch(error => { if (child.exitCode !== childExit) throw error; }); }
    finally { await withShutdownDeadline('Test directory cleanup', () => rm(directory, { recursive: true, force: true })); }
  }
});

it('ends a live migration pool before PostgreSQL when local startup is cancelled', async () => {
  const directory = await mkdtemp(resolve('.cache/db-launcher-'));
  const marker = resolve(directory, 'migration-ended.json');
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await closeOwnedServer(server);
  const script = `
    import pg from 'pg';
    import { writeFile } from 'node:fs/promises';
    import { withShutdownDeadline } from ${JSON.stringify(new URL('../scripts/owned-process.ts', import.meta.url).href)};
    let release;
    const held = new Promise(done => { release = done; });
    process.on('message', message => { if (message === 'continue') release(); });
    process.on('SIGTERM', () => process.send({ type: 'cancelled' }));
    const Pool = pg.Pool;
    let first = true;
    pg.Pool = class extends Pool {
      connect(...args) {
        if (args.length) return super.connect(...args);
        return (async () => {
          const client = await super.connect();
          if (first) { first = false; process.send({ type: 'migration' }); await held; }
          return client;
        })();
      }
      async end() {
        const result = await withShutdownDeadline('Test shutdown query', () => this.query('SELECT 1 AS value'));
        await withShutdownDeadline('Test pool shutdown', () => super.end());
        await withShutdownDeadline('Test shutdown marker', () => writeFile(${JSON.stringify(marker)}, JSON.stringify({ value: result.rows[0].value, ended: this.ended })));
      }
    };
    await import(${JSON.stringify(new URL('../scripts/db-local.ts', import.meta.url).href)});
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: directory, env: { ...process.env, PG_LOCAL_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let diagnosticsOutput = '';
  child.stderr!.on('data', bytes => { diagnosticsOutput += String(bytes); });
  try {
    const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(10000) }) as [{ type: string }];
    expect(ready.type).toBe('migration');
    const cancelled = once(child, 'message', { signal: AbortSignal.timeout(10000) });
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
    child.kill('SIGTERM');
    expect((await cancelled)[0]).toEqual({ type: 'cancelled' });
    child.send('continue');
    expect((await exited)[0], diagnosticsOutput).toBe(0);
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({ value: 1, ended: true });
  } finally {
    try {
      if (child.connected) child.send('continue', () => {});
      if (child.exitCode === null && child.signalCode === null) await stopOwnedProcess(child);
    } finally { await withShutdownDeadline('Test directory cleanup', () => rm(directory, { recursive: true, force: true })); }
  }
});

async function availablePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer());
  try {
    await Promise.all(servers.map(server => new Promise<void>(done => server.listen(0, '127.0.0.1', done))));
    return servers.map(server => (server.address() as { port: number }).port);
  } finally {
    await Promise.all(servers.map(server => closeOwnedServer(server)));
  }
}

async function launchLocalDatabase(cwd: string, port: number, env: NodeJS.ProcessEnv = process.env) {
  const appScript = `
    import { access } from 'node:fs/promises';
    import { join } from 'node:path';
    import { createPool } from ${JSON.stringify(new URL('../src/server/db.ts', import.meta.url).href)};
    import { withShutdownDeadline } from ${JSON.stringify(new URL('../scripts/owned-process.ts', import.meta.url).href)};
    const pool = createPool();
    const { rows } = await pool.query("SELECT current_setting('unix_socket_directories') AS socket_dir");
    const socketDir = rows[0].socket_dir;
    const socketPath = join(socketDir, '.s.PGSQL.' + process.env.PG_LOCAL_PORT);
    await access(socketPath);
    process.on('SIGTERM', () => {
      void withShutdownDeadline('Test pool shutdown', () => pool.end()).then(() => process.exit(0), () => process.exit(1));
    });
    console.log('SOCKET_READY:' + JSON.stringify({ socketDir, socketPath }));
  `;
  const tsxLoader = new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
  const child = spawn(
    process.execPath,
    ['--import', tsxLoader, fileURLToPath(new URL('../scripts/db-local.ts', import.meta.url)), process.execPath, '--import', tsxLoader, '--input-type=module', '-e', appScript],
    { cwd, env: { ...env, PG_LOCAL_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  let diagnostics = '';
  child.stderr!.on('data', chunk => { diagnostics += String(chunk); });
  const info = await new Promise<{ socketDir: string; socketPath: string }>((done, reject) => {
    child.stdout!.on('data', chunk => {
      output += String(chunk);
      const match = /SOCKET_READY:(\{[^\n]+\})/.exec(output);
      if (match) done(JSON.parse(match[1]!) as { socketDir: string; socketPath: string });
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`Local database exited before readiness (${code ?? signal}): ${diagnostics}`)));
  });
  return { child, port, ...info, diagnostics: () => diagnostics };
}

it('gives concurrent local databases isolated short socket paths across long and short working folders', async () => {
  const longRoot = await mkdtemp(resolve('.cache/db-launcher-'));
  const longDir = join(longRoot, 'long-working-folder-segment', 'long-working-folder-segment', 'long-working-folder-segment', 'workspace');
  const shortDir = await mkdtemp(join('/tmp', 'pb-short-'));
  await mkdir(longDir, { recursive: true });
  expect(Buffer.byteLength(join(longDir, '.local-db', '.s.PGSQL.55432'))).toBeGreaterThan(108);
  expect(Buffer.byteLength(join(shortDir, '.local-db', '.s.PGSQL.55432'))).toBeLessThan(80);
  const [longPort, shortPort] = await availablePorts(2);
  const runs: Awaited<ReturnType<typeof launchLocalDatabase>>[] = [];
  let verifyPool: ReturnType<typeof createPool> | undefined;
  try {
    const [longRun, shortRun] = await Promise.all([
      launchLocalDatabase(longDir, longPort!).then(run => { runs.push(run); return run; }),
      launchLocalDatabase(shortDir, shortPort!).then(run => { runs.push(run); return run; }),
    ]);
    expect(longRun.socketDir).toBeTruthy();
    expect(shortRun.socketDir).toBeTruthy();
    expect(longRun.socketDir).not.toBe(shortRun.socketDir);
    expect(Buffer.byteLength(longRun.socketPath)).toBeLessThanOrEqual(103);
    expect(Buffer.byteLength(shortRun.socketPath)).toBeLessThanOrEqual(103);
    await access(longRun.socketPath);
    await access(shortRun.socketPath);

    const longExited = once(longRun.child, 'exit', { signal: AbortSignal.timeout(10000) });
    longRun.child.kill('SIGTERM');
    expect((await longExited)[0], longRun.diagnostics()).toBe(0);
    await expect(access(longRun.socketDir)).rejects.toThrow();

    await access(shortRun.socketPath);
    verifyPool = createPool(`postgresql://poker:local-poker-only@127.0.0.1:${shortRun.port}/postgres`);
    expect((await verifyPool.query('SELECT 1 AS value')).rows[0]?.value).toBe(1);
    await withShutdownDeadline('Test verification pool shutdown', () => verifyPool!.end());
    verifyPool = undefined;

    const shortExited = once(shortRun.child, 'exit', { signal: AbortSignal.timeout(10000) });
    shortRun.child.kill('SIGTERM');
    expect((await shortExited)[0], shortRun.diagnostics()).toBe(0);
    await expect(access(shortRun.socketDir)).rejects.toThrow();
  } finally {
    try {
      if (verifyPool) await withShutdownDeadline('Test verification pool shutdown', () => verifyPool!.end());
      await Promise.allSettled(runs.map(run => stopOwnedProcess(run.child)));
    } finally {
      await withShutdownDeadline('Test directory cleanup', () => Promise.all([
        rm(longRoot, { recursive: true, force: true }),
        rm(shortDir, { recursive: true, force: true }),
      ]));
    }
  }
});

it('falls back to /tmp when TMPDIR would push the local database socket past 103 bytes', async () => {
  const root = await mkdtemp(resolve('.cache/db-launcher-'));
  const longTmpRoot = await mkdtemp(join('/tmp', 'pb-long-tmp-'));
  const longTmp = join(longTmpRoot, 'long-temp-directory-segment', 'long-temp-directory-segment', 'long-temp-directory-segment');
  await mkdir(longTmp, { recursive: true });
  expect(/[\s,"]/.test(longTmp)).toBe(false);
  expect(Buffer.byteLength(join(longTmp, 'pb-pg-000000', '.s.PGSQL.55432'))).toBeGreaterThan(103);
  const [port] = await availablePorts(1);
  let run: Awaited<ReturnType<typeof launchLocalDatabase>> | undefined;
  try {
    run = await launchLocalDatabase(root, port!, { ...process.env, TMPDIR: longTmp });
    expect(run.socketDir.startsWith('/tmp/pb-pg-')).toBe(true);
    expect(Buffer.byteLength(run.socketPath)).toBeLessThanOrEqual(103);
    const exited = once(run.child, 'exit', { signal: AbortSignal.timeout(10000) });
    run.child.kill('SIGTERM');
    expect((await exited)[0], run.diagnostics()).toBe(0);
    await expect(access(run.socketDir)).rejects.toThrow();
  } finally {
    try {
      if (run) await stopOwnedProcess(run.child);
    } finally {
      await withShutdownDeadline('Test directory cleanup', () => Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(longTmpRoot, { recursive: true, force: true }),
      ]));
    }
  }
});
