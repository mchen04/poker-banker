import { describe, expect, it } from 'vitest';
import { createSessionRefresh, LIFECYCLE_REFRESH_COOLDOWN_MS } from '../src/client/session-refresh';

// Intent (POB-69 / R1-stalled-navigation): rapid lifecycle event bursts must not flood session refreshes
// and hold in-flight requests open while an update waits to activate, while genuine hide/offline returns,
// pb-session-stale, and activation pause semantics are preserved.
describe('session refresh coalescing and lifecycle cooldown', () => {
  it('coalesces simultaneous foreground events and suppresses a 100 ms lifecycle storm across the cooldown window', async () => {
    let now = 10_000;
    let visible = false;
    const calls: { at: number; force: boolean }[] = [];
    const releases: (() => void)[] = [];
    const refresher = createSessionRefresh({
      isCurrent: () => true,
      isVisible: () => visible,
      now: () => now,
      run: force => new Promise<void>(resolve => {
        calls.push({ at: now, force });
        releases.push(resolve);
      }),
    });

    for (let i = 0; i < 4; i++) refresher.lifecycle();
    expect(calls).toEqual([]);

    visible = true;
    for (let i = 0; i < 4; i++) refresher.lifecycle();
    expect(calls).toEqual([{ at: 10_000, force: true }]);
    releases.shift()!();
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    for (let elapsed = 100; elapsed <= 6000; elapsed += 100) {
      now = 10_000 + elapsed;
      for (let i = 0; i < 4; i++) refresher.lifecycle();
      while (releases.length) {
        releases.shift()!();
        await Promise.resolve();
      }
    }

    expect(calls).toEqual([
      { at: 10_000, force: true },
      { at: 10_000 + LIFECYCLE_REFRESH_COOLDOWN_MS, force: true },
      { at: 10_000 + LIFECYCLE_REFRESH_COOLDOWN_MS * 2, force: true },
      { at: 10_000 + LIFECYCLE_REFRESH_COOLDOWN_MS * 3, force: true },
    ]);
  });

  it('refreshes immediately after a genuine hide or offline transition within the cooldown window', async () => {
    let now = 5_000;
    let visible = true;
    const calls: { at: number; force: boolean }[] = [];
    const refresher = createSessionRefresh({
      isCurrent: () => true,
      isVisible: () => visible,
      now: () => now,
      run: async force => { calls.push({ at: now, force }); },
    });

    refresher.lifecycle();
    await Promise.resolve();
    expect(calls).toEqual([{ at: 5_000, force: true }]);

    now = 5_200;
    refresher.lifecycle();
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    now = 5_300;
    visible = false;
    refresher.lifecycle();
    now = 5_400;
    visible = true;
    refresher.lifecycle();
    await Promise.resolve();
    expect(calls).toEqual([
      { at: 5_000, force: true },
      { at: 5_400, force: true },
    ]);

    now = 5_500;
    refresher.resetLifecycle();
    now = 5_600;
    refresher.lifecycle();
    await Promise.resolve();
    expect(calls).toEqual([
      { at: 5_000, force: true },
      { at: 5_400, force: true },
      { at: 5_600, force: true },
    ]);
  });

  it('queues a forced refresh after an in-flight conditional poll, honors pb-session-stale inside cooldown, and respects isPaused', async () => {
    let now = 1_000;
    let paused = false;
    const calls: boolean[] = [];
    const releases: (() => void)[] = [];
    const refresher = createSessionRefresh({
      isCurrent: () => true,
      isVisible: () => true,
      isPaused: () => paused,
      now: () => now,
      run: force => new Promise<void>(resolve => {
        calls.push(force);
        releases.push(resolve);
      }),
    });

    refresher.poll();
    expect(calls).toEqual([false]);

    refresher.lifecycle();
    refresher.lifecycle();
    expect(calls).toEqual([false]);

    releases.shift()!();
    await Promise.resolve();
    expect(calls).toEqual([false, true]);

    now = 1_050;
    refresher.stale();
    releases.shift()!();
    await Promise.resolve();
    expect(calls).toEqual([false, true, true]);

    releases.shift()!();
    await Promise.resolve();
    expect(calls).toHaveLength(3);

    paused = true;
    now = 4_000;
    refresher.poll();
    refresher.lifecycle();
    expect(calls).toHaveLength(3);

    paused = false;
    refresher.lifecycle();
    expect(calls).toEqual([false, true, true, true]);
    releases.shift()!();
    await Promise.resolve();
  });
});
