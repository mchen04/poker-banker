import { randomUUID } from 'node:crypto';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { addPlayer, call, closeSession, createAccount, current, money, newContextLike, newSession, share, switchSession } from './helpers';
import { typeInput } from './input';

test('large Activity histories stay correctable, filtered and read only for viewers', async ({ page, browser, baseURL }) => {
  test.setTimeout(120000);
  await createAccount(page);
  let state = await newSession(page, 'Earlier Activity');
  const sessionId = state.session.id;
  const justin = await addPlayer(page, 'Justin');
  const morgan = await addPlayer(page, 'Morgan');
  for (let index = 0; index < 105; index++) {
    state = await call<SessionState>(page, `/sessions/${sessionId}/entries`, 'POST', {
      op_id: randomUUID(), player_id: justin.id, kind: 'buy_in', amount_minor: '100', paid_now: false, occurred_at: null, note: `Justin entry ${index + 1}`,
    });
  }
  const occurredAt = new Date(Date.now() - 60000);
  const hour = occurredAt.getUTCHours();
  const expectedTime = `${hour % 12 || 12}:${String(occurredAt.getUTCMinutes()).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
  state = await call<SessionState>(page, `/sessions/${sessionId}/entries`, 'POST', {
    op_id: randomUUID(), player_id: morgan.id, kind: 'buy_in', amount_minor: '200', paid_now: false, occurred_at: occurredAt.toISOString(), note: 'Morgan latest entry',
  });
  const timedEntry = state.entries.find(entry => entry.note === 'Morgan latest entry')!;
  const oldest = state.entries.find(entry => entry.note === 'Justin entry 1')!;
  const second = state.entries.find(entry => entry.note === 'Justin entry 2')!;
  await page.reload();
  const activity = page.locator('.session-board').getByTestId('activity');
  await expect(activity.getByRole('listitem')).toHaveCount(state.entries.length);
  await expect(activity).toContainText('Morgan latest entry');
  await expect(activity.getByTestId(`entry-${timedEntry.id}`).locator('small')).toHaveText(`${expectedTime} · Morgan latest entry`);
  await expect(activity.getByTestId(`entry-${oldest.id}`).locator('small')).toHaveText('Time unavailable · Justin entry 1');
  expect(await activity.getByRole('listitem').evaluateAll(rows => rows.map(row => row.getAttribute('data-testid')))).toEqual(state.entries.map(entry => `entry-${entry.id}`));
  await activity.getByTestId(`entry-${oldest.id}`).scrollIntoViewIfNeeded();
  await activity.getByTestId(`entry-${oldest.id}`).getByRole('button').click();
  await typeInput(page.getByLabel('Replacement amount', { exact: true }), '2');
  await page.getByRole('button', { name: 'Save correction', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(activity.getByTestId(`entry-${oldest.id}`)).toContainText('Voided');
  await expect(activity.getByTestId(`entry-${oldest.id}`).getByRole('button')).toHaveCount(0);
  state = await current(page);
  const replacement = state.entries.find(entry => entry.player_id === justin.id && entry.kind === 'buy_in' && entry.amount_minor === '200' && !entry.voids_entry_id)!;
  await expect(activity.getByTestId(`entry-${replacement.id}`)).toContainText('$2.00');

  await page.getByTestId(`player-${justin.id}`).click();
  const filtered = page.getByRole('dialog').getByTestId('activity');
  await expect(filtered.getByRole('listitem')).toHaveCount(state.entries.filter(entry => entry.player_id === justin.id).length);
  await expect(filtered).not.toContainText('Morgan');
  await expect(filtered.getByTestId(`entry-${oldest.id}`)).toContainText('Voided');
  await filtered.getByTestId(`entry-${second.id}`).scrollIntoViewIfNeeded();
  await filtered.getByTestId(`entry-${second.id}`).getByRole('button').click();
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(activity.getByTestId(`entry-${second.id}`)).toContainText('Deleted');
  await page.getByTestId(`player-${justin.id}`).click();
  state = await current(page);
  let shown = state.entries.filter(entry => entry.voids_entry_id !== second.id);
  await expect(filtered.getByRole('listitem')).toHaveCount(shown.filter(entry => entry.player_id === justin.id).length);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
  await newSession(page, 'Expansion reset');
  await switchSession(page, sessionId);
  await expect(activity.getByRole('listitem')).toHaveCount(shown.length);

  const link = await share(page);
  state = await current(page);
  shown = state.entries.filter(entry => entry.voids_entry_id !== second.id);
  const viewerContext = await newContextLike(page, browser, baseURL!);
  try {
    const viewer = await viewerContext.newPage();
    await viewer.goto(link);
    const viewerActivity = viewer.getByTestId('activity');
    await expect(viewerActivity.getByRole('listitem')).toHaveCount(shown.length);
    await expect(viewerActivity.getByTestId(`entry-${timedEntry.id}`).locator('small')).toHaveText(`${expectedTime} · Morgan latest entry`);
    await expect(viewerActivity.getByTestId(`entry-${oldest.id}`).locator('small')).toHaveText('Time unavailable · Justin entry 1');
    await expect(viewerActivity.getByRole('button', { name: /^Correct / })).toHaveCount(0);
    expect(await viewerActivity.getByRole('listitem').evaluateAll(rows => rows.map(row => row.getAttribute('data-testid')))).toEqual(shown.map(entry => `entry-${entry.id}`));
    await expect(viewerActivity.getByTestId(`entry-${oldest.id}`)).toContainText('Voided');
    await expect(viewerActivity.getByTestId(`entry-${second.id}`)).toContainText('Deleted');
    await expect(viewerActivity.getByRole('button')).toHaveCount(0);
  } finally { await viewerContext.close(); }
});

// Flattened Activity, PlayerSheet and CorrectionSheet checks:
// empty Activity never hides recovery, payment directions stay distinct and timed on correction,
// and player detail, edit summary, Undo, closed/viewer guards and narrow overflow stay intact.
test('empty Activity stays hidden so recovery stays clear, and latest Undo keeps the deleted row restorable', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Empty Activity recovery');
  const maya = await addPlayer(page, 'Maya');
  const leo = await addPlayer(page, 'Leo');

  await expect(page.locator('.session-board').getByTestId('activity')).toHaveCount(0);
  await page.getByTestId(`player-${maya.id}`).click();
  await expect(page.getByRole('dialog').getByTestId('activity')).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove from game', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(page.getByTestId('removed-players')).toContainText('Removed (1)');
  await expect(page.locator('.session-board').getByTestId('activity')).toHaveCount(0);
  await page.getByTestId('removed-players').getByText('Removed (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Restore Maya', exact: true }).click();
  await expect(page.getByTestId('removed-players')).toHaveCount(0);

  await page.context().setOffline(true);
  await page.getByTestId(`buy-in-${leo.id}`).click();
  await typeInput(page.getByTestId('money-amount'), '50');
  await page.getByTestId('money-submit').click();
  await expect(page.getByLabel('Unsent entries', { exact: true })).toBeVisible();
  await expect(page.locator('.session-board').getByTestId('activity')).toHaveCount(0);
  await page.context().setOffline(false);

  const activity = page.locator('.session-board').getByTestId('activity');
  await expect(activity).toBeVisible();
  await expect(activity.getByTestId('activity-order')).toHaveText('Newest recorded first');

  await money(page, maya.id, '40', { paid: false });
  const beforeUndo = await current(page);
  const mayaBuy = beforeUndo.entries.find(entry => entry.player_id === maya.id && entry.kind === 'buy_in')!;
  await page.getByTestId('saved-confirmation').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByTestId('saved-confirmation')).toHaveCount(0);
  await expect(activity.getByTestId(`entry-${mayaBuy.id}`)).toContainText('Deleted · Restore');
  await activity.getByTestId(`entry-${mayaBuy.id}`).getByRole('button').click();
  await expect(page.getByRole('dialog', { name: 'Deleted entry', exact: true })).toContainText('Buy-in · Maya');
  await page.getByRole('button', { name: 'Restore entry', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const afterRestore = await current(page);
  expect(afterRestore.players.find(player => player.id === maya.id)?.bought_in_minor).toBe('4000');
});

test('flattened Activity and PlayerSheet keep payment directions, preserved timing, keyboard edit clearance, closed/viewer limits and narrow fit', async ({ page, browser, baseURL }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await createAccount(page);
  await newSession(page, 'Directions and detail');
  const maya = await addPlayer(page, 'Maya');
  const theo = await addPlayer(page, 'Theo');

  await money(page, maya.id, '100', { method: 'venmo' });
  await money(page, maya.id, '140', { kind: 'Cash out', paid: true, method: 'cash' });
  let state = await current(page);
  const payIn = state.entries.find(entry => entry.player_id === maya.id && entry.kind === 'payment_in')!;
  const payOut = state.entries.find(entry => entry.player_id === maya.id && entry.kind === 'payment_out')!;
  const activity = page.locator('.session-board').getByTestId('activity');

  await expect(activity.getByTestId('activity-order')).toHaveText('Newest recorded first');
  const palette = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement);
    const probe = (token: string) => {
      const el = document.createElement('span');
      el.style.color = styles.getPropertyValue(token).trim();
      document.body.append(el);
      const rgb = getComputedStyle(el).color;
      el.remove();
      return rgb;
    };
    return { positive: probe('--positive'), pay: probe('--pay'), muted: probe('--muted') };
  });
  await expect(activity.getByTestId(`entry-${payIn.id}`).locator('.entry-amount')).toHaveText('+$100.00');
  await expect(activity.getByTestId(`entry-${payIn.id}`).locator('.entry-amount')).toHaveCSS('color', palette.positive);
  await expect(activity.getByTestId(`entry-${payOut.id}`).locator('.entry-amount')).toHaveText('−$140.00');
  await expect(activity.getByTestId(`entry-${payOut.id}`).locator('.entry-amount')).toHaveCSS('color', palette.pay);
  await expect(activity.locator('.entry-list')).toHaveCSS('border-top-width', '0px');

  await activity.getByTestId(`entry-${payOut.id}`).getByRole('button').click();
  const editDialog = page.getByRole('dialog', { name: 'Edit entry', exact: true });
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value: 380 });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect(page.locator('.sheet-backdrop')).toHaveCSS('height', '380px');
  await expect(editDialog.locator('.correction-summary')).toContainText('Bank paid player · Maya');
  await expect(editDialog.locator('.form-body').getByRole('button', { name: 'Delete entry', exact: true })).toBeVisible();
  await expect(editDialog.locator('.form-actions').getByRole('button', { name: 'Delete entry', exact: true })).toHaveCount(0);
  const saveBox = await editDialog.getByRole('button', { name: 'Save correction', exact: true }).boundingBox();
  expect(saveBox && saveBox.y + saveBox.height <= 380).toBe(true);
  await editDialog.getByRole('group', { name: 'Replacement method', exact: true }).getByRole('button', { name: 'Venmo', exact: true }).click();
  await editDialog.getByRole('button', { name: 'Save correction', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    delete (viewport as { height?: number }).height;
    viewport.dispatchEvent(new Event('resize'));
  });

  state = await current(page);
  const voidAudit = state.entries.find(entry => entry.voids_entry_id === payOut.id)!;
  const replacedOut = state.entries.find(entry => entry.player_id === maya.id && entry.kind === 'payment_out' && entry.method === 'venmo' && !entry.voids_entry_id)!;
  expect(replacedOut.occurred_at).toBe(payOut.occurred_at);
  await expect(activity.getByTestId(`entry-${payOut.id}`)).toContainText('Voided');
  await expect(activity.getByTestId(`entry-${voidAudit.id}`)).toContainText('Void · Bank paid player');
  await expect(activity.getByTestId(`entry-${voidAudit.id}`).locator('.entry-amount')).toHaveCSS('color', palette.muted);
  await expect(activity.getByTestId(`entry-${replacedOut.id}`).locator('.entry-amount')).toHaveCSS('color', palette.pay);

  await page.getByTestId(`player-${maya.id}`).click();
  const sheet = page.getByRole('dialog', { name: 'Maya', exact: true });
  await expect(sheet).toContainText('Paid up');
  await expect(sheet).toContainText('Bought in');
  await expect(sheet).toContainText('Cashed out');
  await expect(sheet).toContainText('+$40.00');
  await expect(sheet).toContainText('Time played');
  await expect(sheet.getByRole('button', { name: 'Cash out', exact: true })).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'Re-enter', exact: true })).toBeVisible();
  await expect(sheet.getByTestId('activity').getByRole('heading', { name: 'Timeline', exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Re-enter', exact: true }).click();
  await typeInput(page.getByTestId('money-amount'), '50');
  await page.getByTestId('money-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByTestId(`player-${maya.id}`).click();
  await expect(sheet).toContainText('$140.00');
  await expect(sheet).toContainText('Not final');
  await expect(sheet.locator('.sticky-action').getByRole('button', { name: 'Cash out', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  await money(page, maya.id, '10', { kind: 'Cash out' });
  await page.getByTestId(`player-${maya.id}`).click();
  await expect(sheet).toContainText('Bank owes');
  await expect(sheet.locator('.sticky-action').getByTestId('player-payment-action')).toHaveText('Pay $10.00');
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
  await money(page, theo.id, '123456789.99', { paid: false });
  state = await current(page);
  const theoBuy = state.entries.find(entry => entry.player_id === theo.id && entry.kind === 'buy_in')!;

  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByTestId(`player-${theo.id}`).click();
  const theoSheet = page.getByRole('dialog', { name: 'Theo', exact: true });
  await expect(theoSheet).toContainText('Owes bank');
  await expect(theoSheet).toContainText('$123,456,789.99');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.setViewportSize({ width: 393, height: 852 });

  await activity.getByTestId(`entry-${theoBuy.id}`).getByRole('button').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(activity.getByTestId(`entry-${theoBuy.id}`).getByRole('button')).toBeFocused();
  await expect(activity.getByTestId(`entry-${theoBuy.id}`)).toContainText('Deleted · Restore');

  const link = await share(page);
  await closeSession(page, false);
  await expect(activity.getByTestId(`entry-${theoBuy.id}`)).not.toContainText('Restore');
  await expect(activity.getByRole('button')).toHaveCount(0);
  await page.getByTestId(`player-${maya.id}`).click();
  await expect(sheet.getByRole('button', { name: 'Remove from game', exact: true })).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'Re-enter', exact: true })).toHaveCount(0);
  await expect(sheet.getByTestId('activity').getByRole('button')).toHaveCount(0);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  const viewerContext = await newContextLike(page, browser, baseURL!);
  try {
    const viewer = await viewerContext.newPage();
    await viewer.goto(link);
    const viewerActivity = viewer.getByTestId('activity');
    await expect(viewerActivity.getByTestId('activity-order')).toHaveText('Newest recorded first');
    await expect(viewerActivity.getByTestId(`entry-${theoBuy.id}`)).toContainText('Deleted');
    await expect(viewerActivity.getByTestId(`entry-${theoBuy.id}`)).not.toContainText('Restore');
    await expect(viewerActivity.getByRole('button')).toHaveCount(0);
  } finally { await viewerContext.close(); }
});
