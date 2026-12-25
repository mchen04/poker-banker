import { expect, test } from './fixtures';
import { addPlayer, closeSession, createAccount, current, money, newContextLike, newSession } from './helpers';
import { pressTab } from './input';

test.describe('Table design: confirmed balances first and banker-only shortcuts', () => {
  test('a partial payment and a re-entry keep chip movement separate from debt', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Friday night');
    const maya = await addPlayer(page, 'Maya');
    const totals = page.getByRole('region', { name: 'Session totals' });
    await expect(totals).toHaveCount(0);
    await money(page, maya.id, '100', { paid: false });
    await money(page, maya.id, '40', { kind: 'Record payment', method: 'venmo' });
    await expect(totals.locator('.money-value')).toHaveText(['$60.00', '$0.00', '$100.00', '$100.00', '$0.00']);
    await expect(totals).toContainText(/To collect.*To pay.*Chips in play.*Bought in.*Cashed out/s);

    await money(page, maya.id, '80', { kind: 'Cash out', paid: false });
    await expect(totals.locator('.money-value')).toHaveText(['$0.00', '$20.00', '−$20.00', '$100.00', '$80.00']);
    await expect(totals).toContainText('Chip difference');
    await expect(totals).toContainText('short');
    await expect(totals).toContainText('Payments are separate');
    await money(page, maya.id, '20', { kind: 'Record payment', method: 'cash' });
    await money(page, maya.id, '50', { method: 'cash' });
    await expect(totals.locator('.money-value')).toHaveText(['$0.00', '$0.00', '$70.00', '$150.00', '$80.00']);
    await expect(totals).not.toContainText('Chip difference');
    expect((await current(page)).totals).toMatchObject({ on_table_minor: '7000', owed_to_banker_minor: '0', owed_by_banker_minor: '0' });
  });

  test('enlarged tablet text leaves the title, keyboard shortcuts and balances separate', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 852 });
    await createAccount(page);
    await newSession(page, 'Saturday at the neighborhood card club');
    const player = await addPlayer(page, 'June');
    await money(page, player.id, '100', { paid: false });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const title = page.getByRole('button', { name: 'Switch session' });
    const totals = page.getByRole('region', { name: 'Session totals' });
    await expect(totals).toContainText('$100.00');
    // Saving can reveal the player between browser calls. Compare both boxes in one frame.
    const { heading, summary } = await page.locator('.session-overview').evaluate(view => {
      const { width, right, bottom } = view.querySelector('.session-title')!.getBoundingClientRect();
      const totals = view.querySelector('.totals')!.getBoundingClientRect();
      return { heading: { width, right, bottom }, summary: { left: totals.left, right: totals.right, top: totals.top } };
    });
    expect(heading.width).toBeGreaterThanOrEqual(44);
    expect(heading.bottom <= summary.top || heading.right <= summary.left).toBe(true);
    expect(summary.right).toBeLessThanOrEqual(768);
    await title.focus();
    await pressTab(page);
    await expect(page.locator('.session-heading').getByRole('button', { name: 'New session' })).toBeFocused();
    await pressTab(page);
    await expect(page.getByRole('button', { name: 'Share session' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Share session' })).toBeVisible();
  });

  test('elapsed time and Share open review directly, but the shared heading has no controls', async ({ page, browser, baseURL }) => {
    await createAccount(page);
    await newSession(page, 'Saturday tournament at the community center');
    const leo = await addPlayer(page, 'Leo');
    await page.getByRole('button', { name: 'Start timer' }).click();
    const timer = page.getByTestId('session-timer');
    await expect(timer).toContainText('Playing time');
    await timer.click();
    await expect(page.getByRole('dialog', { name: 'Correct times' })).toBeVisible();
    await expect(page.getByText('Timer started', { exact: true })).toBeVisible();
    const dismiss = page.getByRole('button', { name: 'Close sheet' });
    await dismiss.click();
    await money(page, leo.id, '25', { paid: true });
    const header = page.locator('.session-heading');
    await header.getByRole('button', { name: 'Share session' }).click();
    await expect(page.getByRole('dialog', { name: 'Share session' })).toBeVisible();
    expect((await current(page)).session.share_token).toBeNull();
    await page.getByRole('button', { name: 'Enable sharing' }).click();
    const link = await page.getByLabel('Viewer link').inputValue();
    await dismiss.click();
    await money(page, leo.id, '30', { kind: 'Cash out', paid: false });
    await closeSession(page, true);
    await timer.click();
    await expect(page.getByRole('button', { name: 'Save timing' })).toBeDisabled();
    await dismiss.click();
    const context = await newContextLike(page, browser, baseURL!);
    try {
      const viewer = await context.newPage();
      await viewer.goto(link);
      await expect(viewer.getByTestId('session-timer')).toContainText('Finished');
      await expect(viewer.locator('.session-heading button')).toHaveCount(0);
      const shared = viewer.getByRole('region', { name: 'Session totals' });
      await expect(shared.locator('.money-value')).toHaveText(['$0.00', '$30.00', '$5.00', '$25.00', '$30.00']);
      await expect(shared).toContainText('exceed');
    } finally { await context.close(); }
  });
});
