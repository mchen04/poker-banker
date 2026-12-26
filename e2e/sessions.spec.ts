import { randomUUID } from 'node:crypto';
import type { Locator } from '@playwright/test';
import { test, expect } from './fixtures';
import { addPlayer, call, closeSession, createAccount, current, keepMoneyDraft, menu, money, newSession, openMoney, openSessions, switchSession, workerReady, workspaceReady } from './helpers';
import { typeInput } from './input';
import type { SessionState } from '../src/domain/session';

test('switching from Table and Players takes two taps, keeps same-day games, drafts, New and Back return', async ({ page }, info) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  const early = await newSession(page, 'Friday early');
  const maya = await addPlayer(page, 'Maya');
  await openMoney(page, maya.id);
  await typeInput(page.getByTestId('money-amount'), '15.');
  await keepMoneyDraft(page);

  const late = await newSession(page, 'Friday late');
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await typeInput(page.getByLabel('Search players', { exact: true }), 'Maya');
  await page.getByRole('dialog').getByRole('button', { name: 'Maya', exact: true }).click();
  await openMoney(page, maya.id);
  await typeInput(page.getByTestId('money-amount'), '42.');
  await keepMoneyDraft(page);
  for (const name of ['Leo', 'June', 'Theo', 'Bea', 'Sam', 'Lia', 'Ben', 'Alex', 'Riley', 'Noah', 'Rose']) {
    await call(page, `/sessions/${late.session.id}/players`, 'POST', { op_id: randomUUID(), new_player_name: name });
  }
  await page.reload();
  await workspaceReady(page);
  await expect(page.locator('.player-card')).toHaveCount(12);

  async function countTaps(run: (tap: (control: Locator) => Promise<void>) => Promise<void>) {
    const controls: string[] = [];
    await run(async control => {
      controls.push(await control.getAttribute('aria-label') ?? (await control.innerText()).trim());
      await control.click();
    });
    return controls;
  }

  // Use the fixed bottom bar to leave a scrolled Table without Playwright scrolling the header back into view.
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await page.evaluate(() => scrollTo(0, 180));
  await nav.getByRole('button', { name: 'Players', exact: true }).click();
  await expect(page.locator('.page-heading').getByRole('button', { name: 'Sessions', exact: true })).toHaveCount(0);
  await nav.getByRole('button', { name: 'Sessions', exact: true }).click();
  const sessions = page.getByTestId('sessions-screen');
  await expect(sessions).toBeVisible();
  await nav.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(sessions).toBeHidden();
  expect(await page.evaluate(() => scrollY)).toBe(180);

  await page.getByRole('button', { name: 'Switch session', exact: true }).click();
  await expect(sessions).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(sessions.getByRole('button', { name: 'New session', exact: true })).toHaveCount(1);
  const pinned = sessions.getByRole('region', { name: 'Current and open sessions', exact: true });
  await expect(pinned.getByTestId(`session-tab-${late.session.id}`)).toHaveAttribute('aria-current', 'true');
  await expect(pinned.getByTestId(`session-tab-${late.session.id}`)).toContainText('Current');
  await expect(pinned.getByTestId(`session-tab-${early.session.id}`)).toBeVisible();
  await sessions.getByRole('button', { name: 'Back to table', exact: true }).click();
  await expect(sessions).toBeHidden();
  expect((await current(page)).session.id).toBe(late.session.id);

  const fromTable = await countTaps(async tap => {
    await tap(page.getByRole('button', { name: 'Switch session', exact: true }));
    await tap(sessions.getByTestId(`session-tab-${early.session.id}`));
  });
  expect(fromTable).toHaveLength(2);
  await expect(page.getByRole('heading', { name: 'Friday early', exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('session')).toBe(early.session.id);
  await openMoney(page, maya.id);
  await expect(page.getByTestId('money-amount')).toHaveValue('15.');
  await keepMoneyDraft(page);

  await nav.getByRole('button', { name: 'Players', exact: true }).click();
  const findPlayer = page.getByLabel('Find a player', { exact: true });
  await typeInput(findPlayer, 'Maya');
  await expect(page.getByTestId(`roster-player-${maya.id}`)).toBeVisible();
  await nav.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(sessions).toBeVisible();
  await typeInput(sessions.getByLabel('Search sessions', { exact: true }), 'Friday');
  await sessions.getByRole('button', { name: 'Back to players', exact: true }).click();
  await expect(findPlayer).toHaveValue('Maya');

  const fromPlayers = await countTaps(async tap => {
    await tap(nav.getByRole('button', { name: 'Sessions', exact: true }));
    await expect(sessions.getByLabel('Search sessions', { exact: true })).toHaveValue('Friday');
    await tap(sessions.getByTestId(`session-tab-${late.session.id}`));
  });
  expect(fromPlayers).toHaveLength(2);
  await expect(page.getByRole('heading', { name: 'Friday late', exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('session')).toBe(late.session.id);
  await openMoney(page, maya.id);
  await expect(page.getByTestId('money-amount')).toHaveValue('42.');
  await keepMoneyDraft(page);

  await openSessions(page, 'table');
  await expect(sessions.getByLabel('Search sessions', { exact: true })).toHaveValue('');
  await sessions.getByRole('button', { name: 'New session', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'New session', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sessions).toBeVisible();
  await sessions.getByRole('button', { name: 'Back to table', exact: true }).click();

  await switchSession(page, early.session.id, 'table');
  await closeSession(page);
  await openSessions(page, 'table');
  await expect(page.getByRole('button', { name: 'New session', exact: true })).toHaveCount(1);
  await info.attach('switch-taps', { body: JSON.stringify({ fromTable, fromPlayers }), contentType: 'application/json' });
});

test('supports paging, old open games, Clear search, confirmed empty state and Recently deleted restore', async ({ page }) => {
  await createAccount(page);
  const currentGame = await newSession(page, 'Current table');
  const sam = await addPlayer(page, 'Sam');
  await money(page, sam.id, '60');
  const oldOpen = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Old open game', played_on: '2024-01-01', currency: 'USD' });
  const closedIds: string[] = [];
  for (let index = 0; index < 31; index++) {
    const created = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: `Closed match ${index}`, played_on: `2025-${String(1 + (index % 12)).padStart(2, '0')}-02`, currency: 'USD' });
    await call(page, `/sessions/${created.session.id}/close`, 'POST', { op_id: randomUUID(), expected_revision: created.revision });
    closedIds.push(created.session.id);
  }
  const sessions = await openSessions(page, 'table');
  const pinned = sessions.getByRole('region', { name: 'Current and open sessions', exact: true });
  await expect(pinned.getByTestId(`session-tab-${currentGame.session.id}`)).toHaveAttribute('aria-current', 'true');
  await expect(pinned.getByTestId(`session-tab-${oldOpen.session.id}`)).toBeVisible();
  await expect(sessions.getByRole('heading', { name: 'December 2025', exact: true })).toBeVisible();
  await expect(sessions.getByRole('button', { name: 'Load more sessions', exact: true })).toBeVisible();
  await sessions.getByRole('button', { name: 'Load more sessions', exact: true }).click();
  await expect(sessions.getByRole('button', { name: 'Load more sessions', exact: true })).toHaveCount(0);
  await expect(sessions.locator('[data-testid^="session-tab-"]')).toHaveCount(33);
  await expect(sessions.getByTestId(`session-tab-${closedIds[11]}`)).toBeVisible();
  await expect(sessions.getByTestId(`session-tab-${closedIds[23]}`)).toBeVisible();

  const search = sessions.getByLabel('Search sessions', { exact: true });
  await typeInput(search, 'NoMatchingPokerGame');
  await expect(sessions.getByText('No matching sessions.', { exact: true })).toBeVisible();
  await sessions.getByRole('button', { name: 'Clear search', exact: true }).click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(pinned.getByTestId(`session-tab-${currentGame.session.id}`)).toBeVisible();

  for (const id of [oldOpen.session.id, ...closedIds]) {
    await call(page, `/sessions/${id}/delete`, 'POST', { op_id: randomUUID() });
  }
  await sessions.getByRole('button', { name: 'Back to table', exact: true }).click();
  await menu(page, 'Delete session');
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toBeVisible();

  const emptySessions = await openSessions(page, 'players');
  await expect(emptySessions.getByRole('heading', { name: 'No sessions yet', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New session', exact: true })).toHaveCount(1);
  const recent = emptySessions.getByTestId('recently-deleted-sessions');
  await recent.getByText('Recently deleted', { exact: true }).click();
  await recent.getByRole('button', { name: 'Restore Current table', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Current table', exact: true })).toBeVisible();
  expect((await current(page)).totals.total_in_minor).toBe('6000');

  const afterRestore = await openSessions(page, 'table');
  const afterRecent = afterRestore.getByTestId('recently-deleted-sessions');
  await afterRecent.getByText('Recently deleted', { exact: true }).click();
  await expect(afterRecent.getByRole('button', { name: /^Restore / }).first()).toBeEnabled();
});

test('offline Sessions keeps saved device choices, Clear search and an explicit empty-cache state', async ({ page, context }) => {
  await createAccount(page);
  await workerReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await context.setOffline(true);
  try {
    const emptyOffline = await openSessions(page, 'players');
    await expect(emptyOffline.getByRole('status')).toContainText('Offline');
    await expect(emptyOffline.getByRole('heading', { name: 'No saved sessions on this device', exact: true })).toBeVisible();
    await expect(emptyOffline.getByRole('heading', { name: 'No sessions yet', exact: true })).toHaveCount(0);
    await emptyOffline.getByRole('button', { name: 'Back to players', exact: true }).click();
  } finally { await context.setOffline(false); }

  const first = await newSession(page, 'Offline Monday');
  const second = await newSession(page, 'Offline Friday');
  const maya = await addPlayer(page, 'Maya');
  await openMoney(page, maya.id);
  await typeInput(page.getByTestId('money-amount'), '88.');
  await keepMoneyDraft(page);
  await switchSession(page, first.session.id, 'table');
  await expect(page.getByRole('heading', { name: 'Offline Monday', exact: true })).toBeVisible();

  await context.setOffline(true);
  try {
    const offline = await openSessions(page, 'players');
    await expect(offline.getByRole('status')).toContainText('Offline');
    await expect(offline.getByTestId(`session-tab-${second.session.id}`)).toBeVisible();
    await typeInput(offline.getByLabel('Search sessions', { exact: true }), 'MissingOffline');
    await expect(offline.getByText('No matching sessions.', { exact: true })).toBeVisible();
    await offline.getByRole('button', { name: 'Clear search', exact: true }).click();
    await offline.getByTestId(`session-tab-${second.session.id}`).click();
    await expect(page.getByRole('heading', { name: 'Offline Friday', exact: true })).toBeVisible();
    await openMoney(page, maya.id);
    await expect(page.getByTestId('money-amount')).toHaveValue('88.');
    await keepMoneyDraft(page);
  } finally { await context.setOffline(false); }
});

test.describe('routed failure, retry and rapid out-of-order search reads', () => {
  test.use({ serviceWorkers: 'block' });

  test('shows Retry on initial and Load more failures without misreporting empty, and discards out-of-order reads', async ({ page }) => {
    const account = await createAccount(page);
    await newSession(page, 'Alpha game');
    const beta = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Beta game', played_on: '2026-11-09', currency: 'USD' });
    await call(page, `/sessions/${beta.session.id}/close`, 'POST', { op_id: randomUUID(), expected_revision: beta.revision });
    for (let index = 0; index < 31; index++) {
      const created = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: `Gamma game ${index}`, played_on: '2026-11-08', currency: 'USD' });
      await call(page, `/sessions/${created.session.id}/close`, 'POST', { op_id: randomUUID(), expected_revision: created.revision });
    }

    let failInitial = true;
    await page.route(url => url.pathname === '/api/sessions' && !url.searchParams.has('before'), route => failInitial
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'History temporarily unavailable' } }) })
      : route.continue());
    const sessions = await openSessions(page, 'table');
    await expect(sessions.getByRole('alert')).toContainText('History temporarily unavailable');
    await expect(sessions.getByRole('heading', { name: 'No sessions yet', exact: true })).toHaveCount(0);
    failInitial = false;
    await sessions.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(sessions.getByRole('alert')).toHaveCount(0);
    await expect(sessions.getByTestId(`session-tab-${beta.session.id}`)).toBeVisible();

    let failMore = true;
    await page.route(url => url.pathname === '/api/sessions' && url.searchParams.has('before'), route => failMore
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Could not fetch next page' } }) })
      : route.continue());
    await sessions.getByRole('button', { name: 'Load more sessions', exact: true }).click();
    await expect(sessions.getByRole('alert')).toContainText('Could not fetch next page');
    failMore = false;
    await sessions.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(sessions.getByRole('alert')).toHaveCount(0);
    await expect(sessions.getByRole('button', { name: 'Load more sessions', exact: true })).toHaveCount(0);
    await expect(sessions.locator('[data-testid^="session-tab-"]')).toHaveCount(33);

    let alphaRequested = false;
    let alphaAborted = false;
    let releaseAlpha!: () => void;
    const allowAlpha = new Promise<void>(resolve => { releaseAlpha = resolve; });
    const alphaFinished = new Promise<void>(resolve => {
      page.on('requestfailed', request => {
        if (request.url().includes('/api/sessions?q=Alpha')) { alphaAborted = true; resolve(); }
      });
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('q') === 'Alpha', async route => {
      alphaRequested = true;
      await allowAlpha;
      try { await route.continue(); } catch {}
    });
    const search = sessions.getByLabel('Search sessions', { exact: true });
    await search.fill('Alpha');
    await expect.poll(() => alphaRequested).toBe(true);
    await search.fill('Beta');
    await expect(sessions.getByTestId(`session-tab-${beta.session.id}`)).toBeVisible();
    await expect(sessions.getByRole('button', { name: /Alpha game/ })).toHaveCount(0);
    await expect.poll(() => alphaAborted).toBe(true);
    releaseAlpha();
    await alphaFinished;
    await expect(sessions.getByTestId(`session-tab-${beta.session.id}`)).toBeVisible();
    await expect(sessions.getByRole('button', { name: /Alpha game/ })).toHaveCount(0);
    await expect(sessions.getByRole('alert')).toHaveCount(0);
  });
});
