import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createProcessOwner, spawnOwned, withShutdownDeadline, type ProcessOwner } from '../scripts/owned-process';

const CONTROL_SCRIPT = resolve('.claude/skills/verify-poker-banker/scripts/control.ts');
const CLAUDE_DIR = resolve('.claude');

type ControlMeta = { runId: string; pid: number; socket: string; state: string };

async function exists(path: string) {
  try { await access(path); return true; } catch { return false; }
}

async function createLongWorkspace(root: string, label: string) {
  const dir = join(root, label, 'long-worktree-path-segment', 'long-worktree-path-segment', 'workspace');
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'scripts/e2e-server.ts'), "process.on('SIGTERM', () => process.exit(0));\nprocess.on('disconnect', () => process.exit(0));\nsetInterval(() => {}, 1000);\n");
  await symlink(CLAUDE_DIR, join(dir, '.claude'), 'dir');
  return dir;
}

async function waitForMetadata(workspace: string, runId?: string, timeoutMs = 15000): Promise<{ path: string; meta: ControlMeta }> {
  const verifyDir = join(workspace, '.cache/verify');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const names = (await readdir(verifyDir)).filter(name => name.endsWith('.json'));
      const match = runId ? names.find(name => name === `${runId}.json`) : names[0];
      if (match) {
        const path = join(verifyDir, match);
        const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<ControlMeta>;
        if (typeof parsed.runId === 'string' && typeof parsed.pid === 'number' && typeof parsed.socket === 'string' && parsed.socket) {
          return { path, meta: parsed as ControlMeta };
        }
      }
    } catch {}
    await pause(25);
  }
  throw new Error(`Verification metadata did not appear under ${verifyDir}`);
}

async function runControl(owner: ProcessOwner, cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const child = spawnOwned(owner, process.execPath, ['--import', 'tsx', CONTROL_SCRIPT, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', chunk => { stdout += String(chunk); });
  child.stderr!.on('data', chunk => { stderr += String(chunk); });
  const [code, signal] = await once(child, 'close', { signal: AbortSignal.timeout(15000) }) as [number | null, NodeJS.Signals | null];
  return { code, signal, stdout, stderr };
}

describe('verify-poker-banker control socket directory', () => {
  it('binds a short per-run temp socket from a long worktree path and removes it on cleanup', async () => {
    const owner = createProcessOwner();
    await mkdir('.cache', { recursive: true });
    const root = await mkdtemp(resolve('.cache/verify-sock-'));
    let socketDir: string | undefined;
    try {
      const workspace = await createLongWorkspace(root, 'single');
      const runId = '20261225T170000000Z-abcd1234';
      expect(Buffer.byteLength(join(workspace, '.cache', `pbv-${runId.slice(-8)}.sock`))).toBeGreaterThan(104);

      const daemon = spawnOwned(owner, process.execPath, ['--import', 'tsx', CONTROL_SCRIPT, '_daemon', runId, '--local'], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
      let daemonStderr = '';
      daemon.stderr!.on('data', chunk => { daemonStderr += String(chunk); });
      const daemonClosed = once(daemon, 'close', { signal: AbortSignal.timeout(15000) });

      const { path: metaPath, meta } = await waitForMetadata(workspace, runId);
      socketDir = dirname(meta.socket);

      expect(meta.socket.startsWith(join(workspace, '.cache'))).toBe(false);
      expect(Buffer.byteLength(meta.socket)).toBeLessThanOrEqual(103);
      expect((await stat(socketDir)).mode & 0o777).toBe(0o700);
      expect((await stat(meta.socket)).mode & 0o777).toBe(0o600);
      expect((await readdir(join(workspace, '.cache'))).filter(name => name.endsWith('.sock'))).toEqual([]);

      const doctor = await runControl(owner, workspace, ['doctor', '--run', runId]);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(JSON.parse(doctor.stdout)).toEqual({ state: 'starting' });

      const evidence = await runControl(owner, workspace, ['evidence', '--run', runId]);
      expect(evidence.code, evidence.stderr).toBe(0);
      expect(JSON.parse(evidence.stdout)).toMatchObject({ evidence: join(workspace, 'evidence/verify', runId) });

      const cleanup = await runControl(owner, workspace, ['cleanup', '--run', runId]);
      expect(cleanup.code, cleanup.stderr).toBe(0);
      expect(JSON.parse(cleanup.stdout)).toEqual({ evidence: join(workspace, 'evidence/verify', runId), cleaned: true });

      const [daemonCode] = await daemonClosed as [number | null];
      expect(daemonCode, daemonStderr).toBe(0);
      expect(await exists(meta.socket)).toBe(false);
      expect(await exists(socketDir)).toBe(false);
      expect(await exists(metaPath)).toBe(false);
      expect(await exists(join(workspace, 'evidence/verify', runId, 'cleanup.json'))).toBe(true);
      expect(await exists(join(workspace, 'evidence/verify', runId, 'manifest.json'))).toBe(true);
    } finally {
      try { await owner.stop(); } finally {
        await withShutdownDeadline('Verification socket test cleanup', () => Promise.all([
          rm(root, { recursive: true, force: true }),
          socketDir ? rm(socketDir, { recursive: true, force: true }) : undefined,
        ]));
      }
    }
  });

  it('isolates concurrent runs with matching suffixes and cleans each socket directory independently', async () => {
    const owner = createProcessOwner();
    await mkdir('.cache', { recursive: true });
    const root = await mkdtemp(resolve('.cache/verify-sock-'));
    const socketDirs: string[] = [];
    try {
      const workspaceA = await createLongWorkspace(root, 'run-a');
      const workspaceB = await createLongWorkspace(root, 'run-b');
      const runA = '20261225T170001000Z-same1234';
      const runB = '20261225T170002000Z-same1234';

      const daemonA = spawnOwned(owner, process.execPath, ['--import', 'tsx', CONTROL_SCRIPT, '_daemon', runA, '--local'], { cwd: workspaceA, stdio: ['ignore', 'ignore', 'pipe'] });
      const daemonB = spawnOwned(owner, process.execPath, ['--import', 'tsx', CONTROL_SCRIPT, '_daemon', runB, '--local'], { cwd: workspaceB, stdio: ['ignore', 'ignore', 'pipe'] });
      const closedA = once(daemonA, 'close', { signal: AbortSignal.timeout(15000) });
      const closedB = once(daemonB, 'close', { signal: AbortSignal.timeout(15000) });

      const [{ meta: metaA }, { meta: metaB }] = await Promise.all([
        waitForMetadata(workspaceA, runA),
        waitForMetadata(workspaceB, runB),
      ]);
      const dirA = dirname(metaA.socket);
      const dirB = dirname(metaB.socket);
      socketDirs.push(dirA, dirB);

      expect(dirA).not.toBe(dirB);
      expect(Buffer.byteLength(metaA.socket)).toBeLessThanOrEqual(103);
      expect(Buffer.byteLength(metaB.socket)).toBeLessThanOrEqual(103);

      const cleanA = await runControl(owner, workspaceA, ['cleanup', '--run', runA]);
      expect(cleanA.code, cleanA.stderr).toBe(0);
      expect((await closedA)[0]).toBe(0);
      expect(await exists(dirA)).toBe(false);
      expect(await exists(metaB.socket)).toBe(true);

      const doctorB = await runControl(owner, workspaceB, ['doctor', '--run', runB]);
      expect(doctorB.code, doctorB.stderr).toBe(0);
      expect(JSON.parse(doctorB.stdout)).toEqual({ state: 'starting' });

      const cleanB = await runControl(owner, workspaceB, ['cleanup', '--run', runB]);
      expect(cleanB.code, cleanB.stderr).toBe(0);
      expect((await closedB)[0]).toBe(0);
      expect(await exists(dirB)).toBe(false);
    } finally {
      try { await owner.stop(); } finally {
        await withShutdownDeadline('Concurrent verification socket cleanup', () => Promise.all([
          rm(root, { recursive: true, force: true }),
          ...socketDirs.map(dir => rm(dir, { recursive: true, force: true })),
        ]));
      }
    }
  });

  it('falls back to /tmp when TMPDIR would push the verification socket past 103 bytes', async () => {
    const owner = createProcessOwner();
    await mkdir('.cache', { recursive: true });
    const root = await mkdtemp(resolve('.cache/verify-sock-'));
    const longTmpRoot = await mkdtemp('/tmp/pb-long-tmp-');
    const longTmp = join(longTmpRoot, 'long-temp-directory-segment', 'long-temp-directory-segment', 'long-temp-directory-segment');
    let socketDir: string | undefined;
    try {
      await mkdir(longTmp, { recursive: true });
      expect(Buffer.byteLength(join(longTmp, 'pbv-000000', 'control.sock'))).toBeGreaterThan(103);
      const workspace = await createLongWorkspace(root, 'long-tmp');
      const runId = '20261225T170003000Z-fallback';
      const env = { ...process.env, TMPDIR: longTmp };

      const daemon = spawnOwned(owner, process.execPath, ['--import', 'tsx', CONTROL_SCRIPT, '_daemon', runId, '--local'], { cwd: workspace, env, stdio: ['ignore', 'ignore', 'pipe'] });
      const closed = once(daemon, 'close', { signal: AbortSignal.timeout(15000) });

      const { meta } = await waitForMetadata(workspace, runId);
      socketDir = dirname(meta.socket);
      expect(meta.socket.startsWith('/tmp/pbv-')).toBe(true);
      expect(Buffer.byteLength(meta.socket)).toBeLessThanOrEqual(103);

      const doctor = await runControl(owner, workspace, ['doctor', '--run', runId], env);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(JSON.parse(doctor.stdout)).toEqual({ state: 'starting' });

      const cleanup = await runControl(owner, workspace, ['cleanup', '--run', runId], env);
      expect(cleanup.code, cleanup.stderr).toBe(0);
      expect((await closed)[0]).toBe(0);
      expect(await exists(socketDir)).toBe(false);
    } finally {
      try { await owner.stop(); } finally {
        await withShutdownDeadline('TMPDIR fallback cleanup', () => Promise.all([
          rm(root, { recursive: true, force: true }),
          rm(longTmpRoot, { recursive: true, force: true }),
          socketDir ? rm(socketDir, { recursive: true, force: true }) : undefined,
        ]));
      }
    }
  });

  it.each(['SIGTERM', 'SIGKILL'] as const)('removes the per-run socket directory and metadata when launch stops after %s', async mode => {
    const owner = createProcessOwner();
    await mkdir('.cache', { recursive: true });
    const root = await mkdtemp(resolve('.cache/verify-sock-'));
    let socketDir: string | undefined;
    try {
      const workspace = await createLongWorkspace(root, `launch-${mode.toLowerCase()}`);
      const binDir = join(root, `bin-${mode.toLowerCase()}`);
      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, 'pnpm'), '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });

      const launch = spawnOwned(owner, process.execPath, ['--import', 'tsx', CONTROL_SCRIPT, 'launch', '--local'], {
        cwd: workspace,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      launch.stdout!.resume();
      launch.stderr!.resume();
      const launchClosed = once(launch, 'close', { signal: AbortSignal.timeout(15000) });

      const { path: metaPath, meta } = await waitForMetadata(workspace);
      socketDir = dirname(meta.socket);
      expect(Buffer.byteLength(meta.socket)).toBeLessThanOrEqual(103);
      expect(await exists(meta.socket)).toBe(true);

      if (mode === 'SIGTERM') expect(launch.kill('SIGTERM')).toBe(true);
      else process.kill(meta.pid, 'SIGKILL');

      const [code, signal] = await launchClosed as [number | null, NodeJS.Signals | null];
      expect(code !== 0 || signal !== null).toBe(true);
      expect(await exists(socketDir)).toBe(false);
      expect(await exists(metaPath)).toBe(false);
    } finally {
      try { await owner.stop().catch(() => {}); } finally {
        await withShutdownDeadline('Launch interruption cleanup', () => Promise.all([
          rm(root, { recursive: true, force: true }),
          socketDir ? rm(socketDir, { recursive: true, force: true }) : undefined,
        ]));
      }
    }
  });
});
