import { addPlayer, call, closeSession, createAccount, current, menu, newSession, openMoney, storedDraft, switchSession, keepMoneyDraft, money } from './helpers';
import { test, expect, screen } from './fixtures';
import { typeInput } from './input';
import { MAX_MINOR } from '../src/domain/money';
import type { SessionState } from '../src/domain/session';

test.describe("Money precision and reachable fields", () => {
  test('headline totals and player amounts show every digit and cent of the largest valid amount at phone width', async ({ page }, info) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    const session = await newSession(page, 'Complete large totals');
    const unpaid = await addPlayer(page, 'Unpaid stack');
    const cashingOut = await addPlayer(page, 'Unpaid cash-out');
    const path = `/sessions/${session.session.id}/entries`;
    const amount = String(MAX_MINOR);
    await call(page, path, 'POST', { op_id: crypto.randomUUID(), player_id: unpaid.id, kind: 'buy_in', amount_minor: amount, paid_now: false, occurred_at: null });
    await call(page, path, 'POST', { op_id: crypto.randomUUID(), player_id: cashingOut.id, kind: 'buy_in', amount_minor: amount, paid_now: true, method: 'cash', occurred_at: null });
    const saved = await call<SessionState>(page, path, 'POST', { op_id: crypto.randomUUID(), player_id: cashingOut.id, kind: 'cash_out', amount_minor: amount, paid_now: false, occurred_at: null });
    expect(saved.totals).toMatchObject({ on_table_minor: amount, owed_to_banker_minor: amount, owed_by_banker_minor: amount });
    await page.reload();
    const totals = page.getByTestId('totals');
    await expect(totals.locator('strong')).toHaveText(['$92,233,720,368,547,758.07', '$92,233,720,368,547,758.07', '$92,233,720,368,547,758.07']);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      const clipped = await page.locator('[data-testid="totals"] strong, .players .player-detail .money-value, .players .player-shortcuts .money-value').evaluateAll(elements => elements.flatMap(element => {
        const box = element.getBoundingClientRect();
        const card = element.closest('.totals,.player-card')!.getBoundingClientRect();
        const glyphs: DOMRect[] = [];
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode;
          for (let index = 0; index < text.textContent!.length; index++) {
            if (!text.textContent![index]!.trim()) continue;
            const range = document.createRange(); range.setStart(text, index); range.setEnd(text, index + 1);
            glyphs.push(range.getBoundingClientRect());
          }
        }
        const visible = glyphs.length > 0 && element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight && glyphs.every(glyph => glyph.width > 0 && glyph.height > 0 && glyph.left >= Math.max(box.left, card.left, 0) - 1 && glyph.right <= Math.min(box.right, card.right, innerWidth) + 1 && glyph.top >= box.top - 1 && glyph.bottom <= box.bottom + 1);
        return visible ? [] : [{ amount: element.textContent, available: box.width, rendered: element.scrollWidth }];
      }));
      expect(clipped, `All headline and player money glyphs are rendered without clipping in ${colorScheme}`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await totals.screenshot({ path: info.outputPath(`largest-headline-${colorScheme}.png`) });
      await page.locator('.players').screenshot({ path: info.outputPath(`largest-player-amounts-${colorScheme}.png`) });
    }
  });

  test('cents, invalid precision and zero cash-out agree across saved entries, totals and reports', async ({ page }, info) => {
    const account = await createAccount(page);
    const session = await newSession(page, 'Cents at the kitchen table');
    const player = await addPlayer(page, 'Alexandra with a long player name');
    await page.getByTestId(`buy-in-${player.id}`).click();
    const amount = page.getByTestId('money-amount');
    await typeInput(amount, '12.005');
    await page.getByTestId('money-submit').click();
    await expect(page.getByText('Enter no more than 2 decimal places for USD.', { exact: true })).toBeVisible();
    await expect(amount).toBeFocused();
    await expect(amount).toHaveValue('12.005');
    const key = `${account.banker.id}/${session.session.id}/buy_in/${player.id}`;
    await expect.poll(async () => (await storedDraft<{ amount: string }>(page, key))?.amount).toBe('12.005');
    await typeInput(amount, '$12.50');
    await page.getByRole('group', { name: 'Payment method', exact: true }).getByRole('button', { name: 'Cash', exact: true }).click();
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$12.50');
    let state = await current(page);
    expect(state.totals.total_in_minor).toBe('1250');
    expect(state.players[0]!.payment_in_minor).toBe('1250');
    await openMoney(page, player.id, 'Tips and meals');
    await typeInput(amount, '.75');
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$0.75');
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    await openMoney(page, player.id, 'Cash out');
    await expect(amount).toHaveValue('');
    await page.getByRole('button', { name: 'No chips left · $0.00', exact: true }).click();
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$0.00');
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    state = await current(page);
    expect(state.players[0]).toMatchObject({ state: 'cashed_out', result_minor: '-1250' });
    expect(state.players[0]!.expense_minor).toBe('75');
    expect(state.players[0]!.balance_minor).toBe('0');
    expect(state.entries.filter(entry => entry.kind === 'payment_out')).toHaveLength(0);
    await expect(page.getByTestId(`result-${player.id}`)).toContainText('−$12.50');
    await closeSession(page, true);
    await page.getByRole('button', { name: 'Players', exact: true }).click();
    await page.getByTestId(`roster-player-${player.id}`).click();
    await expect(page.getByTestId('report-profit_loss_minor')).toContainText('−$12.50');
    await expect(page.getByTestId('report-net_after_expenses_minor')).toContainText('−$13.25');
    await expect(page.getByTestId('report-duration_ms')).toContainText('Under one minute; hourly rates need at least 1 min played.');
    await expect(page.getByTestId('report-duration_ms').locator('dd')).toHaveText('< 1 min');
    await expect(page.getByTestId('report-per_hour_minor').locator('dd')).toHaveText('Not enough time');
    for (const label of ['Overall', 'Location', 'Game', 'Weekday', 'Month']) {
      const button = page.getByRole('button', { name: label, exact: true });
      expect(await button.evaluate(button => { const range = document.createRange(); range.selectNodeContents(button); return range.getClientRects().length === 1 && button.scrollWidth <= button.clientWidth; })).toBe(true);
    }
    await screen(page, info, 'ux-cents-report');
  });

  test('mobile chrome clears the last row and keyboard sheets keep their actions visible', async ({ page }, info) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await createAccount(page);
    await newSession(page, 'A long friendly Friday game name that wraps without pushing the menu off screen');
    const player = await addPlayer(page, 'Alexandra Montgomery with a very long name');
    const nav = page.getByRole('navigation', { name: 'Table navigation' });
    await expect(nav.getByRole('button', { name: 'Table', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const geometry = await page.evaluate(() => {
      const nav = document.querySelector('.bottom-navigation')!.getBoundingClientRect();
      const action = document.querySelector('[data-testid="session-bottom-bar"]')!.getBoundingClientRect();
      return { navBottom: nav.bottom, navTop: nav.top, actionTop: action.top, actionBottom: action.bottom, height: innerHeight, extraBar: !!document.querySelector('.bottom-bar') };
    });
    expect(geometry.navBottom).toBe(geometry.height);
    expect(geometry.actionTop).toBeGreaterThanOrEqual(geometry.navTop);
    expect(geometry.actionBottom).toBeLessThanOrEqual(geometry.navBottom);
    expect(geometry.extraBar).toBe(false);
    await page.getByTestId(`repeat-buy-in-${player.id}`).count().then(count => expect(count).toBe(0));
    await page.getByTestId(`buy-in-${player.id}`).click();
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: viewport.width, height: 430 });
    await typeInput(page.getByTestId('money-amount'), '12.50');
    await page.getByText('Record an earlier time or note', { exact: true }).click();
    await typeInput(page.getByLabel('Note', { exact: true }), 'Keyboard keeps this amount visible');
    await expect(page.getByTestId('money-submit')).toBeInViewport({ ratio: 1 });
    await expect(page.getByLabel('Note', { exact: true })).toBeInViewport({ ratio: 1 });
    await screen(page, info, 'ux-keyboard-sheet');
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$12.50');
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    await page.setViewportSize(viewport);
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    const last = await page.getByTestId('activity').locator('li').last().boundingBox();
    const bar = await page.getByRole('navigation', { name: 'Table navigation', exact: true }).boundingBox();
    expect(last && bar && last.y + last.height <= bar.y).toBe(true);
    const tooSmall = await nav.getByRole('button').evaluateAll(buttons => buttons.filter(button => button.getBoundingClientRect().height < 44).length);
    expect(tooSmall).toBe(0);
    await screen(page, info, 'ux-mobile-workspace');
    await menu(page, 'Share');
    await page.getByRole('button', { name: 'Enable sharing', exact: true }).click();
    const link = await page.getByLabel('Viewer link', { exact: true }).inputValue();
    await page.getByRole('button', { name: 'Rotate link', exact: true }).click();
    await expect(page.getByLabel('Viewer link', { exact: true })).toHaveValue(link);
    await page.getByRole('button', { name: 'Keep link', exact: true }).click();
    await expect(page.getByLabel('Viewer link', { exact: true })).toHaveValue(link);
  });

  test.describe('recovery layout', () => {
    test.use({ serviceWorkers: 'block' });

  test('expanded recovery controls remain reachable beside a money form at keyboard height', async ({ page }) => {
    const { banker } = await createAccount(page);
    const session = await newSession(page, 'Recovery at keyboard height');
    const player = await addPlayer(page, 'Recoverable player');
    const path = `/api/sessions/${session.session.id}/entries`;
    await page.route(`**${path}`, route => route.fulfill({ status: 409, contentType: 'application/json', headers: { 'X-PB-Banker-ID': banker.id }, body: JSON.stringify({ error: { code: 'idempotency_mismatch', message: 'Review the saved entry' } }) }));
    await page.evaluate(async ({ banker, session, player, path }) => {
      const db = await new Promise<IDBDatabase>(resolve => { const opening = indexedDB.open('poker-banker'); opening.onsuccess = () => resolve(opening.result); });
      const op = crypto.randomUUID();
      const tx = db.transaction('outbox', 'readwrite');
      tx.objectStore('outbox').put({ banker_id: banker, session_id: session, op_id: op, path, method: 'POST', body: { op_id: op, player_id: player, kind: 'payment_out', amount_minor: '5000', method: 'cash', occurred_at: null }, label: 'Recoverable payment', order: 1, status: 'pending', delivery: 'not_sent', attempts: 0, next_attempt_at: 0 });
      await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
      db.close(); window.dispatchEvent(new Event('pb-data'));
    }, { banker: banker.id, session: session.session.id, player: player.id, path });
    await expect(page.getByRole('region', { name: 'Needs review', exact: true })).toBeVisible();
    await menu(page, 'Session settings');
    await expect(page.getByLabel('Session name', { exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Close sheet', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog').getByText('Review recovered edit', { exact: true })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('button', { name: 'Close sheet', exact: true })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await page.getByTestId(`buy-in-${player.id}`).click();
    await page.setViewportSize({ width: 375, height: 430 });
    const recovery = page.getByRole('dialog').getByRole('region', { name: 'Needs review', exact: true });
    await recovery.getByText('Review recovered edit', { exact: true }).click();
    await typeInput(recovery.getByLabel('Amount', { exact: true }), '50.75');
    const discard = recovery.getByRole('button', { name: 'Discard recovered draft', exact: true });
    await discard.scrollIntoViewIfNeeded();
    await expect(discard).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('money-submit')).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport({ ratio: 1 });
  });

  });
});

test.describe("Draft cancellation and remembered buy-ins", () => {
  test('money cancellation, last buy-in, method selection and compact controls preserve clear choices', async ({ page }, info) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await createAccount(page);
    const originalSession = await newSession(page, 'Clear choices');
    const player = await addPlayer(page, 'Justin');
    await money(page, player.id, '40', { method: 'cash' });
    await money(page, player.id, '60', { method: 'venmo' });
    const beforeVoid = await current(page);
    const firstBuy = beforeVoid.entries.find(entry => entry.kind === 'buy_in' && entry.amount_minor === '4000')!;
    await page.getByTestId(`entry-${firstBuy.id}`).getByRole('button').click();
    await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
    await expect(page.getByRole('alertdialog', { name: 'Delete entry', exact: true })).toBeVisible();
    expect((await current(page)).revision).toBe(beforeVoid.revision);
    await page.getByRole('button', { name: 'Keep entry', exact: true }).click();
    await expect(page.getByLabel('Replacement amount', { exact: true })).toHaveValue('40.00');
    expect((await current(page)).revision).toBe(beforeVoid.revision);
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await openMoney(page, player.id);
    const amount = page.getByTestId('money-amount');
    await amount.focus();
    const focus = await amount.evaluate(input => { const style = getComputedStyle(input); return { width: style.outlineWidth, offset: style.outlineOffset, outline: style.outlineColor, border: style.borderTopColor, shadow: style.boxShadow }; });
    expect(focus).toMatchObject({ width: '2px', offset: '-2px', shadow: 'none' });
    expect(focus.outline).toBe(focus.border);
    await screen(page, info, 'focused-amount');
    await page.getByRole('button', { name: 'Last $60.00', exact: true }).click();
    await expect(amount).toHaveValue('60.00');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByText('Discard unsaved changes?', { exact: true })).toBeVisible();
    await expect(page.getByText('Nothing from this form has been saved to the ledger yet.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Keep editing', exact: true }).click();
    await expect(amount).toHaveValue('60.00');
    const methods = page.getByRole('group', { name: 'Payment method', exact: true });
    const venmo = methods.getByRole('button', { name: 'Venmo', exact: true });
    const cash = methods.getByRole('button', { name: 'Cash', exact: true });
    await expect(venmo).toHaveAttribute('aria-pressed', 'true');
    await expect(cash).toHaveAttribute('aria-pressed', 'false');
    const selected = await venmo.evaluate(button => { const style = getComputedStyle(button); return { weight: Number(style.fontWeight), outline: style.outlineStyle }; });
    const normal = await cash.evaluate(button => Number(getComputedStyle(button).fontWeight));
    expect(selected.weight).toBeGreaterThan(normal);
    expect(selected.outline).not.toBe('none');
    await screen(page, info, 'polished-buy-in');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await openMoney(page, player.id);
    await expect(amount).toHaveValue('');
    await typeInput(amount, '17.');
    await keepMoneyDraft(page);
    await page.reload();
    await openMoney(page, player.id);
    await expect(amount).toHaveValue('17.');
    await keepMoneyDraft(page);
    expect((await current(page)).entries.filter(entry => entry.kind === 'buy_in')).toHaveLength(2);
    const early = await newSession(page, 'A long early session name that keeps its complete selected border');
    const later = await newSession(page, 'A long later session name that keeps its complete selected border');
    await switchSession(page, early.session.id);
    await page.getByRole('button', { name: 'Switch session', exact: true }).click();
    await page.getByTestId('sessions-screen').getByTestId(`session-tab-${later.session.id}`).click();
    const active = page.getByRole('button', { name: 'Switch session', exact: true });
    await expect(active).toHaveAttribute('data-testid', `session-tab-${later.session.id}`);
    expect(await active.evaluate(button => button.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await screen(page, info, 'selected-session-border');
    await switchSession(page, originalSession.session.id);
    await page.getByTestId(`repeat-buy-in-${player.id}`).click();
    await expect(amount).toHaveValue('17.');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await page.getByTestId(`repeat-buy-in-${player.id}`).click();
    await expect(amount).toHaveValue('60.00');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.reload();
    await openMoney(page, player.id);
    await expect(amount).toHaveValue('');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await money(page, player.id, '100', { kind: 'Cash out' });
    for (const name of ['Total', 'Per hour', 'BB']) {
      const button = page.getByRole('button', { name, exact: true });
      const fits = await button.evaluate(button => {
        const range = document.createRange(); range.selectNodeContents(button);
        return range.getClientRects().length === 1 && button.scrollWidth <= button.clientWidth;
      });
      expect(fits, `${name} is a single line at 375px`).toBe(true);
    }

  });
  test('a buy-in preselects received money only after a paid buy-in while the player owes nothing', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await createAccount(page);
    await newSession(page, 'Paid defaults');
    const methods = page.getByRole('group', { name: 'Payment method', exact: true });
    const pressed = (name: string) => expect(methods.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
    const fresh = await addPlayer(page, 'Newcomer');
    await page.getByTestId(`buy-in-${fresh.id}`).click();
    await pressed('Unpaid');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await money(page, fresh.id, '20', { method: 'venmo' });
    await page.getByTestId(`repeat-buy-in-${fresh.id}`).click();
    await pressed('Venmo');
    await expect(page.getByTestId('payment-default')).toHaveText('Venmo, same as their last buy-in');
    await methods.getByRole('button', { name: 'Cash', exact: true }).click();
    await expect(page.getByTestId('payment-default')).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await money(page, fresh.id, '20', { paid: false });
    await page.getByTestId(`repeat-buy-in-${fresh.id}`).click();
    await pressed('Unpaid');
    await expect(page.getByTestId('payment-default')).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await openMoney(page, fresh.id);
    await expect(page.getByTestId('money-amount')).toHaveValue('');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await money(page, fresh.id, '20', { method: 'cash' });
    expect((await current(page)).players.find(player => player.id === fresh.id)!.balance_minor).toBe('2000');
    await page.getByTestId(`repeat-buy-in-${fresh.id}`).click();
    await pressed('Unpaid');
  });

  // Approved money sheet rework: player in title, unified Unpaid/method choices, shortcuts, partial payment and stored minor units.
  test('money sheets put the player in the title, replace the Paid switch with Unpaid or a method, and preserve all money flows', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 659 });
    await createAccount(page);
    await newSession(page, 'Friday night');
    const maya = await addPlayer(page, 'Maya');
    const amount = page.getByTestId('money-amount');
    const submit = page.getByTestId('money-submit');
    const methods = page.getByRole('group', { name: 'Payment method', exact: true });
    const saved = async (amountText: string) => {
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByTestId('saved-confirmation')).toContainText(amountText);
      await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    };

    await page.getByTestId(`buy-in-${maya.id}`).click();
    const buyDialog = page.getByRole('dialog', { name: 'Buy-in · Maya', exact: true });
    await expect(buyDialog).toBeVisible();
    await expect(buyDialog.getByRole('heading', { level: 2, name: 'Buy-in · Maya', exact: true })).toBeVisible();
    await expect(buyDialog.getByTestId('money-player')).toHaveText('Maya');
    await expect(buyDialog.locator('.money-who')).toHaveCount(0);
    await expect(methods.getByRole('button')).toHaveText(['Unpaid', 'Cash', 'Venmo', 'Zelle']);
    await expect(buyDialog.getByRole('button', { name: 'Paid', exact: true })).toHaveCount(0);
    await expect(methods.getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await typeInput(amount, '12,50');
    await expect(buyDialog.getByText('Will record $12.50', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '$100', exact: true }).click();
    await expect(amount).toHaveValue('100.00');
    await expect(submit).toHaveText('Record $100.00 buy-in · Maya · Unpaid');
    await submit.click();
    await saved('$100.00');
    let state = await current(page);
    expect(state.players.find(p => p.id === maya.id)).toMatchObject({ bought_in_minor: '10000', payment_in_minor: '0', balance_minor: '10000' });

    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    const rebuyDialog = page.getByRole('dialog', { name: 'Rebuy · Maya', exact: true });
    await expect(rebuyDialog).toBeVisible();
    await expect(methods.getByRole('button')).toHaveText(['Unpaid', 'Cash', 'Venmo', 'Zelle']);
    await expect(methods.getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await rebuyDialog.getByRole('button', { name: '×2 $200.00', exact: true }).click();
    await expect(amount).toHaveValue('200.00');
    await methods.getByRole('button', { name: 'Venmo', exact: true }).click();
    await expect(methods.getByRole('button', { name: 'Venmo', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(methods.getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(submit).toHaveText('Record $200.00 rebuy · Maya · Venmo');
    await methods.getByRole('button', { name: 'Unpaid', exact: true }).click();
    await expect(submit).toHaveText('Record $200.00 rebuy · Maya · Unpaid');
    await methods.getByRole('button', { name: 'Venmo', exact: true }).click();
    await submit.click();
    await saved('$200.00');
    state = await current(page);
    expect(state.players.find(p => p.id === maya.id)).toMatchObject({ bought_in_minor: '30000', payment_in_minor: '20000', balance_minor: '10000' });
    expect(state.entries.filter(e => e.kind === 'buy_in' && e.amount_minor === '20000')).toHaveLength(1);
    expect(state.entries.filter(e => e.kind === 'payment_in' && e.amount_minor === '20000' && e.method === 'venmo')).toHaveLength(1);

    await openMoney(page, maya.id, 'Record payment');
    const payDialog = page.getByRole('dialog', { name: 'Record payment · Maya', exact: true });
    await expect(payDialog).toBeVisible();
    await expect(payDialog.locator('.money-who')).toHaveCount(0);
    await expect(payDialog.getByRole('group', { name: 'Payment direction', exact: true }).getByRole('button')).toHaveText(['Player pays bank', 'Bank pays player']);
    await expect(methods.getByRole('button')).toHaveText(['Cash', 'Venmo', 'Zelle']);
    await typeInput(amount, '40');
    await methods.getByRole('button', { name: 'Zelle', exact: true }).click();
    await expect(submit).toHaveText('Collect $40.00 from Maya · Zelle');
    await submit.click();
    await saved('$40.00');
    state = await current(page);
    expect(state.players.find(p => p.id === maya.id)).toMatchObject({ payment_in_minor: '24000', balance_minor: '6000' });
    await money(page, maya.id, '60', { kind: 'Record payment', method: 'cash' });
    state = await current(page);
    expect(state.players.find(p => p.id === maya.id)!.balance_minor).toBe('0');
    await page.getByTestId(`repeat-buy-in-${maya.id}`).click();
    await expect(methods.getByRole('button', { name: 'Venmo', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('payment-default')).toHaveText('Venmo, same as their last buy-in');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await openMoney(page, maya.id, 'Tips and meals');
    const expenseDialog = page.getByRole('dialog', { name: 'Tips and meals · Maya', exact: true });
    await expect(expenseDialog).toBeVisible();
    await typeInput(amount, '15.25');
    await typeInput(expenseDialog.getByLabel('Expense detail', { exact: true }), 'Dealer tip');
    await expect(submit).toHaveText('Record $15.25 expense · Maya');
    await submit.click();
    await saved('$15.25');
    state = await current(page);
    expect(state.entries.some(e => e.kind === 'expense' && e.amount_minor === '1525' && e.note === 'Dealer tip')).toBe(true);

    await page.getByTestId(`cash-out-${maya.id}`).click();
    const cashDialog = page.getByRole('dialog', { name: 'Cash out · Maya', exact: true });
    await expect(cashDialog).toBeVisible();
    await expect(methods.getByRole('button')).toHaveText(['Unpaid', 'Cash', 'Venmo', 'Zelle']);
    await expect(cashDialog.getByRole('button', { name: 'Paid', exact: true })).toHaveCount(0);
    await expect(cashDialog.getByTestId('photo-cashout-open')).toHaveText('Count chips from photo');
    await cashDialog.getByRole('button', { name: 'No chips left · $0.00', exact: true }).click();
    await expect(submit).toHaveText('Record $0.00 cash-out · Maya · No chips');
    await submit.click();
    await saved('$0.00');
    state = await current(page);
    expect(state.players.find(p => p.id === maya.id)).toMatchObject({ state: 'cashed_out', cashed_out_minor: '0', result_minor: '-30000' });
    expect(state.entries.filter(e => e.kind === 'payment_out')).toHaveLength(0);

    await page.getByRole('button', { name: 'Add player', exact: true }).click();
    await typeInput(page.getByLabel('Search players', { exact: true }), 'Maya');
    await page.getByRole('checkbox', { name: 'This is a different person', exact: true }).check();
    await page.getByRole('button', { name: "Add 'Maya' as new", exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const secondMaya = (await current(page)).players.find(p => p.id !== maya.id)!;
    const expectedLabel = `Maya · ${secondMaya.id.slice(0, 8)}`;
    await page.getByTestId(`buy-in-${secondMaya.id}`).click();
    await expect(page.getByRole('dialog', { name: `Buy-in · ${expectedLabel}`, exact: true })).toBeVisible();
    await expect(page.getByTestId('money-player')).toHaveText(expectedLabel);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  });
});

test.describe('Edited drafts and pre-filled amounts', () => {
  test('a failed discard keeps the draft dialog open, names the failure inside it and keeps every choice reachable', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    const account = await createAccount(page);
    const session = await newSession(page, 'Discard failure');
    const player = await addPlayer(page, 'Justin');
    await money(page, player.id, '20', { method: 'cash' });
    await openMoney(page, player.id);
    const amount = page.getByTestId('money-amount');
    await typeInput(amount, '35');
    const key = `${account.banker.id}/${session.session.id}/buy_in/${player.id}`;
    await expect.poll(async () => (await storedDraft<{ amount: string }>(page, key))?.amount).toBe('35');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const prompt = page.getByRole('alertdialog', { name: 'Keep or discard this draft', exact: true });
    await expect(prompt).toBeVisible();
    const names = await prompt.locator('.cancel-draft-actions button').allTextContents();
    expect(names).toEqual(['Keep editing', 'Keep draft and close', 'Discard draft']);
    await expect(prompt.locator('.cancel-draft-actions button.primary')).toHaveText('Keep editing');
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key: IDBValidKey | IDBKeyRange) {
        if (this.name === 'drafts') throw new Error('Could not discard local draft');
        return original.call(this, key);
      };
      window.addEventListener('discard-storage-recovered', () => { IDBObjectStore.prototype.delete = original; }, { once: true });
    });
    await prompt.getByRole('button', { name: 'Discard draft', exact: true }).click();
    const failure = prompt.getByTestId('cancel-draft-error');
    await expect(failure).toHaveAttribute('role', 'alert');
    await expect(failure).toContainText('Draft not discarded.');
    await expect(failure).toContainText('Could not discard local draft');
    await expect(prompt).toBeVisible();
    for (const name of ['Keep editing', 'Keep draft and close', 'Discard draft']) await expect(prompt.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
    await expect(failure).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('discard-storage-recovered')));
    await prompt.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await storedDraft(page, key)).toBeUndefined();
  });
  test('changing paid, method, direction, note or time with the amount unchanged asks before closing and keeps, discards or saves the exact choice', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const account = await createAccount(page);
    const session = await newSession(page, 'Edited choices');
    const player = await addPlayer(page, 'Justin');
    await money(page, player.id, '20', { method: 'venmo' });
    const other = await addPlayer(page, 'Ana');
    await money(page, other.id, '20', { method: 'venmo' });
    const methods = page.getByRole('group', { name: 'Payment method', exact: true });
    const sheet = page.getByRole('dialog');
    const pressed = (name: string) => expect(sheet.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
    const prompt = page.getByRole('alertdialog', { name: 'Keep or discard this draft', exact: true });
    const posts: Record<string, unknown>[] = [];
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/sessions/${session.session.id}/entries`) posts.push(request.postDataJSON()); });
    const entries = async () => (await current(page)).entries;
    const snapshot = async (id: string) => { const state = await current(page); return { entries: state.entries.length, balance: state.players.find(row => row.id === id)!.balance_minor }; };
    const details = async () => { if (!await sheet.locator('details').evaluate(element => (element as HTMLDetailsElement).open)) await sheet.getByText('Record an earlier time or note', { exact: true }).click(); };
    const note = sheet.getByLabel('Note', { exact: true });
    const time = sheet.getByLabel('Entry time', { exact: true });
    await page.getByTestId(`repeat-buy-in-${player.id}`).click();
    await pressed('Venmo');
    await cancel.click();
    await expect(sheet).toHaveCount(0);
    expect(await storedDraft(page, `${account.banker.id}/${session.session.id}/buy_in/${player.id}`)).toBeUndefined();
    const started = Date.parse((await current(page)).session.started_at!);
    let at = Math.floor(started / 1000) * 1000 + 1000;
    if (new Date(at).getUTCSeconds() === 0) at += 1000;
    const earlier = new Date(at).toISOString().slice(0, 19);
    const earlierIso = new Date(at).toISOString();
    const remark = 'Paid at the door';
    const cases = [
      { name: 'method', player: player.id, open: () => page.getByTestId(`repeat-buy-in-${player.id}`).click(), change: () => methods.getByRole('button', { name: 'Cash', exact: true }).click(), edited: () => pressed('Cash'), standard: () => pressed('Venmo'), label: 'Record $20.00 rebuy · Justin · Cash', posted: { kind: 'buy_in', amount_minor: '2000', paid_now: true, method: 'cash' }, saved: [{ kind: 'buy_in', amount_minor: '2000' }, { kind: 'payment_in', amount_minor: '2000', method: 'cash' }], delta: 0n },
      { name: 'paid', player: player.id, open: () => page.getByTestId(`repeat-buy-in-${player.id}`).click(), change: () => methods.getByRole('button', { name: 'Unpaid', exact: true }).click(), edited: () => pressed('Unpaid'), standard: () => pressed('Cash'), label: 'Record $20.00 rebuy · Justin · Unpaid', posted: { kind: 'buy_in', amount_minor: '2000', paid_now: false }, saved: [{ kind: 'buy_in', amount_minor: '2000' }], delta: 2000n },
      { name: 'direction', player: player.id, open: () => openMoney(page, player.id, 'Record payment'), change: () => sheet.getByRole('button', { name: 'Bank pays player', exact: true }).click(), edited: () => pressed('Bank pays player'), standard: () => pressed('Player pays bank'), label: 'Pay $20.00 to Justin', posted: { kind: 'payment_out', amount_minor: '2000' }, saved: [{ kind: 'payment_out', amount_minor: '2000' }], delta: 2000n },
      { name: 'note', player: other.id, open: () => page.getByTestId(`repeat-buy-in-${other.id}`).click(), change: async () => { await details(); await typeInput(note, remark); }, edited: async () => { await details(); await expect(note).toHaveValue(remark); }, standard: async () => { await pressed('Venmo'); await details(); await expect(note).toHaveValue(''); }, label: 'Record $20.00 rebuy · Ana · Venmo', posted: { kind: 'buy_in', amount_minor: '2000', paid_now: true, method: 'venmo', note: remark }, saved: [{ kind: 'buy_in', amount_minor: '2000', note: remark }, { kind: 'payment_in', amount_minor: '2000', method: 'venmo', note: null }], delta: 0n },
      { name: 'time', player: other.id, open: () => page.getByTestId(`repeat-buy-in-${other.id}`).click(), change: async () => { await details(); await typeInput(time, earlier); }, edited: async () => { await details(); await expect(time).toHaveValue(earlier); }, standard: async () => { await pressed('Venmo'); await details(); await expect(time).not.toHaveValue(earlier); await expect(time).toHaveValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/); }, label: 'Record $20.00 rebuy · Ana · Venmo', posted: { kind: 'buy_in', amount_minor: '2000', paid_now: true, method: 'venmo', occurred_at: earlierIso }, saved: [{ kind: 'buy_in', amount_minor: '2000', occurred_at: earlierIso }, { kind: 'payment_in', amount_minor: '2000', method: 'venmo', occurred_at: earlierIso }], delta: 0n },
    ];
    for (const item of cases) {
      const before = await entries();
      const unchanged = await snapshot(item.player);
      posts.length = 0;
      await item.open();
      await expect(page.getByTestId('money-amount')).toHaveValue('20.00');
      await item.standard();
      await item.change();
      await item.edited();
      await cancel.click();
      await expect(prompt.getByRole('heading', { name: 'Discard unsaved changes?', exact: true }), item.name).toBeVisible();
      await expect(prompt.getByText('Nothing from this form has been saved to the ledger yet.', { exact: true })).toBeVisible();
      await expect(prompt.getByTestId('cancel-draft-player'), item.name).toHaveText(item.player === player.id ? 'Justin' : 'Ana');
      await expect(prompt.locator('.cancel-draft-who .player-avatar'), item.name).toBeVisible();
      await expect(prompt).toBeFocused();
      await expect(cancel, item.name).toHaveCount(0);
      const focus = () => page.evaluate(() => ({ inside: !!document.activeElement?.closest('[role="alertdialog"]'), name: document.activeElement?.textContent ?? '' }));
      const order = ['Keep editing', 'Keep draft and close', 'Discard draft', 'Keep editing', 'Discard draft', 'Keep draft and close', 'Keep editing', 'Discard draft'];
      const keys = ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab'];
      for (const [index, key] of keys.entries()) {
        await page.keyboard.press(key);
        expect(await focus(), `${item.name} ${index} ${key}`).toEqual({ inside: true, name: order[index] });
      }
      await page.keyboard.press('Escape');
      await expect(prompt, item.name).toHaveCount(0);
      await expect(sheet).toBeVisible();
      await expect(page.getByTestId('money-amount')).toHaveValue('20.00');
      await item.edited();
      expect(await snapshot(item.player), item.name).toEqual(unchanged);
      await cancel.click();
      await expect(prompt).toBeVisible();
      await prompt.getByRole('button', { name: 'Keep editing', exact: true }).click();
      await item.edited();
      await expect(page.getByTestId('money-amount')).toHaveValue('20.00');
      await keepMoneyDraft(page);
      expect(await snapshot(item.player), item.name).toEqual(unchanged);
      await page.reload();
      await item.open();
      await item.edited();
      await expect(page.getByTestId('money-amount')).toHaveValue('20.00');
      await cancel.click();
      await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
      await expect(sheet).toHaveCount(0);
      expect(await snapshot(item.player), item.name).toEqual(unchanged);
      expect(posts, item.name).toHaveLength(0);
      await item.open();
      await item.standard();
      await item.change();
      await expect(page.getByTestId('money-submit')).toContainText(item.label);
      await page.getByTestId('money-submit').click();
      await expect(sheet).toHaveCount(0);
      await expect.poll(async () => (await entries()).length, item.name).toBe(before.length + item.saved.length);
      const added = (await entries()).filter(entry => !before.some(old => old.id === entry.id));
      expect(added, item.name).toHaveLength(item.saved.length);
      expect(added, item.name).toEqual(expect.arrayContaining(item.saved.map(saved => expect.objectContaining({ player_id: item.player, ...saved }))));
      expect((await snapshot(item.player)).balance, item.name).toBe(String(BigInt(unchanged.balance) + item.delta));
      expect(posts, item.name).toHaveLength(1);
      expect(posts[0], item.name).toMatchObject({ player_id: item.player, ...item.posted });
    }
  });
  test('a pre-filled amount takes exact cents by typing, paste, Clear amount and intentional caret edits', async ({ page, browserName }) => {
    if (browserName === 'chromium') await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    await newSession(page, 'Input modes');
    const player = await addPlayer(page, 'Justin');
    await money(page, player.id, '50', { paid: false });
    const amount = page.getByTestId('money-amount');
    const submit = page.getByTestId('money-submit');
    const rebuy = async (prefill: string) => { await page.getByTestId(`repeat-buy-in-${player.id}`).click(); await expect(amount).toHaveValue(prefill); await expect(amount).toBeFocused(); };
    const save = async (shown: string, minor: string) => {
      const before = (await current(page)).entries.length;
      await expect(submit).toContainText(`Record ${shown} rebuy · Justin`);
      await submit.click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect.poll(async () => (await current(page)).entries.length).toBe(before + 1);
      expect((await current(page)).entries.filter(entry => entry.kind === 'buy_in').map(entry => entry.amount_minor)).toContain(minor);
    };
    await rebuy('50.00');
    await amount.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 0));
    await page.keyboard.type('75.50');
    await expect(amount).toHaveValue('75.50');
    await save('$75.50', '7550');
    await rebuy('75.50');
    const pasted: string[] = [];
    await page.exposeFunction('pbPasteType', (type: string) => { pasted.push(type); });
    await amount.evaluate((input: HTMLInputElement) => { input.addEventListener('beforeinput', event => { (window as unknown as { pbPasteType: (type: string) => void }).pbPasteType((event as InputEvent).inputType); }); });
    await page.evaluate(() => navigator.clipboard.writeText('42.75'));
    await amount.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 0));
    await page.keyboard.press('ControlOrMeta+V');
    await expect(amount).toHaveValue('42.75');
    expect(pasted).toContain('insertFromPaste');
    await save('$42.75', '4275');
    await rebuy('42.75');
    await page.getByRole('button', { name: 'Clear amount', exact: true }).click();
    await expect(amount).toHaveValue('');
    await expect(amount).toBeFocused();
    await page.keyboard.type('75.50');
    await save('$75.50', '7550');
    await rebuy('75.50');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('25');
    await expect(amount).toHaveValue('75.25');
    await save('$75.25', '7525');
    await rebuy('75.25');
    await amount.click();
    await amount.click();
    for (let index = 0; index < 5; index++) await page.keyboard.press('ArrowRight');
    for (let index = 0; index < 5; index++) await page.keyboard.press('Backspace');
    await page.keyboard.type('42.75');
    await expect(amount).toHaveValue('42.75');
    await save('$42.75', '4275');
  });
});

test.describe("Zero-loss cash-outs and corrections", () => {
  test('a player losing the full buy-in cashes out zero with no zero payment', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Lost whole stack');
    const player = await addPlayer(page, 'Justin');
    await openMoney(page, player.id);
    await typeInput(page.getByTestId('money-amount'), '0');
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('alert')).toContainText('Enter an amount above zero');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await money(page, player.id, '100', { paid: true, method: 'cash' });
    let state = await money(page, player.id, '0', { kind: 'Cash out', paid: true });
    expect(state.players[0]).toMatchObject({ state: 'cashed_out', result_minor: '-10000' });
    expect(state.entries.filter(entry => entry.kind === 'payment_out')).toHaveLength(0);
    await expect(page.getByTestId(`player-${player.id}`)).toContainText('−$100.00');
    for (const amount of ['20', '0']) {
      const voided = new Set(state.entries.flatMap(entry => entry.voids_entry_id ? [entry.voids_entry_id] : []));
      const cashout = state.entries.find(entry => entry.kind === 'cash_out' && !entry.voids_entry_id && !voided.has(entry.id))!;
      await page.getByTestId(`entry-${cashout.id}`).getByRole('button', { name: /^Correct/ }).click();
      await typeInput(page.getByLabel('Replacement amount', { exact: true }), amount);
      await page.getByRole('button', { name: 'Save correction', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      state = await current(page);
    }
    await expect(page.getByTestId(`player-${player.id}`)).toContainText('−$100.00');
    await menu(page, 'Close session');
    await page.getByLabel('Accept $100.00 short', { exact: true }).check();
    await page.getByRole('button', { name: 'Close session', exact: true }).click();
    await expect.poll(async () => (await current(page)).session.status).toBe('closed');
  });
});

test('a ten-digit total stays on one line at 393, 320 and 768', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Large totals');
  const player = await addPlayer(page, 'Large');
  await money(page, player.id, '9999999999.99');
  for (const width of [393, 320, 768]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(150);
    const clipped = await page.locator('.totals .fit-text').evaluateAll(values => values.filter(value => {
      const style = getComputedStyle(value);
      return value.scrollWidth > value.clientWidth + 1 || value.getBoundingClientRect().height > Number.parseFloat(style.lineHeight) * 1.5;
    }).map(value => value.textContent));
    expect(clipped, `totals at ${width}`).toEqual([]);
  }
});
