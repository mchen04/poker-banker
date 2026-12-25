import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, createAccount, fixtureSession, workspaceReady } from './helpers';
import { typeInput } from './input';

async function untimedClosedSession(page: Page, playerId: string, options: { name: string; day: string; result: string; blind?: string; location?: string; game?: string }) {
  let state = await call<SessionState>(page, '/sessions', 'POST', {
    op_id: randomUUID(), name: options.name, played_on: options.day, currency: 'USD',
    big_blind_minor: options.blind ?? null, location: options.location ?? 'Home', game: options.game ?? 'NLH',
  });
  state = await call<SessionState>(page, `/sessions/${state.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: playerId });
  state = await call<SessionState>(page, `/sessions/${state.session.id}/entries`, 'POST', {
    op_id: randomUUID(), player_id: playerId, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: null,
  });
  state = await call<SessionState>(page, `/sessions/${state.session.id}/entries`, 'POST', {
    op_id: randomUUID(), player_id: playerId, kind: 'cash_out', amount_minor: String(10000n + BigInt(options.result)), paid_now: true, method: 'cash', occurred_at: null,
  });
  return call<SessionState>(page, `/sessions/${state.session.id}/close`, 'POST', {
    op_id: randomUUID(), expected_revision: state.revision, accept_discrepancy_minor: state.totals.discrepancy_minor,
  });
}

async function subMinuteClosedSession(page: Page, name: string) {
  let state = await call<SessionState>(page, '/sessions', 'POST', {
    op_id: randomUUID(), name: 'Quick hand', played_on: '2026-11-20', currency: 'USD',
    big_blind_minor: '200', location: 'Home', game: 'NLH',
  });
  state = await call<SessionState>(page, `/sessions/${state.session.id}/players`, 'POST', { op_id: randomUUID(), new_player_name: name });
  const playerId = state.players[0]!.id;
  state = await call<SessionState>(page, `/sessions/${state.session.id}/timing`, 'PATCH', {
    op_id: randomUUID(), started_at: '2026-11-20T00:00:00Z', ended_at: '2026-11-20T01:00:00Z',
  });
  state = await call<SessionState>(page, `/sessions/${state.session.id}/entries`, 'POST', {
    op_id: randomUUID(), player_id: playerId, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: '2026-11-20T00:10:00Z',
  });
  state = await call<SessionState>(page, `/sessions/${state.session.id}/entries`, 'POST', {
    op_id: randomUUID(), player_id: playerId, kind: 'cash_out', amount_minor: '11000', paid_now: true, method: 'cash', occurred_at: '2026-11-20T00:10:30Z',
  });
  const closed = await call<SessionState>(page, `/sessions/${state.session.id}/close`, 'POST', {
    op_id: randomUUID(), expected_revision: state.revision, accept_discrepancy_minor: state.totals.discrepancy_minor,
  });
  return { session: closed.session, playerId };
}

test.describe('Flat player reports and filters', () => {
  test.use({ serviceWorkers: 'block' });

  test('shows title immediately while loading, flat totals without stacked cards, five visible groupings, exact partial metrics, currencies, and unavailable/sub-minute messages', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    const first = await fixtureSession(page, undefined, {
      name: 'Friday night', day: '2026-11-10', result: '6000', hours: 2, blind: '200', expense: '300', location: 'Home', game: 'NLH',
    });
    const mayaId = first.players[0]!.id;
    await call(page, `/players/${mayaId}`, 'PATCH', { op_id: randomUUID(), display_name: 'Maya' });
    await fixtureSession(page, mayaId, {
      name: 'Tuesday club', day: '2026-11-17', result: '-2000', hours: 1, blind: '100', expense: '500', location: 'Club', game: 'PLO',
    });
    await untimedClosedSession(page, mayaId, { name: 'Untimed game', day: '2026-12-03', result: '1000', blind: '200', location: 'Home', game: 'NLH' });
    await fixtureSession(page, mayaId, {
      name: 'Tokyo night', day: '2026-11-18', result: '40', hours: 1, expense: '5', location: 'Shibuya', game: 'NLH', currency: 'JPY',
    });
    const quick = await subMinuteClosedSession(page, 'Submin');

    await page.reload();
    await workspaceReady(page);
    await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByTestId(`roster-player-${mayaId}`)).toBeVisible();

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const pattern = `**/api/players/${mayaId}`;
    let settled!: () => void;
    const done = new Promise<void>(resolve => { settled = resolve; });
    const hold = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
      settled();
    };
    await page.route(pattern, hold);
    try {
      await page.getByTestId(`roster-player-${mayaId}`).click();
      await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByRole('heading', { name: 'Maya', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Back to players', exact: true })).toBeEnabled();
      await expect(page.getByRole('button', { name: 'Rename player', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Delete player', exact: true })).toBeDisabled();
      release();
      await done;
    } finally {
      release();
      await page.unroute(pattern, hold);
    }
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('button', { name: 'Rename player', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Delete player', exact: true })).toBeEnabled();

    const flat = await page.evaluate(() => {
      const summary = document.querySelector('.report-summary')!;
      const bucket = document.querySelector('.report-bucket')!;
      const groups = document.querySelector('.report-groups')!;
      const bodyColor = getComputedStyle(document.body).color;
      const netNode = summary.querySelector('.reading-balance, .summary-value');
      const netColor = netNode ? getComputedStyle(netNode).color : '';
      return {
        summaryCards: document.querySelectorAll('.summary-card').length,
        sessionCards: document.querySelectorAll('.session-choice').length,
        filterPills: document.querySelectorAll('.filter-trigger').length,
        summaryShadow: getComputedStyle(summary).boxShadow,
        bucketShadow: getComputedStyle(bucket).boxShadow,
        bucketBg: getComputedStyle(bucket).backgroundColor,
        groupsSegmented: groups.classList.contains('segmented'),
        groupsOverflowX: getComputedStyle(groups).overflowX,
        neutralNet: netColor === bodyColor,
        flatSessionRows: document.querySelectorAll('.player-report .flat-row').length,
      };
    });
    expect(flat).toEqual({
      summaryCards: 0,
      sessionCards: 0,
      filterPills: 0,
      summaryShadow: 'none',
      bucketShadow: 'none',
      bucketBg: 'rgba(0, 0, 0, 0)',
      groupsSegmented: false,
      groupsOverflowX: 'visible',
      neutralNet: true,
      flatSessionRows: 4,
    });

    const totals = page.getByRole('region', { name: 'Player totals', exact: true });
    await expect(totals).toContainText('+$50.00 USD');
    await expect(totals).toContainText('+¥40 JPY');
    await expect(totals).toContainText('Owes bank $20.00 USD');
    await expect(totals).toContainText('Bank owes $60.00 USD');
    await expect(totals).toContainText('Bank owes ¥40 JPY');

    for (const width of [393, 320]) {
      await page.setViewportSize({ width, height: 852 });
      for (const label of ['Overall', 'Location', 'Game', 'Weekday', 'Month']) {
        const button = page.getByRole('button', { name: label, exact: true });
        await expect(button).toBeVisible();
        const geometry = await button.evaluate(el => {
          const box = el.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          return {
            lines: range.getClientRects().length,
            fits: el.scrollWidth <= el.clientWidth + 1,
            inViewport: box.left >= 0 && box.right <= innerWidth + 1,
            w: box.width,
            h: box.height,
          };
        });
        expect(geometry.lines, `${label} at ${width}`).toBe(1);
        expect(geometry.fits, `${label} at ${width}`).toBe(true);
        expect(geometry.inViewport, `${label} at ${width}`).toBe(true);
        expect(geometry.w, `${label} at ${width}`).toBeGreaterThanOrEqual(43.5);
        expect(geometry.h, `${label} at ${width}`).toBeGreaterThanOrEqual(43.5);
      }
    }
    await page.setViewportSize({ width: 393, height: 852 });

    // Timed USD rates are +$30/h & -$20/h (+15 & -20 BB/h); sample SD is $50/sqrt(2) = $35.36 and 35/sqrt(2) = 24.75 BB/h.
    const usd = page.getByRole('heading', { name: 'Overall · USD', exact: true }).locator('..');
    for (const [key, value, used] of [
      ['profit_loss_minor', '+$50.00', '3 sessions used'],
      ['per_hour_minor', '+$13.33', '2 sessions used'],
      ['per_session_minor', '+$16.67', '3 sessions used'],
      ['duration_ms', '3 h 00 min', '2 sessions used'],
      ['winning_sessions', '2 of 3 (66.67%)', '3 sessions used'],
      ['expenses_minor', '$8.00', '3 sessions used'],
      ['net_after_expenses_minor', '+$42.00', '3 sessions used'],
      ['big_blinds_per_hour', '+3.33 BB/hour', '2 sessions used'],
      ['variation_per_hour_minor', '$35.36', '2 sessions used'],
      ['variation_big_blinds_per_hour', '24.75 BB/hour', '2 sessions used'],
    ] as const) {
      await expect(usd.getByTestId(`report-${key}`).locator('dd')).toHaveText(value);
      await expect(usd.getByTestId(`report-${key}`)).toContainText(used);
    }

    const jpy = page.getByRole('heading', { name: 'Overall · JPY', exact: true }).locator('..');
    await expect(jpy.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText('+¥40');
    await expect(jpy.getByTestId('report-net_after_expenses_minor').locator('dd')).toHaveText('+¥35');
    await expect(jpy.getByTestId('report-big_blinds_per_hour').locator('dd')).toHaveText('Unavailable · needs time and big blind');
    await expect(jpy.getByTestId('report-variation_per_hour_minor').locator('dd')).toHaveText('Unavailable · needs two sessions');

    for (const [group, heading] of [
      ['Location', 'Home · USD'],
      ['Game', 'PLO · USD'],
      ['Weekday', 'Tuesday · USD'],
      ['Month', 'December 2026 · USD'],
    ] as const) {
      await page.getByRole('button', { name: group, exact: true }).click();
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    }
    const dec = page.getByRole('heading', { name: 'December 2026 · USD', exact: true }).locator('..');
    await expect(dec.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText('+$10.00');
    await expect(dec.getByTestId('report-per_hour_minor').locator('dd')).toHaveText('No time recorded');
    await expect(dec.getByTestId('report-duration_ms').locator('dd')).toHaveText('No time recorded');
    await expect(dec.getByTestId('report-big_blinds_per_hour').locator('dd')).toHaveText('Unavailable · needs time and big blind');

    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await page.getByTestId(`roster-player-${quick.playerId}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByTestId('report-duration_ms').locator('dd')).toHaveText('< 1 min');
    await expect(page.getByTestId('report-duration_ms')).toContainText('Under one minute; hourly rates need at least 1 min played.');
    await expect(page.getByTestId('report-per_hour_minor').locator('dd')).toHaveText('Not enough time');
    await expect(page.getByTestId('report-big_blinds_per_hour').locator('dd')).toHaveText('Not enough time');
  });

  test('retains four-control filter path, exercises all six filters, date errors, no matches, full session links, prior-session return, and useful empty reports', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    const first = await fixtureSession(page, undefined, {
      name: 'Friday night', day: '2026-11-10', result: '6000', hours: 2, blind: '200', expense: '300', location: 'Home', game: 'NLH',
    });
    const mayaId = first.players[0]!.id;
    await call(page, `/players/${mayaId}`, 'PATCH', { op_id: randomUUID(), display_name: 'Maya' });
    await fixtureSession(page, mayaId, {
      name: 'Tuesday club', day: '2026-11-17', result: '-2000', hours: 1, blind: '100', expense: '500', location: 'Club', game: 'PLO',
    });
    let openGame = await call<SessionState>(page, '/sessions', 'POST', {
      op_id: randomUUID(), name: 'Saturday live', played_on: '2026-11-21', currency: 'USD', location: 'Home', game: 'NLH',
    });
    openGame = await call<SessionState>(page, `/sessions/${openGame.session.id}/players`, 'POST', { op_id: randomUUID(), new_player_name: 'Leo' });
    const leoId = openGame.players[0]!.id;
    const nora = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Nora' })).player;

    await page.reload();
    await workspaceReady(page);

    const controls: string[] = [];
    const tap = async (locator: Locator) => {
      controls.push(await locator.getAttribute('aria-label') ?? (await locator.innerText()).trim());
      await locator.click();
    };
    await tap(page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }));
    await tap(page.getByTestId(`roster-player-${mayaId}`));
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await tap(page.getByRole('button', { name: 'Filter · Off', exact: true }));
    await typeInput(page.getByLabel('Filter location', { exact: true }), 'Home');
    await tap(page.getByRole('button', { name: 'Apply filters', exact: true }));
    expect(controls).toHaveLength(4);
    await expect(page.getByRole('button', { name: 'Filter · 1', exact: true })).toBeVisible();
    await expect(page.getByTestId('active-report-filters')).toContainText('Location Home');
    await expect(page.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText('+$60.00');
    await expect(page.getByTestId('report-variation_per_hour_minor').locator('dd')).toHaveText('Unavailable · needs two sessions');

    await page.getByTestId('active-report-filters').getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Filter · Off', exact: true })).toBeVisible();
    await expect(page.getByTestId('active-report-filters')).toHaveCount(0);
    await expect(page.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText('+$40.00');

    for (const [label, value, activeText, expected, isSelect] of [
      ['Filter game', 'PLO', 'Game PLO', '−$20.00', false],
      ['Filter weekday', '2', 'Weekday Tuesday', '+$40.00', true],
      ['Filter month', '2026-11', 'Month November 2026', '+$40.00', false],
      ['From date', '2026-11-17', 'From 2026-11-17', '−$20.00', false],
      ['To date', '2026-11-10', 'To 2026-11-10', '+$60.00', false],
    ] as const) {
      await page.getByRole('button', { name: 'Filter · Off', exact: true }).click();
      if (isSelect) await page.getByLabel(label, { exact: true }).selectOption(value);
      else await typeInput(page.getByLabel(label, { exact: true }), value);
      await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
      await expect(page.getByTestId('active-report-filters')).toContainText(activeText);
      await expect(page.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText(expected);
      await page.getByRole('button', { name: 'Filter · 1', exact: true }).click();
      await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Filter · Off', exact: true })).toBeVisible();
    }

    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole('button', { name: 'Filter · Off', exact: true }).click();
    await typeInput(page.getByLabel('Filter month', { exact: true }), '2026-11');
    await typeInput(page.getByLabel('From date', { exact: true }), '2026-11-10');
    await typeInput(page.getByLabel('To date', { exact: true }), '2026-11-17');
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();

    await page.setViewportSize({ width: 393, height: 380 });
    await page.getByRole('button', { name: 'Filter · Off', exact: true }).click();
    await typeInput(page.getByLabel('From date', { exact: true }), '2026-11-17');
    await typeInput(page.getByLabel('To date', { exact: true }), '2026-11-10');
    await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
    const toDate = page.getByLabel('To date', { exact: true });
    await expect(toDate).toHaveValue('2026-11-10');
    await expect(toDate).toHaveAttribute('aria-invalid', 'true');
    await expect(toDate).toBeFocused();
    const errorEl = page.locator('#filter-date-error');
    await expect(errorEl).toHaveText('To date must be on or after From date.');
    const errorClearance = await page.evaluate(() => {
      const err = document.getElementById('filter-date-error')!.getBoundingClientRect();
      const apply = document.querySelector('.form-actions button.primary')!.getBoundingClientRect();
      return { errTop: err.top, errBottom: err.bottom, applyTop: apply.top, applyBottom: apply.bottom, height: innerHeight };
    });
    expect(errorClearance.errBottom).toBeLessThanOrEqual(errorClearance.applyTop + 1);
    expect(errorClearance.applyBottom).toBeLessThanOrEqual(errorClearance.height + 1);
    await typeInput(page.getByLabel('From date', { exact: true }), '2026-11-09');
    await expect(toDate).toHaveAttribute('aria-invalid', 'false');
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await page.setViewportSize({ width: 393, height: 852 });

    await page.getByRole('button', { name: 'Filter · Off', exact: true }).click();
    await typeInput(page.getByLabel('Filter location', { exact: true }), 'Nowhere');
    await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
    await expect(page.getByText('No finalized sessions match these filters.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Friday night/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Tuesday club/ })).toBeVisible();

    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await page.getByTestId(`roster-player-${leoId}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('button', { name: 'Filter · Off', exact: true })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Report grouping', exact: true })).toHaveCount(0);
    await expect(page.getByText('Open sessions show the result so far.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: /Saturday live/ })).toBeVisible();

    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await page.getByTestId(`roster-player-${nora.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('heading', { name: 'No results yet', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await page.getByTestId(`roster-player-${mayaId}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await page.getByRole('button', { name: /Friday night/ }).click();
    await expect(page.getByRole('heading', { name: 'Friday night', exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get('session')).toBe(first.session.id);
  });
});
