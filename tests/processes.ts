import { afterEach } from 'vitest';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createProcessOwner, spawnOwned } from '../scripts/owned-process';
import { runOwned } from '../scripts/owned-command';

const owners = new Set<ReturnType<typeof createProcessOwner>>();
const childOwners = new WeakMap<ChildProcess, ReturnType<typeof createProcessOwner>>();
export function spawn(executable: string, args: readonly string[] = [], options: SpawnOptions = {}) {
  const owner = createProcessOwner();
  owners.add(owner);
  const child = spawnOwned(owner, executable, args, options);
  childOwners.set(child, owner);
  return child;
}
export function ownedGroupIds(child: ChildProcess) {
  const owner = childOwners.get(child);
  if (!owner) throw new Error('Process is not registered to a test owner');
  return owner.groupIds();
}
export async function execute(executable: string, args: readonly string[] = [], options: SpawnOptions = {}) {
  const owner = createProcessOwner();
  owners.add(owner);
  try { return { stdout: await runOwned(owner, executable, args, options), stderr: '' }; }
  finally { await owner.stop(); }
}

export async function cleanupTestProcesses() {
  const results = await Promise.allSettled([...owners].filter(owner => !owner.groupsGone()).map(owner => owner.stop()));
  owners.clear();
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
  if (errors.length) {
    const details = errors.map(error => error instanceof Error ? error.message : String(error)).join('; ');
    throw new AggregateError(errors, `Test-owned process cleanup failed: ${details}`);
  }
}

afterEach(cleanupTestProcesses);
