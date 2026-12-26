import { closeOwnedServer } from '../scripts/close-server';
import { cleanupTestProcesses, ownedGroupIds, spawn } from './processes';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { testDatabase } from './database';
import { createProcessOwner, stopOwnedProcess, withShutdownDeadline } from '../scripts/owned-process';

await mkdir('.cache', { recursive: true });
const marker = await mkdtemp(resolve('.cache/pg-sentinel-'));
await writeFile(`${marker}/keep.txt`, 'another run');
afterAll(async () => { await withShutdownDeadline('Test directory cleanup', () => rm(marker, { recursive: true, force: true })); });
async function scratch() { return (await readdir(resolve('.cache'))).filter(name => /^(pg-|e2e-tls-)/.test(name)).sort(); }
async function exists(path: string) { try { await access(path); return true; } catch { return false; } }
async function availablePort() {
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await closeOwnedServer(server); return port;
}
const CLEANUP_POLL_TIMEOUT_MS = 10000;
function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}
function exited(child: ChildProcess) { return child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.exitCode) : once(child, 'exit', { signal: AbortSignal.timeout(10000) }).then(([code]) => code as number | null); }
function closed(child: ChildProcess) {
  const done = once(child, 'close', { signal: AbortSignal.timeout(10000) }).then(([code]) => code as number | null);
  void done.catch(() => {});
  return done;
}
async function ready(child: ChildProcess, output: () => string, signal: AbortSignal) {
  const stopped = new AbortController();
  const onExit = () => stopped.abort(new Error('Owned server exited before readiness'));
  child.once('exit', onExit);
  try {
    if (child.exitCode !== null || child.signalCode !== null) onExit();
    const current = AbortSignal.any([signal, stopped.signal]);
    while (!output().includes('Poker banker ready at')) await once(child.stdout!, 'data', { signal: current });
  } finally { child.removeListener('exit', onExit); }
}
it('removes exactly its database directory after concurrent stops while keeping another run intact', async () => {
  const before = await scratch();
  const database = await testDatabase();
  expect((await database.pool.query('SELECT 7 AS value')).rows[0]!.value).toBe(7);
  expect(await exists(database.directory)).toBe(true);
  await Promise.all([database.stop(), database.stop()]);
  await database.stop();
  expect(await exists(database.directory)).toBe(false);
  expect(await scratch()).toEqual(before);
  expect(await readFile(`${marker}/keep.txt`, 'utf8')).toBe('another run');
});
it('removes its directory when PostgreSQL cannot start', async () => {
  const before = await scratch();
  await expect(testDatabase({ postgresFlags: ['-c', 'missing_owned_setting=1'] })).rejects.toThrow();
  expect(await scratch()).toEqual(before);
});
it('removes its database on migration failure without touching the caller-owned migration files', async () => {
  const directory = await mkdtemp(resolve('.cache/migrations-'));
  const before = await scratch();
  try {
    await writeFile(`${directory}/0001_bad.sql`, 'SELECT * FROM absent_cleanup_table');
    await expect(testDatabase({ migrationDirectory: directory })).rejects.toThrow();
    expect(await scratch()).toEqual(before);
    expect(await readFile(`${directory}/0001_bad.sql`, 'utf8')).toBe('SELECT * FROM absent_cleanup_table');
  } finally { await withShutdownDeadline('Test directory cleanup', () => rm(directory, { recursive: true, force: true })); }
});
for (const method of ['ipc', 'signal', 'startup'] as const) it(`cleans database and TLS scratch on ${method} server shutdown`, async ({ signal }) => {
  const before = await scratch();
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], { env: { ...process.env, PORT: String(await availablePort()) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stdout!.on('data', chunk => { output += String(chunk); });
  child.stderr!.on('data', chunk => { output += String(chunk); });
  try {
    if (method === 'startup') {
      await expect.poll(async () => (await scratch()).filter(name => !before.includes(name)).length).toBeGreaterThan(0);
      await stopOwnedProcess(child);
    } else {
      await ready(child, () => output, signal);
      if (method === 'signal') {
        const done = exited(child); child.kill('SIGTERM'); expect(await done).toBe(0);
      } else await stopOwnedProcess(child);
    }
    expect(output).not.toContain('terminating connection due to administrator command');
    expect(await scratch()).toEqual(before);
  } finally { if (child.exitCode === null && child.signalCode === null) await stopOwnedProcess(child); }
});
it('stops the owned HTTPS e2e server cleanly without SIGKILL when a client holds an unused preconnected TLS socket', async ({ signal }) => {
  const before = await scratch();
  const port = await availablePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  child.stdout!.on('data', chunk => { output += String(chunk); });
  child.stderr!.on('data', chunk => { output += String(chunk); });
  let spareTls: ReturnType<typeof connectTls> | undefined;
  let keepAliveTls: ReturnType<typeof connectTls> | undefined;
  try {
    await ready(child, () => output, signal);
    spareTls = connectTls({ host: '127.0.0.1', port, rejectUnauthorized: false });
    keepAliveTls = connectTls({ host: '127.0.0.1', port, rejectUnauthorized: false });
    spareTls.on('error', () => {});
    keepAliveTls.on('error', () => {});
    await Promise.all([
      new Promise<void>(resolve => spareTls!.once('secureConnect', resolve)),
      new Promise<void>(resolve => keepAliveTls!.once('secureConnect', resolve)),
    ]);
    keepAliveTls.write('GET /api/auth/me HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
    await once(keepAliveTls, 'data', { signal: AbortSignal.timeout(5000) });
    await stopOwnedProcess(child);
    expect(child.exitCode).toBe(0);
    expect(output).not.toContain('Local server shutdown failed');
    expect(output).not.toContain('E2E shutdown failed');
    expect(await scratch()).toEqual(before);
  } finally {
    spareTls?.destroy();
    keepAliveTls?.destroy();
    if (child.exitCode === null && child.signalCode === null) await stopOwnedProcess(child);
  }
});
it('cleans database and TLS scratch when the HTTP listener cannot start', async () => {
  const before = await scratch(); const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], { env: { ...process.env, PORT: String((server.address() as { port: number }).port) }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try { expect(await exited(child)).toBe(1); expect(await scratch()).toEqual(before); }
  finally { try { await closeOwnedServer(server); } finally { if (child.exitCode === null && child.signalCode === null) await stopOwnedProcess(child); } }
});

it('removes its database after its owning process exits without calling stop', async () => {
  const before = await scratch();
  const sibling = await testDatabase();
  try {
    const active = await scratch();
    const script = "const {testDatabase}=await import('./tests/database.ts'); const database=await testDatabase(); process.send({directory:database.directory},()=>process.exit(17));";
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const done = closed(child);
    const directory = await new Promise<string>((resolve, reject) => {
      const finish = (error?: Error, value?: string) => {
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
        child.removeListener('message', onMessage);
        if (error) reject(error);
        else resolve(value!);
      };
      const onError = (error: Error) => finish(error);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`Owned process exited ${code ?? signal} before returning its directory`));
      const onMessage = (message: unknown) => {
        if (message && typeof message === 'object' && 'directory' in message) finish(undefined, String(message.directory));
        else finish(new Error('Owned process did not return its directory'));
      };
      child.once('error', onError);
      child.once('exit', onExit);
      child.once('message', onMessage);
    });
    expect(await done).toBe(17);
    await expect.poll(() => exists(directory), { timeout: CLEANUP_POLL_TIMEOUT_MS }).toBe(false);
    // Wait until the detached database worker itself finishes process.exit after rm(directory) so afterEach never mistakes its final teardown for a leak.
    await expect.poll(() => ownedGroupIds(child), { timeout: CLEANUP_POLL_TIMEOUT_MS }).toEqual([]);
    expect(await scratch()).toEqual(active);
    expect(await exists(sibling.directory)).toBe(true);
    expect((await sibling.pool.query('SELECT 7 AS value')).rows[0]!.value).toBe(7);
    expect(await readFile(`${marker}/keep.txt`, 'utf8')).toBe('another run');
  } finally {
    await sibling.stop();
  }
  expect(await scratch()).toEqual(before);
});

it('reports a failed spawn without waiting for an exit event that cannot arrive', async () => {
  const child = spawn(`${marker}/missing-owned-process`, [], { stdio: 'ignore' });
  await new Promise<void>(resolve => child.once('error', () => resolve()));
  await expect(stopOwnedProcess(child)).rejects.toThrow('ENOENT');
});

it('removes a database when its owner exits during startup before readiness', async () => {
  const before = await scratch();
  const sibling = await testDatabase();
  let child: ChildProcess | undefined;
  let done: Promise<number | null> | undefined;
  try {
    const active = await scratch();
    const script = "process.on('message',message=>{if(message==='exit')process.exit(17)}); const {testDatabase}=await import('./tests/database.ts'); await testDatabase(); process.send('ready');";
    child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    done = closed(child); let ready = false;
    child.on('message', message => { if (message === 'ready') ready = true; });
    await expect.poll(async () => (await scratch()).filter(name => !active.includes(name)).length, { interval: 20, timeout: CLEANUP_POLL_TIMEOUT_MS }).toBeGreaterThan(0);
    expect(ready).toBe(false);
    child.send('exit');
    expect(await done).toBe(17);
    // initdb runs inside a pending launch before rm(directory), which can exceed Vitest's 1000ms poll default under load.
    await expect.poll(scratch, { timeout: CLEANUP_POLL_TIMEOUT_MS }).toEqual(active);
    await expect.poll(() => ownedGroupIds(child!), { timeout: CLEANUP_POLL_TIMEOUT_MS }).toEqual([]);
    expect(await exists(sibling.directory)).toBe(true);
    expect((await sibling.pool.query('SELECT 7 AS value')).rows[0]!.value).toBe(7);
    expect(await readFile(`${marker}/keep.txt`, 'utf8')).toBe('another run');
  } finally {
    try {
      if (child && child.exitCode === null && child.signalCode === null) await stopOwnedProcess(child);
      else if (done) await done.catch(() => {});
    } finally {
      await sibling.stop();
    }
  }
  expect(await scratch()).toEqual(before);
});

it('accepts requested termination before a handler is installed but rejects unrelated failed exits', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  await stopOwnedProcess(child);
  expect(child.signalCode).toBe('SIGTERM');
  const failed = spawn(process.execPath, ['-e', 'process.exit(17)'], { stdio: 'ignore' });
  await exited(failed);
  await expect(stopOwnedProcess(failed)).rejects.toThrow('Owned process exited 17');
});

it('still reports real shutdown failures and stops only owned processes during test cleanup', async () => {
  const siblingOwner = createProcessOwner();
  const sibling = siblingOwner.spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(sibling.stdout!, 'data', { signal: AbortSignal.timeout(3000) });

    const stubborn = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    await once(stubborn.stdout!, 'data', { signal: AbortSignal.timeout(3000) });
    await expect(cleanupTestProcesses()).rejects.toThrow(/Test-owned process cleanup failed:.*SIGKILL/);
    expect(alive(stubborn.pid!)).toBe(false);
    expect(alive(sibling.pid!)).toBe(true);

    const leakScript = `
      import { createProcessOwner } from ${JSON.stringify(new URL('../scripts/owned-process.ts', import.meta.url).href)};
      const owner = createProcessOwner();
      const descendant = owner.spawn(process.execPath, ['-e', 'console.log("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
      descendant.stdout.once('data', () => process.send({ pid: descendant.pid }, () => process.exit(17)));
    `;
    const leaking = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', leakScript], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const leakingDone = closed(leaking);
    const [message] = await once(leaking, 'message', { signal: AbortSignal.timeout(10000) }) as [{ pid: number }];
    const descendantPid = message.pid;
    expect(await leakingDone).toBe(17);
    expect(alive(descendantPid)).toBe(true);
    await expect(cleanupTestProcesses()).rejects.toThrow(/Test-owned process cleanup failed:.*Owned process exited 17/);
    expect(alive(descendantPid)).toBe(false);
    expect(alive(sibling.pid!)).toBe(true);
  } finally {
    await cleanupTestProcesses().catch(() => {});
    await siblingOwner.stop();
  }
});
