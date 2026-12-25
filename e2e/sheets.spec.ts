import { test, expect } from './fixtures';
import { addPlayer, createAccount, current, menu, newSession, openMoney, storedDraft } from './helpers';
import { typeInput } from './input';
import type { Locator, Page } from '@playwright/test';

async function keyboard(page: Page) {
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value: 380 });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect(page.locator('.sheet-backdrop')).toHaveCSS('height', '380px');
}

async function aboveAction(control: Locator) {
  return control.evaluate(element => {
    const sheet = element.closest('[role="dialog"]')!;
    const field = element.getBoundingClientRect();
    const header = sheet.querySelector('header')!.getBoundingClientRect();
    const footer = sheet.querySelector('footer')!.getBoundingClientRect();
    return field.top >= header.bottom && field.bottom <= footer.top && footer.bottom <= 380;
  });
}

test.use({ viewport: { width: 393, height: 659 }, serviceWorkers: 'block' });

// The phone layout calls for a left title and an explanation that stays with the invalid field above Save.
test('a settings sheet keeps the invalid blind, its explanation and Save together above the keyboard', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Friday night');
  await menu(page, 'Session settings');
  const dialog = page.getByRole('dialog', { name: 'Session settings' });
  const save = dialog.getByRole('button', { name: 'Save settings' });
  const blind = dialog.getByLabel('Big blind');
  await expect(dialog.getByLabel('Session name')).toBeFocused();
  const title = await dialog.getByRole('heading', { name: 'Session settings' }).boundingBox();
  expect(title!.x).toBe((await save.boundingBox())!.x);
  await keyboard(page);
  await typeInput(blind, '1.005');
  await save.click();
  await expect(blind).toBeFocused();
  await expect(blind).toHaveValue('1.005');
  await expect.poll(() => aboveAction(dialog.getByRole('alert'))).toBe(true);
  expect(await aboveAction(blind)).toBe(true);
  await expect(save).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Session menu', exact: true })).toBeFocused();
});

// The draft recovery contract requires a single scrolling body even when storage fails mid-entry.
test('the focused amount and retry share one scroll area without losing the draft or the pinned action', async ({ page }) => {
  const { banker } = await createAccount(page);
  const { session } = await newSession(page, 'Saturday game');
  const player = await addPlayer(page, 'Maya');
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addStyleTag({ content: ':root { --safe-top: 59px; --safe-bottom: 34px }' });
  await openMoney(page, player.id);
  const amount = page.getByTestId('money-amount');
  const submit = page.getByTestId('money-submit');
  await keyboard(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'drafts') throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
    window.addEventListener('storage-available', () => { IDBObjectStore.prototype.put = put; }, { once: true });
  });
  await typeInput(amount, '123');
  const dialog = page.getByRole('dialog');
  const retry = dialog.getByRole('button', { name: 'Retry saving draft' });
  await expect(retry).toBeVisible();
  await expect(dialog.getByRole('status').filter({ hasText: 'Retry saving draft' })).toContainText('Not saved on this device');
  const scrollers = await dialog.evaluate(sheet => [...sheet.querySelectorAll('*')].filter(e =>
    /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1).length);
  expect(scrollers).toBe(1);
  await expect.poll(() => aboveAction(amount)).toBe(true);
  const pinned = await submit.boundingBox();
  expect(pinned!.y + pinned!.height).toBeLessThanOrEqual(380 - 34);
  expect((await dialog.getByRole('button', { name: 'Cancel' }).boundingBox())!.y).toBeGreaterThanOrEqual(59);
  await page.keyboard.press('Shift+Tab');
  await expect(retry).toBeFocused();
  await expect.poll(() => aboveAction(retry)).toBe(true);
  expect(await submit.boundingBox()).toEqual(pinned);
  await page.evaluate(() => window.dispatchEvent(new Event('storage-available')));
  await retry.click();
  await expect(retry).toHaveCount(0);
  const key = `${banker.id}/${session.id}/buy_in/${player.id}`;
  await expect.poll(() => storedDraft(page, key)).toMatchObject({ amount: '123' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(amount).toHaveValue('123');
  expect((await current(page)).entries).toEqual([]);
});

// A new table destination can win the unlock frame before the old sheet receives a scroll event.
test('a table scroll on the first frame after Escape outlives queued keyboard restoration', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Friday night');
  for (const name of ['Sam', 'Ava', 'Tim', 'June', 'Theo', 'Jack', 'Ana', 'Maya']) await addPlayer(page, name);
  const player = await addPlayer(page, 'Patrick');
  await menu(page, 'Session settings');
  await typeInput(page.getByLabel('Location', { exact: true }), 'Oakland');
  const destination = await page.getByTestId(`player-${player.id}`).evaluateHandle(row => ({
    landing: new Promise<{ requested: number; settled: number }>(resolve => {
      const move = () => {
        if (document.querySelector('[role="dialog"]') || document.body.style.position === 'fixed') {
          requestAnimationFrame(move);
          return;
        }
        row.scrollIntoView({ block: 'center' });
        const requested = scrollY;
        requestAnimationFrame(() => requestAnimationFrame(() => resolve({ requested, settled: scrollY })));
      };
      requestAnimationFrame(move);
    }),
  }));
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const { requested, settled } = await destination.evaluate(result => result.landing);
  expect(requested).toBeGreaterThan(0);
  expect(settled).toBe(requested);
});

// macOS WebKit leaves activeElement off pointer-clicked buttons, so Escape must still return to the trigger.
test('closing a pointer-opened Session menu returns focus to the menu button instead of prior focus or main', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Friday night');
  const sessionMenu = page.getByRole('button', { name: 'Session menu', exact: true });
  await page.getByRole('button', { name: 'Switch session', exact: true }).focus();
  await sessionMenu.click();
  await expect(page.getByRole('dialog', { name: 'Session menu' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(sessionMenu).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Session menu' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(sessionMenu).toBeFocused();

  await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('main.workspace');
    if (main) { main.tabIndex = -1; main.focus(); }
  });
  await sessionMenu.click();
  await expect(page.getByRole('dialog', { name: 'Session menu' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(sessionMenu).toBeFocused();
});
