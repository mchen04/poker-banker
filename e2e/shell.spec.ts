import { randomUUID } from 'node:crypto';
import { test, expect } from './fixtures';
import { addPlayer, call, createAccount, current, fixtureSession, money, newSession, switchSession, workspaceReady } from './helpers';
import { typeInput } from './input';

// The approved shell must preserve each tab's reading position and report, without silently picking a player.
test('both tabs offer only the next session action, returning to the same search, report and table', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  const nav = page.getByRole('navigation', { name: 'Table navigation' });
  const action = page.getByTestId('session-bottom-bar').getByRole('button');
  const tab = (name: 'Table' | 'Players') => nav.getByRole('button', { name, exact: true }).click();
  async function both(label: string, title: string) {
    for (const name of ['Table', 'Players'] as const) {
      await tab(name);
      await expect(action).toHaveText(label);
      await action.click();
      await expect(page.getByRole('dialog', { name: title, exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(nav.locator('[aria-pressed=true]')).toHaveText('Table');
    }
  }
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Players']);
  await expect(page.getByRole('heading', { name: 'Start a game', exact: true })).toBeVisible();
  await expect(action).toHaveText('Create session');
  await tab('Players');
  await expect(action).toHaveText('New session');
  await action.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(nav.locator('[aria-pressed=true]')).toHaveText('Table');
  await expect(page.getByRole('heading', { name: 'Start a game', exact: true })).toBeVisible();
  await expect(action).toHaveText('Create session');
  const game = await newSession(page, 'Saturday game');
  await both('Add player', 'Add player');
  const maya = await addPlayer(page, 'Maya');
  await both('Buy-in', 'Choose player');
  expect((await current(page)).entries).toHaveLength(0);
  await money(page, maya.id, '50', { paid: true });
  const paid = await money(page, maya.id, '50', { kind: 'Cash out', paid: true });
  expect(paid.players[0]!.state).toBe('cashed_out');
  await both('Buy-in', 'Choose player');
  expect((await current(page)).revision).toBe(paid.revision);
  const closed = await fixtureSession(page, maya.id, { name: 'Friday game', day: '2026-11-06', result: '0', hours: 1 });
  await switchSession(page, closed.session.id);
  await both('New session', 'New session');
  await switchSession(page, game.session.id);
  for (const name of ['Leo', 'June', 'Theo', 'Bea', 'Sam', 'Lia', 'Ben', 'Alex', 'Riley', 'Noah', 'Rose']) {
    await call(page, `/sessions/${game.session.id}/players`, 'POST', { op_id: randomUUID(), new_player_name: name });
  }
  await page.reload(); await workspaceReady(page);
  await expect(page.locator('.player-card')).toHaveCount(12);
  await page.evaluate(() => scrollTo(0, 180));
  await tab('Players');
  const search = page.getByLabel('Find a player');
  await typeInput(search, 'Maya');
  await page.getByTestId(`roster-player-${maya.id}`).click();
  const month = page.getByRole('button', { name: 'Month', exact: true });
  await month.click();
  await page.evaluate(() => scrollTo(0, 120));
  await tab('Table');
  expect(await page.evaluate(() => scrollY)).toBe(180);
  await tab('Players');
  await expect(month).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => scrollY)).toBe(120);
  await page.getByRole('button', { name: 'Back to players' }).click();
  await expect(search).toHaveValue('Maya');
});

// The end inset is the actual obstruction plus 12px, not an estimate of an absent or single-line notice.
test('the last entry and roster controls clear the live bar, Undo, safe area and visual keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await createAccount(page);
  const game = await newSession(page, 'Friday night');
  const maya = await addPlayer(page, 'Maya');
  const path = `/sessions/${game.session.id}`;
  for (const name of ['Leo', 'June', 'Theo', 'Bea', 'Sam', 'Lia', 'Ben', 'Alex']) {
    await call(page, `${path}/players`, 'POST', { op_id: randomUUID(), new_player_name: name });
  }
  await page.reload(); await workspaceReady(page);
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--safe-bottom', '34px');
    document.documentElement.style.setProperty('--safe-top', '59px');
  });
  const bar = page.locator('.bottom-navigation');
  const notice = page.getByTestId('saved-confirmation');
  async function gapError(last: string) {
    return page.evaluate(last => {
      scrollTo(0, document.documentElement.scrollHeight);
      const floor = document.querySelector('.notice') ?? document.querySelector('.bottom-navigation')!;
      const edge = floor.getBoundingClientRect().top;
      const padding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom);
      // Scroll limits are whole pixels, but rows can end on fractional line boxes.
      return Math.max(Math.abs(edge - document.querySelector(last)!.getBoundingClientRect().bottom - 12),
        Math.abs(padding - (innerHeight - edge + 12)));
    }, last);
  }
  await expect.poll(() => gapError('.session-table')).toBeLessThan(1);
  await bar.getByRole('button', { name: 'Buy-in' }).click();
  await page.getByTestId(`choose-buy-in-${maya.id}`).click();
  await typeInput(page.getByTestId('money-amount'), '50');
  await page.getByTestId('money-submit').click();
  await notice.getByRole('button', { name: 'Undo' }).focus();
  await expect.poll(() => gapError('.activity')).toBeLessThan(1);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect.poll(() => gapError('.activity')).toBeLessThan(1);
  const bounds = await bar.boundingBox();
  const strip = await notice.boundingBox();
  expect(strip!.y + strip!.height).toBeCloseTo(bounds!.y, 0);
  expect((await current(page)).totals.total_in_minor).toBe('5000');
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await bar.getByRole('button', { name: 'Players' }).click();
  await expect(page.getByTestId(`roster-player-${maya.id}`)).toBeVisible();
  await page.context().setOffline(true);
  await expect(page.locator('.offline-banner')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const top = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
    return top - document.querySelector('.offline-banner')!.getBoundingClientRect().bottom;
  })).toBe(0);
  await page.getByLabel('Find a player').focus();
  await page.evaluate(() => {
    Object.defineProperty(visualViewport!, 'height', { configurable: true, value: 380 });
    visualViewport!.dispatchEvent(new Event('resize'));
  });
  const keyboard = await bar.boundingBox();
  expect(keyboard!.y + keyboard!.height).toBeCloseTo(380, 0);
  await expect.poll(() => gapError('.account-section')).toBeLessThan(1);
});
