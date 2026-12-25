import { randomUUID } from 'node:crypto';
import { test, expect } from './fixtures';
import { call, createAccount } from './helpers';
import { typeInput } from './input';
import type { SessionState } from '../src/domain/session';

test('Players roster keeps neutral multi-currency net separate from debts, disambiguates same names, validates rename with focus, and pages deleted players', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const account = await createAccount(page);
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await nav.getByRole('button', { name: 'Players', exact: true }).click();

  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'No saved players', exact: true })).toBeVisible();
  await expect(main.getByText('No matching players.', { exact: true })).toHaveCount(0);
  const accountSection = page.getByRole('region', { name: 'Account', exact: true });
  await expect(accountSection).toContainText(`Signed in as ${account.banker.username}`);
  await accountSection.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Sign out', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  const maya1 = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Maya' })).player;
  const maya2 = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Maya' })).player;
  const leo = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Leo' })).player;
  const deletedNames: string[] = [];
  for (let index = 0; index < 32; index++) {
    const name = `Archive player ${String(index).padStart(2, '0')}`;
    const created = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: name })).player;
    await call(page, `/players/${created.id}/delete`, 'POST', { op_id: randomUUID() });
    deletedNames.push(name);
  }

  let usdClosed = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Closed USD', played_on: '2026-11-10', currency: 'USD' });
  for (const id of [maya1.id, maya2.id, leo.id]) {
    usdClosed = await call<SessionState>(page, `/sessions/${usdClosed.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: id });
  }
  await call(page, `/sessions/${usdClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${usdClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'cash_out', amount_minor: '14000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${usdClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya2.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${usdClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya2.id, kind: 'cash_out', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${usdClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: leo.id, kind: 'buy_in', amount_minor: '10000', paid_now: true, method: 'cash', occurred_at: null });
  usdClosed = await call<SessionState>(page, `/sessions/${usdClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: leo.id, kind: 'cash_out', amount_minor: '7000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${usdClosed.session.id}/close`, 'POST', { op_id: randomUUID(), expected_revision: usdClosed.revision, accept_discrepancy_minor: usdClosed.totals.discrepancy_minor });

  let jpyClosed = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Closed JPY', played_on: '2026-11-11', currency: 'JPY' });
  jpyClosed = await call<SessionState>(page, `/sessions/${jpyClosed.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya1.id });
  await call(page, `/sessions/${jpyClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'cash', occurred_at: null });
  jpyClosed = await call<SessionState>(page, `/sessions/${jpyClosed.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'cash_out', amount_minor: '4500', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${jpyClosed.session.id}/close`, 'POST', { op_id: randomUUID(), expected_revision: jpyClosed.revision, accept_discrepancy_minor: jpyClosed.totals.discrepancy_minor });

  let usdOpen1 = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Open USD 1', played_on: '2026-11-12', currency: 'USD' });
  for (const id of [maya1.id, maya2.id]) {
    usdOpen1 = await call<SessionState>(page, `/sessions/${usdOpen1.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: id });
  }
  await call(page, `/sessions/${usdOpen1.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'buy_in', amount_minor: '5000', paid_now: false, occurred_at: null });
  await call(page, `/sessions/${usdOpen1.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya2.id, kind: 'buy_in', amount_minor: '1500', paid_now: false, occurred_at: null });

  // Separate open USD session so opposite-sign debts stay distinct instead of netting out.
  let usdOpen2 = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Open USD 2', played_on: '2026-11-13', currency: 'USD' });
  usdOpen2 = await call<SessionState>(page, `/sessions/${usdOpen2.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya2.id });
  await call(page, `/sessions/${usdOpen2.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya2.id, kind: 'buy_in', amount_minor: '2000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${usdOpen2.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya2.id, kind: 'cash_out', amount_minor: '2000', paid_now: false, occurred_at: null });

  let jpyOpen = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Open JPY', played_on: '2026-11-14', currency: 'JPY' });
  jpyOpen = await call<SessionState>(page, `/sessions/${jpyOpen.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya1.id });
  await call(page, `/sessions/${jpyOpen.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'buy_in', amount_minor: '1000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${jpyOpen.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya1.id, kind: 'cash_out', amount_minor: '1000', paid_now: false, occurred_at: null });

  await page.reload();
  await nav.getByRole('button', { name: 'Players', exact: true }).click();

  const maya1Row = page.getByTestId(`roster-player-${maya1.id}`);
  const maya2Row = page.getByTestId(`roster-player-${maya2.id}`);
  const leoRow = page.getByTestId(`roster-player-${leo.id}`);

  await expect(maya1Row.locator('.roster-name > strong')).toHaveText(`Maya · ${maya1.id.slice(0, 8)}`);
  await expect(maya2Row.locator('.roster-name > strong')).toHaveText(`Maya · ${maya2.id.slice(0, 8)}`);
  await expect(leoRow.locator('.roster-name > strong')).toHaveText('Leo');

  await expect(maya1Row.locator('.roster-results')).toContainText('−¥500 JPY');
  await expect(maya1Row.locator('.roster-results')).toContainText('+$40.00 USD');
  await expect(maya1Row.locator('.roster-owing')).toContainText('Bank owes ¥1,000 JPY');
  await expect(maya1Row.locator('.roster-owing')).toContainText('Owes bank $50.00 USD');

  await expect(maya2Row.locator('.roster-results')).toHaveText('Even');
  await expect(maya2Row.locator('.roster-owing')).toContainText('Owes bank $15.00');
  await expect(maya2Row.locator('.roster-owing')).toContainText('Bank owes $20.00');

  await expect(leoRow.locator('.roster-results')).toHaveText('−$30.00');
  await expect(leoRow.locator('.roster-owing')).toHaveCount(0);

  const colors = await page.evaluate(({ maya1Id, leoId }) => {
    const pick = (selector: string) => getComputedStyle(document.querySelector(selector)!).color;
    return {
      text: pick(`[data-testid="roster-player-${leoId}"] .roster-name > strong`),
      leoNet: pick(`[data-testid="roster-player-${leoId}"] .roster-results .reading-amount`),
      mayaNets: [...document.querySelectorAll(`[data-testid="roster-player-${maya1Id}"] .roster-results .reading-amount`)].map(el => getComputedStyle(el).color),
      collect: pick(`[data-testid="roster-player-${maya1Id}"] .debt`),
      pay: pick(`[data-testid="roster-player-${maya1Id}"] .owed`),
    };
  }, { maya1Id: maya1.id, leoId: leo.id });
  expect(colors.leoNet).toBe(colors.text);
  expect(colors.mayaNets).toEqual([colors.text, colors.text]);
  expect(colors.collect).not.toBe(colors.text);
  expect(colors.pay).not.toBe(colors.text);
  expect(colors.collect).not.toBe(colors.pay);

  const recent = page.getByTestId('recently-deleted-players');
  await expect(recent).toBeVisible();
  await recent.getByText('Recently deleted', { exact: true }).click();
  const loadMore = recent.getByRole('button', { name: 'Load more deleted players', exact: true });
  await expect(loadMore).toBeVisible();
  await loadMore.click();
  await expect(loadMore).toHaveCount(0);
  await expect(recent.locator('.recover-name')).toHaveCount(32);
  const restoredName = deletedNames[0]!;
  await recent.getByRole('button', { name: `Restore ${restoredName}`, exact: true }).click();
  await expect(main.getByRole('button', { name: new RegExp(restoredName) })).toBeVisible();
  const afterRestore = await call<{ players: { display_name: string }[] }>(page, '/players');
  expect(afterRestore.players.map(player => player.display_name)).toContain(restoredName);

  await maya1Row.click();
  const renameButton = page.getByRole('button', { name: 'Rename player', exact: true });
  await renameButton.click();
  const nameField = page.getByLabel('Player name', { exact: true });
  await expect(nameField).toBeFocused();
  await page.setViewportSize({ width: 393, height: 380 });
  let patchCount = 0;
  page.on('request', request => { if (request.method() === 'PATCH' && request.url().includes(`/api/players/${maya1.id}`)) patchCount++; });
  await typeInput(nameField, '   ');
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  const fieldError = page.locator('#rename-player-error');
  await expect(fieldError).toHaveText('Enter a player name.');
  await expect(nameField).toHaveAttribute('aria-invalid', 'true');
  await expect(nameField).toHaveAttribute('aria-describedby', 'rename-player-error');
  await expect(nameField).toBeFocused();
  await expect(fieldError).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Save name', exact: true })).toBeInViewport();
  expect(patchCount).toBe(0);

  await typeInput(nameField, 'Maya Kim');
  await expect(fieldError).toHaveCount(0);
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(renameButton).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Maya Kim', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Closed USD/ })).toBeVisible();

  await page.setViewportSize({ width: 393, height: 852 });
  await page.getByRole('button', { name: 'Back to players', exact: true }).click();
  await expect(maya1Row.locator('.roster-name > strong')).toHaveText('Maya Kim');
  await expect(maya2Row.locator('.roster-name > strong')).toHaveText('Maya');
  const renamedRoster = await call<{ players: { id: string; display_name: string }[] }>(page, '/players');
  expect(renamedRoster.players.find(player => player.id === maya1.id)?.display_name).toBe('Maya Kim');
  expect(renamedRoster.players.find(player => player.id === maya2.id)?.display_name).toBe('Maya');
});

test.describe('routed Players search, stale replies, Clear search and Retry', () => {
  test.use({ serviceWorkers: 'block' });

  test('filters locally while typing, discards stale replies and errors, and supports Clear search and Retry', async ({ page }) => {
    const account = await createAccount(page);
    const alpha = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Alpha Player' })).player;
    const beta = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Beta Player' })).player;

    let failInitial = true;
    await page.route(url => url.pathname === '/api/players' && (url.searchParams.get('q') ?? '') === '', route => failInitial
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Roster unavailable' } }) })
      : route.continue());

    await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
    const main = page.getByRole('main');
    await expect(main.getByRole('alert')).toContainText('Roster unavailable');
    await expect(main.getByRole('heading', { name: 'No saved players', exact: true })).toHaveCount(0);
    failInitial = false;
    await main.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(main.getByRole('alert')).toHaveCount(0);
    await expect(page.getByTestId(`roster-player-${alpha.id}`)).toBeVisible();
    await expect(page.getByTestId(`roster-player-${beta.id}`)).toBeVisible();

    let alphaRequested = false;
    let alphaAborted = false;
    let releaseAlpha!: () => void;
    const allowAlpha = new Promise<void>(resolve => { releaseAlpha = resolve; });
    const alphaDone = new Promise<void>(resolve => {
      page.on('requestfailed', request => {
        if (request.url().includes('/api/players?q=Alpha')) { alphaAborted = true; resolve(); }
      });
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.route(url => url.pathname === '/api/players' && url.searchParams.get('q') === 'Alpha', async route => {
      alphaRequested = true;
      await allowAlpha;
      try { await route.continue(); } catch {}
    });

    const find = page.getByLabel('Find a player', { exact: true });
    await typeInput(find, 'Alpha');
    await expect(page.getByTestId(`roster-player-${alpha.id}`)).toBeVisible();
    await expect(page.getByTestId(`roster-player-${beta.id}`)).toHaveCount(0);
    await expect.poll(() => alphaRequested).toBe(true);

    await typeInput(find, 'Beta');
    await expect(page.getByTestId(`roster-player-${beta.id}`)).toBeVisible();
    await expect(page.getByTestId(`roster-player-${alpha.id}`)).toHaveCount(0);
    await expect.poll(() => alphaAborted).toBe(true);
    releaseAlpha();
    await alphaDone;
    await expect(page.getByTestId(`roster-player-${beta.id}`)).toBeVisible();
    await expect(page.getByTestId(`roster-player-${alpha.id}`)).toHaveCount(0);
    await expect(main.getByRole('alert')).toHaveCount(0);

    let failGhost = true;
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.route(url => url.pathname === '/api/players' && url.searchParams.get('q') === 'Ghost', route => failGhost
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Player search failed' } }) })
      : route.continue());

    await typeInput(find, 'Ghost');
    await expect(main.getByRole('alert')).toContainText('Player search failed');
    await expect(main.getByText('No matching players.', { exact: true })).toHaveCount(0);
    failGhost = false;
    await main.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(main.getByRole('alert')).toHaveCount(0);
    await expect(main.getByText('No matching players.', { exact: true })).toBeVisible();
    await main.getByRole('button', { name: 'Clear search', exact: true }).click();
    await expect(find).toHaveValue('');
    await expect(find).toBeFocused();
    await expect(page.getByTestId(`roster-player-${alpha.id}`)).toBeVisible();
    await expect(page.getByTestId(`roster-player-${beta.id}`)).toBeVisible();
  });
});
