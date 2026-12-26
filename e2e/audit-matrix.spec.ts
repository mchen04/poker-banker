import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures';
import { addPlayer, createAccount, current, money, newSession } from './helpers';
import { typeInput } from './input';

// Intent: six shorter phone tap paths and Undo strip 52 vs 53 px clearance geometry.
test('all six shorter phone tap paths save real state with their documented control counts', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await createAccount(page);

  async function countControls(action: (tap: (control: Locator) => Promise<void>) => Promise<void>) {
    const names: string[] = [];
    await action(async control => {
      names.push(await control.getAttribute('aria-label') ?? (await control.innerText()).trim());
      await control.click();
    });
    return names;
  }

  // 1. Create first session from confirmed empty Table: 1 control.
  await expect(page.getByRole('heading', { name: 'Start a game', exact: true })).toBeVisible();
  const createFirst = await countControls(async tap => {
    await typeInput(page.getByLabel('Session name', { exact: true }), 'First tap table');
    await tap(page.getByTestId('session-bottom-bar').getByRole('button', { name: 'Create session', exact: true }));
  });
  await expect(page.getByRole('heading', { name: 'First tap table', exact: true })).toBeVisible();
  expect(createFirst).toHaveLength(1);
  const firstSession = await current(page);
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '100', { method: 'venmo' });

  // 2. Review timing from elapsed timer: 1 control.
  const openTiming = await countControls(async tap => {
    await tap(page.getByTestId('session-timer'));
  });
  await expect(page.getByRole('dialog', { name: 'Correct times', exact: true })).toBeVisible();
  expect(openTiming).toHaveLength(1);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  // 3. Share and copy from header Share session -> Enable sharing: 2 controls.
  const shareEnable = await countControls(async tap => {
    await tap(page.getByRole('button', { name: 'Share session', exact: true }));
    await tap(page.getByRole('button', { name: 'Enable sharing', exact: true }));
  });
  expect(shareEnable).toHaveLength(2);
  const viewerLink = await page.getByLabel('Viewer link', { exact: true }).inputValue();
  expect(viewerLink.endsWith(`/v/${(await current(page)).session.share_token}`)).toBe(true);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  // 4. Paid-up re-entry with remembered method: 2 controls.
  await money(page, maya.id, '100', { kind: 'Cash out', paid: true, method: 'venmo' });
  const reenter = await countControls(async tap => {
    await tap(page.locator(`[data-player="${maya.id}"]`).getByRole('button', { name: 'Re-enter Maya', exact: true }));
    await expect(page.getByRole('group', { name: 'Payment method', exact: true }).getByRole('button', { name: 'Venmo', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await typeInput(page.getByTestId('money-amount'), '50');
    await tap(page.getByTestId('money-submit'));
  });
  expect(reenter).toHaveLength(2);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('saved-confirmation')).toContainText('$50.00');
  await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
  expect((await current(page)).totals.total_in_minor).toBe('15000');

  // 5. Empty open table suggested seat: 1 control (writes zero money and starts no timer).
  await newSession(page, 'Empty suggested table');
  const seatSuggested = await countControls(async tap => {
    await tap(page.getByRole('button', { name: 'Add Maya', exact: true }));
  });
  await expect(page.getByTestId(`player-${maya.id}`)).toBeVisible();
  expect(seatSuggested).toHaveLength(1);
  const afterSeat = await current(page);
  expect(afterSeat.players.map(player => player.id)).toEqual([maya.id]);
  expect(afterSeat.entries).toHaveLength(0);
  expect(afterSeat.session.started_at).toBeNull();

  // 6. Switch session from Players via bar Sessions tab -> game: 2 controls.
  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
  const switchFromPlayers = await countControls(async tap => {
    await tap(page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Sessions', exact: true }));
    await tap(page.getByTestId('sessions-screen').getByTestId(`session-tab-${firstSession.session.id}`));
  });
  expect(switchFromPlayers).toHaveLength(2);
  await expect(page.getByRole('heading', { name: 'First tap table', exact: true })).toBeVisible();
});

test('Undo notice clearance matches rendered 52 or 53 px height across phone viewports and stays steady at max scroll', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Undo geometry');
  const players = [];
  for (const name of ['Ann', 'Ben', 'Cal', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal']) players.push(await addPlayer(page, name));

  for (const [width, height, colorScheme] of [[393, 659, 'light'], [393, 852, 'dark'], [320, 568, 'light']] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() => window.scrollTo(0, 0));
    await money(page, players[players.length - 1]!.id, '25');
    await expect(page.getByTestId('saved-confirmation')).toBeVisible();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(200);
    const geometry = await page.evaluate(() => {
      const notice = document.querySelector('.notice')!;
      const bar = document.querySelector('.bottom-navigation')!;
      const workspace = document.querySelector('.workspace')!;
      const last = [...document.querySelectorAll('.player-card')].at(-1)!;
      const root = getComputedStyle(document.documentElement);
      const noticeRect = notice.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      const lastBoxes = [...last.querySelectorAll('.money-value, button')].map(el => el.getBoundingClientRect().bottom);
      return {
        noticeHeight: Number(noticeRect.height.toFixed(2)),
        noticeVar: Number.parseFloat(root.getPropertyValue('--notice-height')) || 0,
        barHeight: Number(barRect.height.toFixed(2)),
        dockGap: Number((barRect.top - noticeRect.bottom).toFixed(2)),
        scrollPad: Number.parseFloat(root.scrollPaddingBottom) || 0,
        workspacePad: Number.parseFloat(getComputedStyle(workspace).paddingBottom) || 0,
        lowestControl: Math.round(Math.max(...lastBoxes)),
        noticeTop: Math.round(noticeRect.top),
        scrollY: Math.round(window.scrollY),
      };
    });
    expect(geometry.noticeHeight, `${width}x${height} ${colorScheme}`).toBeGreaterThanOrEqual(51.5);
    expect(Math.abs(geometry.noticeHeight - geometry.noticeVar), `noticeVar vs height ${JSON.stringify(geometry)}`).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.dockGap)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.scrollPad - (geometry.barHeight + geometry.noticeVar + 12))).toBeLessThanOrEqual(1.5);
    expect(Math.abs(geometry.workspacePad - geometry.scrollPad)).toBeLessThanOrEqual(1.5);
    expect(geometry.lowestControl).toBeLessThanOrEqual(geometry.noticeTop + 1);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(geometry.scrollY);
  }
});
