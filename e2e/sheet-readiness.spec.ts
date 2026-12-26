import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { addPlayer, createAccount, current, keepMoneyDraft, menu, money, newSession, openMoney, openNewSession, storedDraft } from './helpers';
import { typeInput } from './input';

test.use({ serviceWorkers: 'block' });

type WatchResult = {
  restoringDraft: number;
  checkingWork: number;
  moneyInputDisabled: number;
  moneySubmitDisabled: number;
  signoutDisabled: number;
  firstMoneyValue: string | null;
  notSavedToast: number;
  notSavedPanel: number;
  firstNotSavedAt: number | null;
  dialogClosedAt: number | null;
  unconfirmedPanel: number;
  photoLoading: number;
  txCount: number;
  txLog: { stores: string[]; mode: string }[];
};

async function installWatchers(page: Page) {
  await page.evaluate(() => {
    const win = window as unknown as {
      __pbTx?: { stores: string[]; mode: string }[];
      __pbWatch?: Omit<WatchResult, 'txCount' | 'txLog'> & { stop?: () => void };
      __pbPatchIdb?: boolean;
      __pbResetWatch?: () => void;
    };
    if (!win.__pbPatchIdb) {
      win.__pbPatchIdb = true;
      const orig = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (this: IDBDatabase, storeNames: string | Iterable<string>, mode?: IDBTransactionMode, options?: IDBTransactionOptions) {
        const stores = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames);
        win.__pbTx?.push({ stores, mode: mode ?? 'readonly' });
        return options === undefined ? orig.call(this, storeNames, mode) : orig.call(this, storeNames, mode, options);
      };
    }
    win.__pbResetWatch = () => {
      win.__pbWatch?.stop?.();
      win.__pbTx = [];
      const state: Omit<WatchResult, 'txCount' | 'txLog'> & { stop?: () => void } = {
        restoringDraft: 0,
        checkingWork: 0,
        moneyInputDisabled: 0,
        moneySubmitDisabled: 0,
        signoutDisabled: 0,
        firstMoneyValue: null,
        notSavedToast: 0,
        notSavedPanel: 0,
        firstNotSavedAt: null,
        dialogClosedAt: null,
        unconfirmedPanel: 0,
        photoLoading: 0,
      };
      let sawDialog = !!document.querySelector('[role="dialog"]');
      const sample = () => {
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog) {
          sawDialog = true;
          const text = dialog.textContent ?? '';
          if (text.includes('Restoring draft')) state.restoringDraft++;
          if (text.includes('Checking this device for unsent work')) state.checkingWork++;
          if (text.includes('Loading photo cash-out')) state.photoLoading++;
          const amount = dialog.querySelector('[data-testid="money-amount"]') as HTMLInputElement | null;
          if (amount) {
            if (state.firstMoneyValue === null) state.firstMoneyValue = amount.value;
            if (amount.disabled) state.moneyInputDisabled++;
          }
          const submit = dialog.querySelector('[data-testid="money-submit"]') as HTMLButtonElement | null;
          if (submit?.disabled) state.moneySubmitDisabled++;
          if (dialog.getAttribute('aria-label') === 'Sign out' || text.includes('Confirm sign out')) {
            const confirm = [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Confirm sign out') as HTMLButtonElement | undefined;
            if (confirm?.disabled) state.signoutDisabled++;
          }
        } else if (sawDialog && state.dialogClosedAt === null) {
          state.dialogClosedAt = performance.now();
        }
        const toast = [...document.querySelectorAll('.notice')].some(el => (el.textContent ?? '').includes('Not saved yet'));
        const unsent = document.querySelector('[aria-label="Unsent entries"]');
        if (toast || unsent) {
          if (state.firstNotSavedAt === null) state.firstNotSavedAt = performance.now();
        }
        if (toast) state.notSavedToast++;
        if (unsent) state.notSavedPanel++;
        if (document.querySelector('[aria-label="Unconfirmed forms"]')) state.unconfirmedPanel++;
      };
      const observer = new MutationObserver(sample);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      state.stop = () => observer.disconnect();
      win.__pbWatch = state;
      sample();
    };
    win.__pbResetWatch();
  });
}

async function resetWatch(page: Page) {
  await page.evaluate(() => (window as unknown as { __pbResetWatch: () => void }).__pbResetWatch());
}

async function readWatch(page: Page): Promise<WatchResult> {
  return page.evaluate(() => {
    const win = window as unknown as { __pbTx: { stores: string[]; mode: string }[]; __pbWatch: Omit<WatchResult, 'txCount' | 'txLog'> };
    const { restoringDraft, checkingWork, moneyInputDisabled, moneySubmitDisabled, signoutDisabled, firstMoneyValue, notSavedToast, notSavedPanel, firstNotSavedAt, dialogClosedAt, unconfirmedPanel, photoLoading } = win.__pbWatch;
    return { restoringDraft, checkingWork, moneyInputDisabled, moneySubmitDisabled, signoutDisabled, firstMoneyValue, notSavedToast, notSavedPanel, firstNotSavedAt, dialogClosedAt, unconfirmedPanel, photoLoading, txCount: win.__pbTx.length, txLog: win.__pbTx };
  });
}

// POB-26 Repair 5: every sheet opens usable on its first frame with zero IDB reads, saved drafts survive reloads and second tabs, and keystrokes/saves stay lean.
test('sheets open ready on frame 0 with saved drafts surviving reload and a second tab, and keystrokes/saves stay lean', async ({ page, context }) => {
  const { banker } = await createAccount(page);
  const session = await newSession(page, 'Friday night');
  const maya = await addPlayer(page, 'Maya');
  const rebuyKey = `${banker.id}/${session.session.id}/buy_in/${maya.id}`;
  await money(page, maya.id, '50', { method: 'venmo' });

  await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
  await typeInput(page.getByTestId('money-amount'), '73.45');
  await keepMoneyDraft(page);
  await page.reload();
  await expect(page.getByTestId(`player-${maya.id}`)).toBeVisible();
  await installWatchers(page);

  await resetWatch(page);
  await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
  await expect(page.getByTestId('money-amount')).toHaveValue('73.45');
  let watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, moneyInputDisabled: 0, moneySubmitDisabled: 0, firstMoneyValue: '73.45', txCount: 0 });
  await keepMoneyDraft(page);

  await resetWatch(page);
  await openMoney(page, maya.id, 'Cash out');
  watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, moneyInputDisabled: 0, moneySubmitDisabled: 0, txCount: 0 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await resetWatch(page);
  await page.getByTestId('activity').locator('button').first().click();
  await expect(page.getByRole('dialog', { name: 'Edit entry', exact: true })).toBeVisible();
  watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, txCount: 0 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await resetWatch(page);
  await menu(page, 'Session settings');
  await expect(page.getByRole('dialog', { name: 'Session settings', exact: true })).toBeVisible();
  watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, txCount: 0 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await resetWatch(page);
  await menu(page, 'Correct times');
  await expect(page.getByRole('dialog', { name: 'Correct times', exact: true })).toBeVisible();
  watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, txCount: 0 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await resetWatch(page);
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Add player', exact: true })).toBeVisible();
  watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, txCount: 0 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await resetWatch(page);
  await openNewSession(page);
  watch = await readWatch(page);
  expect(watch).toMatchObject({ restoringDraft: 0, txCount: 0 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await resetWatch(page);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  const signout = page.getByRole('dialog', { name: 'Sign out', exact: true });
  await expect(signout.getByLabel('Discard unsent entries and drafts', { exact: true })).toBeVisible();
  watch = await readWatch(page);
  expect(watch).toMatchObject({ checkingWork: 0 });
  await page.keyboard.press('Escape');
  await expect(signout).toHaveCount(0);

  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Table', exact: true }).click();
  const secondTab = await context.newPage();
  try {
    await secondTab.goto(page.url());
    await expect(secondTab.getByTestId(`player-${maya.id}`)).toBeVisible();
    await installWatchers(secondTab);

    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await typeInput(page.getByTestId('money-amount'), '8');
    await expect.poll(() => storedDraft<{ amount: string }>(page, rebuyKey)).toMatchObject({ amount: '8' });
    await resetWatch(page);
    await typeInput(page.getByTestId('money-amount'), '5', { append: true });
    await expect.poll(async () => (await readWatch(page)).txLog.some(tx => tx.stores.includes('drafts') && tx.mode === 'readwrite')).toBe(true);
    await page.waitForTimeout(80);
    watch = await readWatch(page);
    const keystrokeTx = watch.txLog.filter(tx => tx.stores.includes('drafts') || tx.stores.includes('outbox'));
    expect(keystrokeTx).toEqual([{ stores: ['drafts'], mode: 'readwrite' }]);
    await expect.poll(() => storedDraft<{ amount: string }>(page, rebuyKey)).toMatchObject({ amount: '85' });

    await resetWatch(secondTab);
    await secondTab.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await expect(secondTab.getByTestId('money-amount')).toHaveValue('85');
    const secondWatch = await readWatch(secondTab);
    expect(secondWatch).toMatchObject({ restoringDraft: 0, moneyInputDisabled: 0, firstMoneyValue: '85', txCount: 0 });
    await keepMoneyDraft(secondTab);

    await resetWatch(page);
    await page.getByTestId('money-submit').click();
    await expect(page.getByTestId('saved-confirmation')).toContainText('$85.00');
    await page.waitForTimeout(80);
    watch = await readWatch(page);
    const saveTx = watch.txLog.filter(tx => tx.stores.includes('drafts') || tx.stores.includes('outbox'));
    expect(saveTx.length).toBeLessThanOrEqual(4);
    expect((await current(page)).totals.total_in_minor).toBe('13500');

    await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    await resetWatch(page);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Confirm sign out', exact: true })).toBeEnabled();
    watch = await readWatch(page);
    expect(watch).toMatchObject({ checkingWork: 0, signoutDisabled: 0 });
    await page.keyboard.press('Escape');
  } finally {
    await secondTab.close();
  }
});

// POB-26 Repair 5: fast online saves suppress "Not saved yet", slow online saves reveal it after ~150 ms, offline saves show it immediately, and pending entries never enter confirmed totals.
test('online saves wait ~150 ms before showing Not saved yet while offline saves show it at once without counting in confirmed totals', async ({ page, context }) => {
  await createAccount(page);
  const session = await newSession(page, 'Friday night');
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '50', { method: 'venmo' });
  await installWatchers(page);

  let mode: 'fast' | 'hold' | 'none' = 'fast';
  let releaseHold: (() => void) | undefined;
  await page.route(`**/api/sessions/${session.session.id}/entries`, async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    if (mode === 'fast') {
      await new Promise(resolve => setTimeout(resolve, 40));
      await route.continue();
      return;
    }
    if (mode === 'hold') {
      await new Promise<void>(resolve => { releaseHold = resolve; });
      await route.continue();
      return;
    }
    await route.continue();
  });

  try {
    await resetWatch(page);
    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await typeInput(page.getByTestId('money-amount'), '25');
    await page.getByTestId('money-submit').click();
    await expect(page.getByTestId('saved-confirmation')).toContainText('$25.00');
    const fast = await readWatch(page);
    expect(fast.notSavedToast).toBe(0);
    expect(fast.notSavedPanel).toBe(0);
    await expect(page.getByTestId('totals')).toContainText('$75.00');

    mode = 'hold';
    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await typeInput(page.getByTestId('money-amount'), '30');
    await resetWatch(page);
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Unsent entries', exact: true })).toContainText('$30.00');
    const slow = await readWatch(page);
    expect(slow.firstNotSavedAt).not.toBeNull();
    expect(slow.dialogClosedAt).not.toBeNull();
    expect(slow.firstNotSavedAt! - slow.dialogClosedAt!).toBeGreaterThanOrEqual(100);
    await expect(page.getByTestId('totals')).toContainText('$75.00');
    await expect(page.getByTestId('totals')).not.toContainText('$105.00');
    releaseHold?.();
    releaseHold = undefined;
    await expect(page.getByTestId('saved-confirmation')).toContainText('$30.00');
    await expect(page.getByRole('region', { name: 'Unsent entries', exact: true })).toHaveCount(0);
    await expect(page.getByTestId('totals')).toContainText('$105.00');

    mode = 'none';
    await context.setOffline(true);
    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await typeInput(page.getByTestId('money-amount'), '40');
    await resetWatch(page);
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('region', { name: 'Unsent entries', exact: true })).toContainText('$40.00');
    const offline = await readWatch(page);
    expect(offline.firstNotSavedAt).not.toBeNull();
    expect(offline.dialogClosedAt).not.toBeNull();
    expect(offline.firstNotSavedAt! - offline.dialogClosedAt!).toBeLessThan(80);
    await expect(page.getByTestId('totals')).toContainText('$105.00');
    await expect(page.getByTestId('totals')).not.toContainText('$145.00');

    await context.setOffline(false);
    await expect(page.getByTestId('totals')).toContainText('$145.00');
    await expect(page.getByRole('region', { name: 'Unsent entries', exact: true })).toHaveCount(0);
    expect((await current(page, session.session.id)).totals.total_in_minor).toBe('14500');
  } finally {
    releaseHold?.();
    await context.setOffline(false);
    await page.unroute(`**/api/sessions/${session.session.id}/entries`);
  }
});

// POB-26 Repair 5: suppress background Unconfirmed forms during active sheet submit, and preload PhotoCashout before idle callback fires.
test('suppresses Unconfirmed forms during active submit and preloads PhotoCashout before requestIdleCallback', async ({ page }) => {
  // Defer requestIdleCallback so only the post-Table-paint rAF preload can fetch PhotoCashout early.
  await page.addInitScript(() => {
    window.requestIdleCallback = ((cb: IdleRequestCallback) => window.setTimeout(() => cb({ didTimeout: true, timeRemaining: () => 0 }), 10000)) as typeof window.requestIdleCallback;
  });

  let chunkRequested = false;
  let chunkLoaded!: () => void;
  const photoChunkReady = new Promise<void>(resolve => { chunkLoaded = resolve; });
  await page.route('**/assets/PhotoCashout-*.js', async route => {
    chunkRequested = true;
    await new Promise(resolve => setTimeout(resolve, 200));
    await route.continue();
    chunkLoaded();
  });

  await createAccount(page);
  await newSession(page, 'Friday night');
  await installWatchers(page);

  let holdCreate = true;
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST' || !holdCreate) { await route.continue(); return; }
    holdCreate = false;
    await new Promise(resolve => setTimeout(resolve, 250));
    await route.continue();
  });

  const dialog = await openNewSession(page);
  await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Saturday game');
  await typeInput(dialog.getByLabel('Session date', { exact: true }), '2026-11-11');
  await resetWatch(page);
  await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Saturday game', exact: true })).toBeVisible();
  expect((await readWatch(page)).unconfirmedPanel).toBe(0);
  await page.unroute('**/api/sessions');

  await Promise.race([photoChunkReady, page.waitForTimeout(1500)]);
  expect(chunkRequested).toBe(true);
  const sam = await addPlayer(page, 'Sam');
  await openMoney(page, sam.id, 'Cash out');
  await resetWatch(page);
  await page.getByRole('button', { name: 'Count chips from photo', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Back to manual cash-out', exact: true })).toBeVisible();
  expect((await readWatch(page)).photoLoading).toBe(0);
  await page.unroute('**/assets/PhotoCashout-*.js');
});

// Intent (docs/ARCHITECTURE.md — newer write disables old Undo): queuing a newer online money write clears the prior
// Saved confirmation and Undo action immediately during the 150 ms grace window so Undo cannot reverse an earlier entry while the new write is in flight.
test('clears prior Saved confirmation and Undo immediately while a newer online money write is in flight', async ({ page }) => {
  await createAccount(page);
  const session = await newSession(page, 'Friday night');
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '50', { method: 'venmo' });
  await expect(page.getByTestId('saved-confirmation')).toContainText('$50.00');
  await expect(page.getByTestId('saved-confirmation').getByRole('button', { name: 'Undo', exact: true })).toBeVisible();

  let releaseHold!: () => void;
  let held = false;
  const gate = new Promise<void>(resolve => { releaseHold = resolve; });
  const holdHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    if (route.request().method() === 'POST' && !held) {
      held = true;
      await gate;
    }
    await route.continue().catch(() => {});
  };
  await page.route(`**/api/sessions/${session.session.id}/entries`, holdHandler);

  try {
    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await typeInput(page.getByTestId('money-amount'), '25');
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => held).toBe(true);
    const duringHold = await page.evaluate(() => ({
      savedConfirmation: document.querySelectorAll('[data-testid="saved-confirmation"]').length,
      undoButtons: [...document.querySelectorAll('.notice button')].filter(el => el.textContent?.trim() === 'Undo').length,
      notSavedToast: [...document.querySelectorAll('.notice')].filter(el => (el.textContent ?? '').includes('Not saved yet')).length,
    }));
    expect(duringHold).toEqual({ savedConfirmation: 0, undoButtons: 0, notSavedToast: 0 });

    releaseHold();
    await expect(page.getByTestId('saved-confirmation')).toContainText('$25.00');
    await page.getByTestId('saved-confirmation').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(async () => (await current(page, session.session.id)).entries.filter(entry => entry.voids_entry_id).length).toBe(2);
    const afterUndo = await current(page, session.session.id);
    expect(afterUndo.totals.total_in_minor).toBe('5000');
    expect(afterUndo.players[0]!.payment_in_minor).toBe('5000');
  } finally {
    releaseHold();
    await page.unroute(`**/api/sessions/${session.session.id}/entries`, holdHandler);
  }
});

// Intent (frame-0 warm reload): opening a sheet while unchanged /api/auth/me?bootstrap=1 and GET /api/players?q=
// resolve in the background runs zero IndexedDB transactions on either poker-banker or poker-banker-cache.
test('skips redundant snapshot and roster cache writes when unchanged bootstrap and prefetch finish during frame-0 sheet open', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Friday night');
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '50', { method: 'venmo' });

  await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
  await typeInput(page.getByTestId('money-amount'), '73.45');
  await keepMoneyDraft(page);

  let releaseAuth!: () => void;
  const authGate = new Promise<void>(resolve => { releaseAuth = resolve; });
  let authSeen = false;
  const authHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    if (!authSeen) {
      authSeen = true;
      await authGate;
    }
    await route.continue().catch(() => {});
  };
  await page.route('**/api/auth/me*', authHandler);

  let playersPrefetchDone!: () => void;
  const playersPrefetchSeen = new Promise<void>(resolve => { playersPrefetchDone = resolve; });
  const playersHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.pathname === '/api/players' && url.searchParams.get('q') === '') {
      await route.continue().catch(() => {});
      playersPrefetchDone();
      return;
    }
    await route.continue().catch(() => {});
  };
  await page.route('**/api/players*', playersHandler);

  try {
    await page.reload();
    await expect(page.getByTestId(`player-${maya.id}`)).toBeVisible();
    await expect.poll(() => authSeen).toBe(true);
    await installWatchers(page);

    await resetWatch(page);
    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await expect(page.getByTestId('money-amount')).toHaveValue('73.45');

    const authResponse = page.waitForResponse(response => response.url().includes('/api/auth/me') && response.status() === 200);
    const playersResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/players' && url.searchParams.get('q') === '' && response.status() === 200;
    });
    releaseAuth();
    await Promise.all([authResponse, playersPrefetchSeen, playersResponse]);
    await page.waitForTimeout(80);

    const watch = await readWatch(page);
    expect(watch).toMatchObject({
      restoringDraft: 0,
      moneyInputDisabled: 0,
      moneySubmitDisabled: 0,
      firstMoneyValue: '73.45',
      txCount: 0,
      txLog: [],
    });
  } finally {
    releaseAuth();
    await page.unroute('**/api/auth/me*', authHandler);
    await page.unroute('**/api/players*', playersHandler);
  }
});
