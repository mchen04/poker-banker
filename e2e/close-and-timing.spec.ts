import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { addPlayer, call, createAccount, current, menu, money, newSession, openMoney, workerReady } from './helpers';
import { typeInput } from './input';

type PlayerHistory = {
  cumulative: { currency: string; result_minor: string }[];
  outstanding: { currency: string; owed_to_banker_minor: string; owed_by_banker_minor: string }[];
  sessions: { session: { id: string; status: string } }[];
};

async function keyboardHeight(page: Page, height: number) {
  await page.evaluate(value => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value });
    viewport.dispatchEvent(new Event('resize'));
  }, height);
  await expect(page.locator('.sheet-backdrop')).toHaveCSS('height', `${height}px`);
}

async function visibleAboveFooter(control: Locator, viewportHeight: number) {
  return control.evaluate((element, limit) => {
    const sheet = element.closest('[role="dialog"]')!;
    const box = element.getBoundingClientRect();
    const header = sheet.querySelector('header')!.getBoundingClientRect();
    const footer = sheet.querySelector('footer')!.getBoundingClientRect();
    return box.top >= header.bottom && box.bottom <= footer.top && footer.bottom <= limit;
  }, viewportHeight);
}

test.describe('Menu, timing, ready row, close and reopen surfaces', () => {
  // UX spec (close-reopen-and-cumulative): ready-row close stays two actions and keeps open payments separate from closing.
  test('two-action ready close handles both open debt and paid-up games without losing open balances', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Balanced with debt');
    const maya = await addPlayer(page, 'Maya');
    const leo = await addPlayer(page, 'Leo');
    await money(page, maya.id, '100', { paid: false });
    await money(page, maya.id, '40', { kind: 'Record payment', method: 'venmo' });
    await money(page, leo.id, '100', { paid: true, method: 'cash' });
    await money(page, maya.id, '80', { kind: 'Cash out', paid: true, method: 'venmo' });
    await money(page, leo.id, '120', { kind: 'Cash out', paid: false });

    const ready = page.getByTestId('ready-to-close');
    await expect(ready).toHaveText('Everyone has cashed out · Close session · 2 unsettled');
    await ready.click();
    const dialog = page.getByRole('dialog', { name: 'Close session', exact: true });
    await expect(dialog.getByText('Bought in', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Cashed out', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'All chips accounted for', exact: true })).toBeVisible();
    const openPayments = dialog.getByRole('region', { name: 'Payments still open', exact: true });
    await expect(openPayments.getByRole('button', { name: 'Settle Maya, Owes bank $60.00', exact: true })).toBeVisible();
    await expect(openPayments.getByRole('button', { name: 'Settle Leo, Bank owes $120.00', exact: true })).toBeVisible();
    await expect(openPayments).toContainText('Closing does not settle these payments.');
    await dialog.getByRole('button', { name: 'Close session', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Closed · chips balanced', { exact: true })).toBeVisible();
    await expect(page.getByTestId('session-timer')).toContainText('Finished');
    const withDebt = await current(page);
    expect(withDebt.session.status).toBe('closed');
    expect(withDebt.session.closed_balanced).toBe(true);
    expect(withDebt.session.ended_at).not.toBeNull();
    expect(withDebt.totals).toMatchObject({ owed_to_banker_minor: '6000', owed_by_banker_minor: '12000', discrepancy_minor: '0' });

    await newSession(page, 'Balanced paid up');
    await page.getByRole('button', { name: 'Add player', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Maya', exact: true }).click();
    await money(page, maya.id, '50', { paid: true, method: 'cash' });
    await money(page, maya.id, '50', { kind: 'Cash out', paid: true, method: 'cash' });
    await expect(ready).toHaveText('Everyone has cashed out · Close session');
    await ready.click();
    await expect(dialog.getByRole('heading', { name: 'All chips accounted for', exact: true })).toBeVisible();
    await expect(dialog.getByRole('region', { name: 'Payments still open', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close session', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const paidUp = await current(page);
    expect(paidUp.session.status).toBe('closed');
    expect(paidUp.session.closed_balanced).toBe(true);
    expect(paidUp.totals).toMatchObject({ owed_to_banker_minor: '0', owed_by_banker_minor: '0', discrepancy_minor: '0' });
  });

  // UX spec (close-reopen-and-cumulative): chip shortfall and surplus each require revision-bound acceptance that resets on revision change.
  test('short and over mismatches require exact acceptance and revoke it when the session revision changes', async ({ page }) => {
    await createAccount(page);
    const shortGame = await newSession(page, 'Shortfall check');
    const maya = await addPlayer(page, 'Maya');
    await money(page, maya.id, '100', { paid: false });
    await money(page, maya.id, '90', { kind: 'Cash out', paid: true, method: 'cash' });

    await page.getByTestId('ready-to-close').click();
    const dialog = page.getByRole('dialog', { name: 'Close session', exact: true });
    const closeButton = dialog.getByRole('button', { name: 'Close session', exact: true });
    const acceptShort = dialog.getByLabel('Accept $10.00 short', { exact: true });
    await expect(dialog.getByText('$10.00 short', { exact: true })).toBeVisible();
    await expect(closeButton).toBeDisabled();
    await expect(closeButton).toHaveAccessibleDescription('Accept the discrepancy first');
    await acceptShort.check();
    await expect(acceptShort).toBeChecked();
    await expect(closeButton).toBeEnabled();

    await call(page, `/sessions/${shortGame.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: maya.id, kind: 'payment_in', amount_minor: '2500', method: 'venmo',
    });
    await expect(dialog.getByRole('button', { name: 'Settle Maya, Owes bank $75.00', exact: true })).toBeVisible({ timeout: 5000 });
    await expect(acceptShort).not.toBeChecked();
    await expect(closeButton).toBeDisabled();

    await acceptShort.check();
    await expect(closeButton).toBeEnabled();
    await closeButton.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Closed · chip discrepancy', { exact: true })).toBeVisible();
    const closedShort = await current(page);
    expect(closedShort.session.closed_balanced).toBe(false);
    expect(closedShort.totals.discrepancy_minor).toBe('-1000');

    await newSession(page, 'Surplus check');
    await page.getByRole('button', { name: 'Add player', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Maya', exact: true }).click();
    await money(page, maya.id, '100', { paid: true, method: 'cash' });
    await money(page, maya.id, '115', { kind: 'Cash out', paid: true, method: 'cash' });
    await page.getByTestId('ready-to-close').click();
    const acceptOver = dialog.getByLabel('Accept $15.00 over', { exact: true });
    await expect(dialog.getByText('$15.00 over', { exact: true })).toBeVisible();
    await expect(closeButton).toBeDisabled();
    await acceptOver.check();
    await closeButton.click();
    await expect(dialog).toHaveCount(0);
    const closedOver = await current(page);
    expect(closedOver.session.closed_balanced).toBe(false);
    expect(closedOver.totals.discrepancy_minor).toBe('1500');
  });

  // UX spec (close-reopen-and-cumulative): menu hint, named blockers, partial payments and unsaved outbox entries guard closing.
  test('menu, playing and seated-entry blockers, partial payments and pending entries guard closing', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Blockers and partial debt');
    const maya = await addPlayer(page, 'Maya');
    const june = await addPlayer(page, 'June');
    const leo = await addPlayer(page, 'Leo');
    await money(page, maya.id, '100', { paid: false });
    await money(page, maya.id, '40', { kind: 'Record payment', method: 'venmo' });
    await money(page, june.id, '15', { kind: 'Tips and meals' });

    await page.getByRole('button', { name: 'Session menu', exact: true }).click();
    const menuDialog = page.getByRole('dialog', { name: 'Session menu', exact: true });
    for (const item of ['Session settings', 'Correct times', 'Share session', 'Close session', 'Delete session']) {
      await expect(menuDialog.getByRole('button', { name: item, exact: true })).toBeVisible();
    }
    await expect(menuDialog).toContainText('Close is blocked: cash out 2 players first.');
    await menuDialog.getByRole('button', { name: 'Close session', exact: true }).click();

    const closeDialog = page.getByRole('dialog', { name: 'Close session', exact: true });
    const blockerList = closeDialog.getByTestId('close-blockers');
    await expect(blockerList.getByRole('button')).toHaveCount(2);
    await expect(blockerList.getByRole('button', { name: 'Cash out Maya', exact: true })).toBeVisible();
    await expect(blockerList.getByRole('button', { name: 'Cash out June', exact: true })).toBeVisible();
    await expect(blockerList.getByRole('button', { name: 'Cash out Leo', exact: true })).toHaveCount(0);
    await expect(closeDialog.getByRole('button', { name: 'Close session', exact: true })).toBeDisabled();
    await expect(closeDialog.getByRole('button', { name: 'Close session', exact: true })).toHaveAccessibleDescription('Cash out 2 players first');

    const settleMaya = closeDialog.getByRole('region', { name: 'Payments still open', exact: true }).getByRole('button', { name: 'Settle Maya, Owes bank $60.00', exact: true });
    await settleMaya.click();
    await expect(page.getByTestId('money-amount')).toHaveValue('60.00');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await menu(page, 'Close session');
    await closeDialog.getByRole('button', { name: 'Cash out June', exact: true }).click();
    await typeInput(page.getByTestId('money-amount'), '0');
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await money(page, maya.id, '100', { kind: 'Cash out', paid: true, method: 'cash' });

    await workerReady(page);
    await page.context().setOffline(true);
    try {
      await openMoney(page, leo.id, 'Buy-in');
      await typeInput(page.getByTestId('money-amount'), '20');
      await page.getByTestId('money-submit').click();
      await expect(page.getByText('Not saved yet', { exact: true }).first()).toBeVisible();

      await page.getByRole('button', { name: 'Session menu', exact: true }).click();
      await expect(menuDialog).toContainText('Close is blocked: save or discard unsaved entries first.');
      await menuDialog.getByRole('button', { name: 'Close session', exact: true }).click();
      await expect(closeDialog).toContainText('1 entry is not saved yet.');
      await expect(closeDialog.getByRole('button', { name: 'Close session', exact: true })).toBeDisabled();
      await expect(closeDialog.getByRole('button', { name: 'Close session', exact: true })).toHaveAccessibleDescription('Save or discard unsaved entries first');
      await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
    } finally {
      await page.context().setOffline(false);
    }
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    await money(page, leo.id, '20', { kind: 'Cash out', paid: true, method: 'cash' });
    await page.getByTestId('ready-to-close').click();
    await closeDialog.getByRole('button', { name: 'Close session', exact: true }).click();
    await expect(page.getByText('Closed · chips balanced', { exact: true })).toBeVisible();
  });

  // UX spec (timer, close-reopen-and-cumulative): invalid timing bounds reject cleanly, history stays visible and reopen recounts results once on reclose.
  test('timing rejects invalid bounds, keeps history, and reasoned reopen recounts finalized results once on reclose', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 659 });
    await createAccount(page);
    const created = await newSession(page, 'Timing and recount');
    const maya = await addPlayer(page, 'Maya');
    const leo = await addPlayer(page, 'Leo');
    await money(page, maya.id, '100', { paid: false });
    await money(page, leo.id, '100', { paid: true, method: 'cash' });
    const started = (await current(page)).session.started_at!;

    await menu(page, 'Correct times');
    const timingDialog = page.getByRole('dialog', { name: 'Correct times', exact: true });
    const startedInput = timingDialog.getByLabel('Started at', { exact: true });
    const endedInput = timingDialog.getByLabel('Ended at', { exact: true });
    const saveTiming = timingDialog.getByRole('button', { name: 'Save timing', exact: true });

    await keyboardHeight(page, 380);
    await typeInput(endedInput, new Date(Date.parse(started) - 3600000).toISOString().slice(0, 19));
    await saveTiming.click();
    await expect(endedInput).toHaveAttribute('aria-invalid', 'true');
    await expect(endedInput).toBeFocused();
    await expect(timingDialog.getByRole('alert')).toContainText('End must be at or after a valid start. Correct these times.');
    await expect.poll(() => visibleAboveFooter(timingDialog.getByRole('alert'), 380)).toBe(true);
    expect(await visibleAboveFooter(endedInput, 380)).toBe(true);
    expect((await current(page)).session.started_at).toBe(started);
    await page.evaluate(() => {
      delete (window.visualViewport as unknown as Record<string, unknown>).height;
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });

    await typeInput(endedInput, '');
    await typeInput(startedInput, new Date(Date.parse(started) + 3600000).toISOString().slice(0, 19));
    await saveTiming.click();
    await expect(timingDialog.getByRole('alert')).toContainText('Timing must include the effective entries');
    expect((await current(page)).session.started_at).toBe(started);

    const earlier = new Date(Date.parse(started) - 3600000).toISOString();
    await typeInput(startedInput, earlier.slice(0, 19));
    await saveTiming.click();
    await expect(timingDialog).toHaveCount(0);
    expect((await current(page)).session.started_at).toBe(earlier.slice(0, 19) + '.000Z');

    await menu(page, 'Correct times');
    await expect(timingDialog.getByText('Timing corrected', { exact: true })).toBeVisible();
    await expect(timingDialog.getByText('Timer started', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

    await money(page, maya.id, '140', { kind: 'Cash out', paid: true, method: 'cash' });
    await money(page, leo.id, '60', { kind: 'Cash out', paid: true, method: 'cash' });
    await page.getByTestId('ready-to-close').click();
    await page.getByRole('dialog', { name: 'Close session', exact: true }).getByRole('button', { name: 'Close session', exact: true }).click();
    await expect(page.getByText('Closed · chips balanced', { exact: true })).toBeVisible();
    const closedAt = (await current(page)).session.ended_at!;
    expect(closedAt).not.toBeNull();

    await menu(page, 'Correct times');
    await expect(timingDialog).toContainText('Reopen this session before correcting its timing.');
    await expect(timingDialog.getByText('Timer stopped at close', { exact: true })).toBeVisible();
    await expect(startedInput).toBeDisabled();
    await expect(endedInput).toBeDisabled();
    await expect(saveTiming).toBeDisabled();
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

    let history = await call<PlayerHistory>(page, `/players/${maya.id}`);
    expect(history.cumulative).toEqual([{ currency: 'USD', result_minor: '4000' }]);
    expect(history.outstanding).toEqual([{ currency: 'USD', owed_to_banker_minor: '10000', owed_by_banker_minor: '0' }]);

    await menu(page, 'Reopen session');
    const reopenDialog = page.getByRole('dialog', { name: 'Reopen session', exact: true });
    const reasonInput = reopenDialog.getByLabel('Reason', { exact: true });
    await typeInput(reasonInput, '   ');
    await reopenDialog.getByRole('button', { name: 'Reopen session', exact: true }).click();
    await expect(reasonInput).toHaveAttribute('aria-invalid', 'true');
    await expect(reasonInput).toBeFocused();
    await expect(reopenDialog.getByRole('alert')).toContainText('Enter a reason to reopen.');
    expect((await current(page)).session.status).toBe('closed');

    await typeInput(reasonInput, 'Verify recount after reopen');
    await reopenDialog.getByRole('button', { name: 'Reopen session', exact: true }).click();
    await expect(reopenDialog).toHaveCount(0);
    const reopened = await current(page);
    expect(reopened.session.status).toBe('open');
    expect(reopened.session.ended_at).toBe(closedAt);
    expect(reopened.events.find(event => event.kind === 'reopened')?.detail).toMatchObject({ reason: 'Verify recount after reopen' });

    history = await call<PlayerHistory>(page, `/players/${maya.id}`);
    expect(history.cumulative).toEqual([]);
    expect(history.outstanding).toEqual([{ currency: 'USD', owed_to_banker_minor: '10000', owed_by_banker_minor: '0' }]);

    await page.getByTestId('ready-to-close').click();
    await page.getByRole('dialog', { name: 'Close session', exact: true }).getByRole('button', { name: 'Close session', exact: true }).click();
    await expect(page.getByText('Closed · chips balanced', { exact: true })).toBeVisible();

    history = await call<PlayerHistory>(page, `/players/${maya.id}`);
    expect(history.cumulative).toEqual([{ currency: 'USD', result_minor: '4000' }]);
    expect(history.outstanding).toEqual([{ currency: 'USD', owed_to_banker_minor: '10000', owed_by_banker_minor: '0' }]);
    expect(history.sessions.filter(row => row.session.id === created.session.id)).toHaveLength(1);
  });
});
