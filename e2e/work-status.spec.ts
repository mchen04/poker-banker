import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { addPlayer, call, createAccount, current, keepMoneyDraft, money, newSession, openMoney, workerReady } from './helpers';
import { typeInput } from './input';

async function clearSnapshots(page: Page) {
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('poker-banker');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('snapshots', 'readwrite');
      tx.objectStore('snapshots').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
}

// Shared status contract (docs/UX.md): offline with no saved copy must never look like empty history,
// must offer Retry and Open sessions, and idle views must leave no empty status gap.
test('offline no-copy stays distinct from empty history, keeps Retry and Open sessions, and leaves no idle status gap', async ({ page, context }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const account = await createAccount(page);
  const session = await newSession(page, 'Friday night');
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '100', { method: 'venmo' });
  await workerReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.locator('.offline-banner')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Friday night', exact: true })).toBeVisible();
    await expect(page.getByTestId('totals')).toContainText('$100.00');

    await clearSnapshots(page);
    await page.goto(`/?session=${session.session.id}`);
    await expect(page.getByRole('heading', { name: 'No saved copy on this device', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toHaveCount(0);
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    const openSessions = page.getByRole('button', { name: 'Open sessions', exact: true });
    await expect(retry).toBeVisible();
    await expect(openSessions).toBeVisible();
    expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await openSessions.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await openSessions.click();
    await expect(page.getByTestId('sessions-screen')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No saved sessions on this device', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back to table', exact: true }).click();

    await page.evaluate(id => localStorage.removeItem(`pb-session-${id}`), account.banker.id);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'No saved copy on this device', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open sessions', exact: true })).toBeVisible();

    await context.setOffline(false);
    await expect(page.getByRole('heading', { name: 'Friday night', exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('totals')).toContainText('$100.00');
    await expect(page.locator('.offline-banner')).toHaveCount(0);
    const idle = await page.evaluate(() => ({
      shellHeight: document.querySelector('.shell-status')?.getBoundingClientRect().height ?? -1,
      workspaceHeight: document.querySelector('.workspace-status')?.getBoundingClientRect().height ?? -1,
      statusVar: getComputedStyle(document.documentElement).getPropertyValue('--status-height').trim(),
    }));
    expect(idle).toEqual({ shellHeight: 0, workspaceHeight: 0, statusVar: '0px' });
  } finally {
    await context.setOffline(false);
  }
});

test.describe('shared status recovery and press stability', () => {
  test.use({ serviceWorkers: 'block' });

  // Shared status contract (docs/UX.md): other-session rejections stay reachable via Sessions,
  // local-failure errors stay beside Retry inside sheets and aligned on the workspace,
  // and pending writes never enter confirmed totals.
  test('other-session rejections reach Sessions and storage failure errors stay beside recovery', async ({ page, context }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    const older = await newSession(page, 'Thursday game');
    const maya = await addPlayer(page, 'Maya');
    const friday = await newSession(page, 'Friday night');
    await call(page, `/sessions/${friday.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya.id });
    await money(page, maya.id, '100', { method: 'venmo' });

    await page.goto(`/?session=${older.session.id}`);
    await expect(page.getByRole('heading', { name: 'Thursday game', exact: true })).toBeVisible();
    await context.setOffline(true);
    try {
      await openMoney(page, maya.id);
      await typeInput(page.getByTestId('money-amount'), '40');
      await page.getByTestId('money-submit').click();
      await expect(page.getByRole('region', { name: 'Unsent entries', exact: true })).toContainText('$40.00');
      await expect(page.getByTestId('totals')).not.toContainText('$40.00');
      await call(page, `/sessions/${older.session.id}/delete`, 'POST', { op_id: randomUUID() });
    } finally {
      await context.setOffline(false);
    }

    const unsent = page.getByRole('region', { name: 'Unsent entries', exact: true });
    await expect(unsent.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await page.goto(`/?session=${friday.session.id}`);
    await expect(page.getByRole('heading', { name: 'Friday night', exact: true })).toBeVisible();
    await expect(unsent).toContainText('This entry belongs to another or deleted session');
    await expect(unsent.getByRole('button', { name: 'Open sessions', exact: true })).toBeVisible();

    await unsent.getByRole('button', { name: 'Open sessions', exact: true }).click();
    await expect(page.getByTestId('sessions-screen')).toBeVisible();
    await expect(page.getByTestId('recently-deleted-sessions')).toBeVisible();
    await page.getByRole('button', { name: 'Back to table', exact: true }).click();

    await unsent.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(unsent).toHaveCount(0);
    expect((await current(page, friday.session.id)).totals.total_in_minor).toBe('10000');

    await openMoney(page, maya.id);
    const amount = page.getByTestId('money-amount');
    await typeInput(amount, '10');
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
        if (this.name === 'drafts') throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
        return key === undefined ? put.call(this, value) : put.call(this, value, key);
      };
      window.addEventListener('status-storage-ok', () => { IDBObjectStore.prototype.put = put; }, { once: true });
    });
    await typeInput(amount, '123');
    const dialog = page.getByRole('dialog');
    const sheetStatus = dialog.getByRole('status').filter({ hasText: 'Retry saving draft' });
    await expect(sheetStatus).toContainText('Not saved on this device');
    await expect(sheetStatus).toContainText('Storage quota exceeded');
    await expect(page.locator('.workspace-status .error')).toHaveCount(0);

    await keepMoneyDraft(page);
    const workspaceStatus = page.locator('.workspace-status').getByRole('status').filter({ hasText: 'Retry saving draft' });
    await expect(workspaceStatus).toContainText('Storage quota exceeded');
    const panelBox = await workspaceStatus.boundingBox();
    expect(panelBox!.x).toBeGreaterThanOrEqual(15);
    expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(393 - 15);

    await page.evaluate(() => window.dispatchEvent(new Event('status-storage-ok')));
    await workspaceStatus.getByRole('button', { name: 'Retry saving draft', exact: true }).click();
    await expect(workspaceStatus).toHaveCount(0);
  });

  // Press stability contract (docs/UX.md): arriving offline, storage, or save notices
  // must not shift a button out from under a held press.
  test('async offline, storage failure, and delayed save notices do not move a pressed target', async ({ page, context }) => {
    await page.setViewportSize({ width: 393, height: 659 });
    await createAccount(page);
    const session = await newSession(page, 'Friday night');
    const maya = await addPlayer(page, 'Maya');
    await money(page, maya.id, '50', { method: 'venmo' });
    let lastPlayer = maya;
    for (const name of ['Leo', 'June', 'Theo', 'Bea', 'Sam', 'Ava', 'Tim', 'Jack', 'Ana']) {
      lastPlayer = await addPlayer(page, name);
    }

    // 1. Offline status arriving while pointer is held on Rebuy must not shift Rebuy.
    const rebuy = page.getByTestId(`repeat-buy-in-${maya.id}`);
    const beforeRebuy = (await rebuy.boundingBox())!;
    await page.mouse.move(beforeRebuy.x + beforeRebuy.width / 2, beforeRebuy.y + beforeRebuy.height / 2);
    await page.mouse.down();
    await context.setOffline(true);
    await page.waitForTimeout(150);
    const duringOffline = (await rebuy.boundingBox())!;
    expect(duringOffline.y).toBe(beforeRebuy.y);
    expect(duringOffline.x).toBe(beforeRebuy.x);
    await page.mouse.up();
    await expect(page.getByRole('dialog', { name: `Rebuy · ${maya.display_name}`, exact: true })).toBeVisible();
    await expect(page.locator('.offline-banner')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const offlineBanner = await page.evaluate(() => ({
      shellHeight: document.querySelector('.shell-status')?.getBoundingClientRect().height ?? -1,
      statusVar: getComputedStyle(document.documentElement).getPropertyValue('--status-height').trim(),
    }));
    expect(offlineBanner.shellHeight).toBeGreaterThan(0);
    expect(offlineBanner.statusVar).toBe(`${offlineBanner.shellHeight}px`);
    await context.setOffline(false);
    await expect(page.locator('.offline-banner')).toHaveCount(0);
    const clearedBanner = await page.evaluate(() => ({
      shellHeight: document.querySelector('.shell-status')?.getBoundingClientRect().height ?? -1,
      statusVar: getComputedStyle(document.documentElement).getPropertyValue('--status-height').trim(),
      scrollPaddingTop: getComputedStyle(document.documentElement).scrollPaddingTop,
    }));
    expect(clearedBanner).toEqual({ shellHeight: 0, statusVar: '0px', scrollPaddingTop: '0px' });

    // 2. Shell/storage error arriving while pointer is held on Add player must not shift Add player.
    const addButton = page.getByRole('button', { name: 'Add player', exact: true });
    const beforeAdd = (await addButton.boundingBox())!;
    await page.mouse.move(beforeAdd.x + beforeAdd.width / 2, beforeAdd.y + beforeAdd.height / 2);
    await page.mouse.down();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('pb-storage-error', { detail: 'Transient disk pressure' })));
    await page.waitForTimeout(150);
    const duringError = (await addButton.boundingBox())!;
    expect(duringError.y).toBe(beforeAdd.y);
    await page.mouse.up();
    await expect(page.getByRole('dialog', { name: 'Add player', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.workspace-status')).toContainText('Transient disk pressure');

    // 3. A delayed save confirmation arriving while a target is already pressed must not scroll the table.
    let release!: () => void;
    let arrived!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const sent = new Promise<void>(resolve => { arrived = resolve; });
    let intercept = true;
    await page.route(`**/api/sessions/${session.session.id}/entries`, async route => {
      if (route.request().method() !== 'POST' || !intercept) { await route.continue(); return; }
      intercept = false;
      const response = await route.fetch();
      arrived();
      await held;
      await route.fulfill({ response });
    });
    try {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByTestId('session-bottom-bar').getByRole('button', { name: 'Buy-in', exact: true }).click();
      await page.getByTestId(`choose-buy-in-${lastPlayer.id}`).click();
      await typeInput(page.getByTestId('money-amount'), '20');
      await page.getByTestId('money-submit').click();
      await sent;
      await expect(page.getByRole('dialog')).toHaveCount(0);
      const mayaRow = page.getByTestId(`player-${maya.id}`);
      const beforeRow = (await mayaRow.boundingBox())!;
      await page.mouse.move(beforeRow.x + beforeRow.width / 2, beforeRow.y + beforeRow.height / 2);
      await page.mouse.down();
      release();
      await expect(page.getByTestId('saved-confirmation')).toContainText('$20.00');
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect((await mayaRow.boundingBox())!.y).toBe(beforeRow.y);
      await page.mouse.up();
      await expect(page.getByRole('dialog', { name: 'Maya', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      expect((await current(page, session.session.id)).entries.filter(entry => entry.player_id === lastPlayer.id && entry.kind === 'buy_in')).toHaveLength(1);
    } finally {
      release?.();
      await page.unroute(`**/api/sessions/${session.session.id}/entries`);
    }
  });
});
