import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { addPlayer, createAccount, current, money, newSession } from './helpers';
import { typeInput } from './input';

async function addDuplicate(page: Page, name: string) {
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await typeInput(page.getByLabel('Search players', { exact: true }), name);
  await page.getByRole('checkbox', { name: 'This is a different person' }).check();
  await page.getByRole('button', { name: `Add '${name}' as new`, exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const state = await current(page);
  return state.players.filter(player => player.display_name === name).at(-1)!;
}

async function queueBuyIn(page: Page, playerId: string) {
  await page.getByTestId('session-bottom-bar').getByRole('button', { name: 'Buy-in', exact: true }).click();
  await page.getByTestId(`choose-buy-in-${playerId}`).click();
  await typeInput(page.getByTestId('money-amount'), '20');
  await page.getByTestId('money-submit').click();
}

const roster = ['Ann', 'Ben', 'Cal', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo', 'Kai', 'Lia', 'Moe', 'Nia', 'Oli', 'Pia'];

async function seatTable(page: Page) {
  await page.setViewportSize({ width: 393, height: 852 });
  await createAccount(page);
  await newSession(page, 'Sheet scroll');
  const players = [];
  for (const name of roster) players.push(await addPlayer(page, name));
  return players;
}

async function scrollToPlayer(page: Page, playerId: string) {
  await page.getByTestId(`player-${playerId}`).evaluate(element => element.scrollIntoView({ block: 'center' }));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  return page.evaluate(() => window.scrollY);
}

async function openMoneySheet(page: Page, playerId: string, kind: 'Buy-in' | 'Cash out') {
  await page.getByTestId(`player-${playerId}`).click();
  await page.getByRole('dialog').getByRole('button', { name: kind, exact: true }).click();
  await expect(page.getByTestId('money-amount')).toBeEnabled();
}

async function closeSheet(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function expectScroll(page: Page, expected: number) {
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(expected);
}

test('a money sheet opened from a scrolled table keeps the table position on cancel and save', async ({ page }) => {
  const players = await seatTable(page);
  const cancelled = await scrollToPlayer(page, players[8]!.id);
  await openMoneySheet(page, players[8]!.id, 'Buy-in');
  await closeSheet(page);
  await expectScroll(page, cancelled);
  const saved = await scrollToPlayer(page, players[9]!.id);
  await openMoneySheet(page, players[9]!.id, 'Buy-in');
  await typeInput(page.getByTestId('money-amount'), '20');
  await page.getByTestId('money-submit').click();
  await expect(page.getByTestId('saved-confirmation')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(page.getByTestId(`player-${players[9]!.id}`)).toBeInViewport();
});

test('closing local Players sheets and the rename and filter sheets keeps the next money sheet scroll', async ({ page }) => {
  const players = await seatTable(page);
  const player = players[4]!;
  await page.getByRole('button', { name: 'Players', exact: true }).click();
  await page.getByTestId(`roster-player-${player.id}`).click();
  await page.getByRole('button', { name: 'Rename player', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await closeSheet(page);
  await page.getByRole('button', { name: /^Filter ·/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await closeSheet(page);
  await page.getByRole('button', { name: 'Back to players', exact: true }).click();
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  const scrolled = await scrollToPlayer(page, player.id);
  await openMoneySheet(page, player.id, 'Buy-in');
  await closeSheet(page);
  await expectScroll(page, scrolled);
});

test('closing a local delete player sheet keeps the next money sheet scroll', async ({ page }) => {
  const players = await seatTable(page);
  const player = players[6]!;
  await page.getByRole('button', { name: 'Players', exact: true }).click();
  await page.getByTestId(`roster-player-${player.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await closeSheet(page);
  await page.getByRole('button', { name: 'Back to players', exact: true }).click();
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  const scrolled = await scrollToPlayer(page, player.id);
  await openMoneySheet(page, player.id, 'Buy-in');
  await typeInput(page.getByTestId('money-amount'), '20');
  await page.getByTestId('money-submit').click();
  await expect(page.getByTestId('saved-confirmation')).toBeVisible();
  await expectScroll(page, scrolled);
});

test('a cash out to photo and back to manual keeps the original table scroll', async ({ page }) => {
  const players = await seatTable(page);
  const player = players[10]!;
  const scrolled = await scrollToPlayer(page, player.id);
  await openMoneySheet(page, player.id, 'Cash out');
  await page.getByTestId('photo-cashout-open').click();
  await expect(page.getByTestId('photo-manual-back')).toBeVisible();
  await page.getByTestId('photo-manual-back').click();
  await expect(page.getByTestId('money-amount')).toBeEnabled();
  await closeSheet(page);
  await expectScroll(page, scrolled);
});

test('the post-save scroll targets the submitted row, not a prefix or the first duplicate', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  await newSession(page, 'Scroll target');
  const firstAlice = await addPlayer(page, 'Alice');
  for (const name of ['Bea', 'Cy', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo']) await addPlayer(page, name);
  await addPlayer(page, 'Al');
  const secondAlice = await addDuplicate(page, 'Alice');
  await page.evaluate(() => window.scrollTo(0, 0));
  await queueBuyIn(page, secondAlice.id);
  const toast = page.getByTestId('saved-confirmation');
  await expect(toast).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect.poll(async () => {
    const toastBox = await toast.boundingBox();
    const target = await page.getByTestId(`player-${secondAlice.id}`).boundingBox();
    return Boolean(target && toastBox && target.y + target.height <= toastBox.y + 1);
  }).toBe(true);
  const prefix = await page.getByTestId(`player-${firstAlice.id}`).boundingBox();
  expect(prefix && prefix.y < 0).toBe(true);
  await expect(page.locator('.notice .sr-only')).toHaveText('Saved buy-in · Alice · $20.00');
  await expect(page.locator('.notice-visual')).toHaveAttribute('aria-hidden', 'true');
});

test('a replayed offline entry does not scroll the page, even with a sheet open', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  await newSession(page, 'Replay');
  await addPlayer(page, 'Alice');
  for (const name of ['Bea', 'Cy', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo']) await addPlayer(page, name);
  const last = await addDuplicate(page, 'Alice');
  await page.context().setOffline(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await queueBuyIn(page, last.id);
  await expect(page.getByTestId('save-status')).toContainText('Not saved yet');
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByTestId('saved-confirmation')).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(900);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('a replayed offline entry does not scroll the page with no sheet open', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  await newSession(page, 'Replay alone');
  await addPlayer(page, 'Alice');
  for (const name of ['Bea', 'Cy', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo']) await addPlayer(page, name);
  const last = await addDuplicate(page, 'Alice');
  await page.context().setOffline(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await queueBuyIn(page, last.id);
  await expect(page.getByTestId('save-status')).toContainText('Not saved yet');
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByTestId('saved-confirmation')).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(900);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('a sheet opened right after an Activity correction on a scrolled table takes taps where it is drawn', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Correction then sheet');
  const players = [];
  for (const name of ['Ann', 'Ben', 'Cal', 'Dee']) {
    const player = await addPlayer(page, name);
    await money(page, player.id, '100', { method: 'cash' });
    players.push(player);
  }
  await money(page, players[0]!.id, '195', { kind: 'Cash out' });
  const cashOut = (await current(page)).entries.find(entry => entry.kind === 'cash_out')!;
  await page.getByTestId(`entry-${cashOut.id}`).getByRole('button').click();
  await page.getByRole('dialog').locator('input.amount-input').fill('196');
  await page.getByRole('button', { name: 'Save correction', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openMoneySheet(page, players[1]!.id, 'Cash out');
  const hit = await page.getByTestId('money-amount').evaluate(element => {
    const box = element.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === element;
  });
  expect(hit).toBe(true);
});
