import { expect, test } from './fixtures';
import { addPlayer, closeSession, createAccount, current, menu, money, newContextLike, newSession, switchSession } from './helpers';
import { typeInput } from './input';

test.describe('Flattened Share sheet and isolated read-only viewer', () => {
  test('header Share review, explicit enable with denied clipboard fallback, confirm rotate/disable and closed restrictions', async ({ page }) => {
    await page.addInitScript(() => {
      const denyAfterBlob = async (items: { getType(type: string): Promise<Blob> }[]) => {
        for (const item of items) await item.getType('text/plain');
        throw new DOMException('Clipboard permission denied', 'NotAllowedError');
      };
      const denyText = () => Promise.reject(new DOMException('Clipboard permission denied', 'NotAllowedError'));
      try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: denyAfterBlob, writeText: denyText } }); }
      catch { (navigator as unknown as { clipboard: unknown }).clipboard = { write: denyAfterBlob, writeText: denyText }; }
    });

    await createAccount(page);
    const shared = await newSession(page, 'Friday night');
    const maya = await addPlayer(page, 'Maya');
    await money(page, maya.id, '40', { method: 'venmo' });

    await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share session', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Enable sharing', exact: true })).toBeVisible();
    expect((await current(page, shared.session.id)).session.share_token).toBeNull();

    await dialog.getByRole('button', { name: 'Enable sharing', exact: true }).click();
    const linkInput = dialog.getByLabel('Viewer link', { exact: true });
    await expect(linkInput).toBeVisible();
    const link = await linkInput.inputValue();
    expect(link).toContain('/v/');
    await expect(dialog.getByRole('status')).toHaveText('Select the viewer link and copy it.');
    expect(link.endsWith(`/v/${(await current(page, shared.session.id)).session.share_token}`)).toBe(true);

    await dialog.getByRole('button', { name: 'Copy link', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText('Select the viewer link and copy it.');

    await dialog.getByRole('button', { name: 'Rotate link', exact: true }).click();
    await expect(linkInput).toHaveValue(link);
    await expect(dialog.getByRole('alertdialog', { name: 'Rotate viewer link', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy link', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Keep link', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Copy link', exact: true })).toBeVisible();
    expect(link.endsWith(`/v/${(await current(page, shared.session.id)).session.share_token}`)).toBe(true);

    await dialog.getByRole('button', { name: 'Disable sharing', exact: true }).click();
    await expect(linkInput).toHaveValue(link);
    await expect(dialog.getByRole('alertdialog', { name: 'Disable viewer link', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep sharing', exact: true }).click();
    expect(link.endsWith(`/v/${(await current(page, shared.session.id)).session.share_token}`)).toBe(true);

    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.setViewportSize({ width: 393, height: 852 });

    await dialog.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await money(page, maya.id, '40', { kind: 'Cash out', paid: true, method: 'venmo' });
    await closeSession(page, false);

    await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
    await expect(dialog.getByText('Reopen the session to change sharing.', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy link', exact: true })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: 'Rotate link', exact: true })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Disable sharing', exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Close sheet', exact: true }).click();

    await menu(page, 'Reopen session');
    await typeInput(page.getByLabel('Reason', { exact: true }), 'Allow sharing change');
    await page.getByRole('dialog').getByRole('button', { name: 'Reopen session', exact: true }).click();
    await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Rotate link', exact: true })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: 'Disable sharing', exact: true })).toBeEnabled();
  });

  test('fresh login-free viewer shows quiet status, shared table, live updates, offline, error retry and revoked links without banker controls or private access', async ({ page, browser, baseURL }) => {
    await createAccount(page);
    const shared = await newSession(page, 'Shared table');
    const maya = await addPlayer(page, 'Maya');
    const theo = await addPlayer(page, 'Theo');
    await money(page, maya.id, '50', { method: 'venmo' });
    await money(page, theo.id, '100', { paid: false });
    const privateOther = await newSession(page, 'Private other game');
    await switchSession(page, shared.session.id);

    await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
    await page.getByRole('button', { name: 'Enable sharing', exact: true }).click();
    const link = await page.getByLabel('Viewer link', { exact: true }).inputValue();
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

    const viewerContext = await newContextLike(page, browser, baseURL!);
    try {
      const viewer = await viewerContext.newPage();
      await viewer.goto(link);
      const label = viewer.getByTestId('viewer-label');
      await expect(label).toHaveText(/^View only · /);
      const labelBg = await label.evaluate(element => getComputedStyle(element).backgroundColor);
      expect(labelBg).toBe('rgba(0, 0, 0, 0)');

      await expect(viewer.getByTestId('totals')).toContainText(/To collect.*\$100\.00.*To pay.*\$0\.00.*Chips in play.*\$150\.00/s);
      await expect(viewer.getByTestId(`player-${maya.id}`)).toContainText('Maya');
      await expect(viewer.getByTestId(`player-${theo.id}`)).toContainText('Owes bank $100.00');
      await expect(viewer.getByTestId('activity')).toContainText('Newest recorded first');
      await expect(viewer.getByTestId('activity')).toContainText('Venmo');

      await expect(viewer.locator('.app-bar')).toHaveCount(0);
      await expect(viewer.getByRole('navigation')).toHaveCount(0);
      await expect(viewer.locator('.session-heading button')).toHaveCount(0);
      await expect(viewer.locator('.players button')).toHaveCount(0);
      await expect(viewer.getByTestId('activity').getByRole('button')).toHaveCount(0);
      for (const name of ['Add player', 'Buy-in', 'Session menu', 'Share session', 'New session', 'Switch session', 'Sessions', 'Players', 'Ask']) {
        await expect(viewer.getByRole('button', { name, exact: true })).toHaveCount(0);
      }
      await expect(viewer.getByText('Private other game', { exact: false })).toHaveCount(0);

      for (const path of ['/api/sessions', '/api/players', `/api/players/${maya.id}/report`, `/api/sessions/${privateOther.session.id}`]) {
        expect((await viewer.request.get(`${baseURL}${path}`)).status(), path).toBe(401);
      }
      expect((await viewer.request.post(`${baseURL}/api/sessions/${shared.session.id}/entries`, { headers: { origin: baseURL! }, data: {} })).status()).toBe(401);
      expect((await viewer.request.post(`${baseURL}/api/sessions/${shared.session.id}/share`, { headers: { origin: baseURL! }, data: { op_id: crypto.randomUUID(), action: 'disable' } })).status()).toBe(401);

      await money(page, maya.id, '80', { kind: 'Cash out', paid: true, method: 'cash' });
      const confirmedAt = Date.now();
      await expect(viewer.getByTestId(`player-${maya.id}`)).toContainText('+$30.00', { timeout: 3000 });
      expect(Date.now() - confirmedAt).toBeLessThan(3000);
      await viewer.getByRole('button', { name: 'BB', exact: true }).click();
      await expect(viewer.getByTestId(`result-${maya.id}`)).toContainText('No big blind set');
      await viewer.getByRole('button', { name: 'Total', exact: true }).click();
      await expect(viewer.getByTestId(`result-${maya.id}`)).toContainText('+$30.00');

      await viewerContext.setOffline(true);
      await expect(viewer.locator('.offline-banner')).toHaveText('Offline. Showing the last saved update.');
      await expect(viewer.getByTestId('viewer-label')).toHaveText(/^View only · /);
      await expect(viewer.getByTestId(`player-${theo.id}`)).toContainText('$100.00');
      await viewerContext.setOffline(false);
      await expect(viewer.locator('.offline-banner')).toHaveCount(0);

      await money(page, theo.id, '25', { method: 'cash' });
      await expect(viewer.getByTestId(`player-${theo.id}`)).toContainText('$125.00', { timeout: 3000 });

      // Fault-injection checks use a fresh login-free context with workers blocked so WebKit routes intercept /api/view/.
      const faultContext = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true, viewport: page.viewportSize() ?? undefined, serviceWorkers: 'block', locale: 'en-US', timezoneId: 'UTC' });
      try {
        const abortView = (route: { abort: () => Promise<void> }) => route.abort();
        const synced = await faultContext.newPage();
        await synced.goto(link);
        await expect(synced.getByTestId(`player-${theo.id}`)).toContainText('$125.00');
        await synced.route(/\/api\/view\//, abortView);
        await expect(synced.locator('.viewer-sync-error')).toHaveText('Could not check for updates. Showing the last saved update.', { timeout: 5000 });
        await expect(synced.getByTestId(`player-${theo.id}`)).toContainText('$125.00');
        await synced.unroute(/\/api\/view\//, abortView);
        await expect(synced.locator('.viewer-sync-error')).toHaveCount(0, { timeout: 5000 });
        await synced.close();

        // First-visit load failure uses a separate context because `synced` saved a viewer snapshot in `faultContext`.
        const uncachedFaultContext = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true, viewport: page.viewportSize() ?? undefined, serviceWorkers: 'block', locale: 'en-US', timezoneId: 'UTC' });
        try {
          const failed = await uncachedFaultContext.newPage();
          await failed.route(/\/api\/view\//, abortView);
          await failed.goto(link);
          await expect(failed.getByRole('heading', { name: 'Unable to load this session', exact: true })).toBeVisible();
          await expect(failed.getByText('Reconnect to try again.', { exact: true })).toBeVisible();
          await expect(failed.getByRole('heading', { name: 'This viewer link isn’t available' })).toHaveCount(0);
          await failed.unroute(/\/api\/view\//, abortView);
          await failed.getByRole('button', { name: 'Retry', exact: true }).click();
          await expect(failed.getByTestId(`player-${theo.id}`)).toContainText('$125.00');
          await failed.close();
        } finally {
          await uncachedFaultContext.close();
        }
      } finally {
        await faultContext.close();
      }

      await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
      await page.getByRole('button', { name: 'Rotate link', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm rotate', exact: true }).click();
      await expect(page.getByLabel('Viewer link', { exact: true })).not.toHaveValue(link);
      const rotated = await page.getByLabel('Viewer link', { exact: true }).inputValue();

      await expect(viewer.getByRole('heading', { name: 'This viewer link isn’t available', exact: true })).toBeVisible({ timeout: 5000 });
      await expect(viewer.getByText('Ask the banker for a current link.', { exact: true })).toBeVisible();
      await expect(viewer.getByTestId('viewer-label')).toHaveCount(0);
      await expect(viewer.locator('.welcome')).toHaveCount(0);
      await expect(viewer.getByRole('navigation')).toHaveCount(0);

      await viewer.setViewportSize({ width: 320, height: 568 });
      await viewer.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await expect.poll(() => viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await viewer.evaluate(() => { document.documentElement.style.fontSize = ''; });

      await viewer.goto(rotated);
      await expect(viewer.getByTestId(`player-${theo.id}`)).toContainText('$125.00');
      await viewer.setViewportSize({ width: 1440, height: 1000 });
      await expect.poll(() => viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await expect(viewer.locator('.app-bar')).toHaveCount(0);

      await page.getByRole('button', { name: 'Disable sharing', exact: true }).click();
      await page.getByRole('button', { name: 'Confirm disable', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Enable sharing', exact: true })).toBeVisible();

      await expect(viewer.getByRole('heading', { name: 'This viewer link isn’t available', exact: true })).toBeVisible({ timeout: 5000 });
      await expect(viewer.getByText('Ask the banker for a current link.', { exact: true })).toBeVisible();
    } finally {
      await viewerContext.close();
    }
  });
});
