export const LIFECYCLE_REFRESH_COOLDOWN_MS = 2000;

export function createSessionRefresh(options: {
  isCurrent: () => boolean;
  isVisible: () => boolean;
  isPaused?: () => boolean;
  run: (force: boolean) => Promise<void>;
  now?: () => number;
  cooldownMs?: number;
}) {
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? LIFECYCLE_REFRESH_COOLDOWN_MS;
  let running = false;
  let pendingForce = false;
  let lastLifecycleAt = -Infinity;

  const start = async () => {
    if (!options.isCurrent() || running || !options.isVisible() || options.isPaused?.()) return;
    const force = pendingForce;
    pendingForce = false;
    running = true;
    try {
      await options.run(force);
    } finally {
      running = false;
      if (options.isCurrent() && pendingForce && options.isVisible() && !options.isPaused?.()) void start();
    }
  };

  return {
    poll() {
      void start();
    },
    stale() {
      if (!options.isCurrent()) return;
      pendingForce = true;
      void start();
    },
    lifecycle() {
      if (!options.isCurrent()) return;
      if (!options.isVisible()) {
        // Reset cooldown on hide so the next foreground return refreshes immediately.
        lastLifecycleAt = -Infinity;
        return;
      }
      if (options.isPaused?.()) return;
      const at = now();
      if (at - lastLifecycleAt < cooldownMs) return;
      lastLifecycleAt = at;
      pendingForce = true;
      void start();
    },
    resetLifecycle() {
      lastLifecycleAt = -Infinity;
    },
  };
}
