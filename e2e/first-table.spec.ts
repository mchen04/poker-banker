import { randomUUID } from 'node:crypto';
import { test, expect } from './fixtures';
import { addPlayer, call, createAccount, current, menu, money, openSessions, storedDraft, workerReady, workspaceReady } from './helpers';
import { typeInput } from './input';

// Intent (docs/UX.md): confirmed empty history mounts one inline creation form on Table,
// puts Create session in the center only while visible, keeps New session elsewhere non-submitting,
// and preserves follow-on two-step New.
test('creates a first game in one activation on Table, keeps untouched/typed drafts safe across tabs, and preserves follow-on two-step New', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);

  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  const bar = page.getByTestId('session-bottom-bar').getByRole('button');
  const firstTable = page.getByTestId('first-table');

  await expect(firstTable).toHaveCount(1);
  await expect(firstTable.getByRole('heading', { name: 'Start a game', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('totals')).toHaveCount(0);
  await expect(page.getByTestId('activity')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toHaveCount(0);
  await expect(bar).toHaveText('Create session');

  await bar.click();
  await expect(firstTable.getByLabel('Session name', { exact: true })).toBeFocused();
  expect((await call<{ sessions: unknown[] }>(page, '/sessions')).sessions).toHaveLength(0);

  await nav.getByRole('button', { name: 'Players', exact: true }).click();
  await expect(bar).toHaveText('New session');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Confirm sign out', exact: true })).toBeEnabled();
  await expect(page.getByLabel('Discard unsent entries and drafts', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  await bar.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(nav.locator('[aria-pressed="true"]')).toHaveText('Table');
  await expect(firstTable).toBeVisible();
  await expect(bar).toHaveText('Create session');
  expect((await call<{ sessions: unknown[] }>(page, '/sessions')).sessions).toHaveLength(0);

  const sessionsScreen = await openSessions(page, 'players');
  await expect(bar).toHaveText('New session');
  await expect(sessionsScreen.getByRole('button', { name: 'New session', exact: true })).toHaveCount(0);
  await bar.click();
  await expect(firstTable).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await call<{ sessions: unknown[] }>(page, '/sessions')).sessions).toHaveLength(0);

  await typeInput(firstTable.getByLabel('Session name', { exact: true }), 'Friday opening');
  await typeInput(firstTable.getByLabel('Session date', { exact: true }), '2026-11-12');
  await firstTable.getByLabel('Currency', { exact: true }).selectOption('CAD');
  await typeInput(firstTable.getByLabel('Location', { exact: true }), 'Home');
  await firstTable.getByTestId('setup-add-player').click();
  await typeInput(firstTable.getByLabel('New player name', { exact: true }), 'Nora');
  await firstTable.getByRole('button', { name: 'Add to roster', exact: true }).click();

  await nav.getByRole('button', { name: 'Players', exact: true }).click();
  await expect(bar).toHaveText('New session');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByLabel('Discard unsent entries and drafts', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  await bar.click();
  await expect(firstTable).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await call<{ sessions: unknown[] }>(page, '/sessions')).sessions).toHaveLength(0);
  await expect(firstTable.getByLabel('Session name', { exact: true })).toHaveValue('Friday opening');

  await page.reload();
  await workspaceReady(page);
  await expect(firstTable).toBeVisible();
  await expect(firstTable.getByLabel('Session name', { exact: true })).toHaveValue('Friday opening');
  await expect(firstTable.getByLabel('Currency', { exact: true })).toHaveValue('CAD');
  await expect(firstTable.getByLabel('Location', { exact: true })).toHaveValue('Home');
  await expect(firstTable.getByRole('button', { name: 'Nora, new player', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect((await call<{ sessions: unknown[] }>(page, '/sessions')).sessions).toHaveLength(0);

  await bar.click();
  await expect(page.getByRole('heading', { name: 'Friday opening', exact: true })).toBeVisible();
  await expect(firstTable).toHaveCount(0);
  const saved = await current(page);
  expect(saved.session).toMatchObject({ name: 'Friday opening', played_on: '2026-11-12', currency: 'CAD', location: 'Home', started_at: null });
  expect(saved.players.map(player => player.display_name)).toEqual(['Nora']);
  expect(saved.entries).toEqual([]);

  await page.locator('.session-heading').getByRole('button', { name: 'New session', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await expect(dialog).toBeVisible();
  await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Saturday follow-on');
  await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Saturday follow-on', exact: true })).toBeVisible();
  expect((await call<{ sessions: { name: string }[] }>(page, '/sessions')).sessions.map(session => session.name).sort()).toEqual(['Friday opening', 'Saturday follow-on']);
});

test.describe('First-table stale reads, cross-tab changes and recovery guards', () => {
  test.use({ serviceWorkers: 'block' });

  // Intent (docs/UX.md): stale drafts from another tab never submit silently, and
  // another tab creating a session moves Table off first-visit without creating a duplicate.
  test('blocks stale draft submission after another tab edits and follows when another tab creates a game', async ({ page, context }) => {
    const account = await createAccount(page);
    const firstTable = page.getByTestId('first-table');
    const bar = page.getByTestId('session-bottom-bar').getByRole('button', { name: 'Create session', exact: true });
    const key = `${account.banker.id}/new/new-session/`;
    await expect(firstTable).toBeVisible();
    await typeInput(firstTable.getByLabel('Session name', { exact: true }), 'Tab one draft');
    await expect.poll(async () => (await storedDraft<{ name?: string }>(page, key))?.name).toBe('Tab one draft');

    const other = await context.newPage();
    try {
      await other.goto('/');
      await workspaceReady(other);
      const otherForm = other.getByTestId('first-table');
      await expect(otherForm.getByLabel('Session name', { exact: true })).toHaveValue('Tab one draft');
      await typeInput(otherForm.getByLabel('Session name', { exact: true }), 'Tab two edited');
      await expect.poll(async () => (await storedDraft<{ name?: string }>(other, key))?.name).toBe('Tab two edited');

      await bar.click();
      await expect(firstTable.getByLabel('Session name', { exact: true })).toHaveValue('Tab two edited');
      await expect(firstTable.getByRole('alert')).toContainText('edited in another tab');
      expect((await call<{ sessions: unknown[] }>(page, '/sessions')).sessions).toHaveLength(0);

      await other.getByTestId('session-bottom-bar').getByRole('button', { name: 'Create session', exact: true }).click();
      await expect(other.getByRole('heading', { name: 'Tab two edited', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Tab two edited', exact: true })).toBeVisible({ timeout: 10000 });
      await expect(firstTable).toHaveCount(0);
      expect((await call<{ sessions: { name: string }[] }>(page, '/sessions')).sessions.map(session => session.name)).toEqual(['Tab two edited']);
    } finally {
      await other.close();
    }
  });

  // Intent (docs/UX.md): loading failures on active or deleted session reads, and
  // unconfirmed submitted drafts on reload, stay distinct from confirmed empty history.
  test('keeps loading failures and unconfirmed forms distinct from first visit until confirmed empty', async ({ page }) => {
    const account = await createAccount(page);
    const firstTable = page.getByTestId('first-table');
    const bar = page.getByTestId('session-bottom-bar').getByRole('button');
    await expect(firstTable).toBeVisible();

    let failBootstrap = true;
    let failSessions = true;
    let failDeleted = true;
    await page.route('**/api/auth/me*', route => failBootstrap
      ? route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ banker: account.banker }) })
      : route.continue());
    await page.route(url => url.pathname === '/api/sessions', route => failSessions
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Sessions list failed' } }) })
      : route.continue());
    await page.route(url => url.pathname === '/api/sessions/deleted', route => failDeleted
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Deleted sessions check failed' } }) })
      : route.continue());

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Unable to load sessions', exact: true })).toBeVisible();
    await expect(firstTable).toHaveCount(0);
    await expect(bar).toHaveText('New session');

    failSessions = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Unable to load sessions', exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Deleted sessions check failed');
    await expect(firstTable).toHaveCount(0);
    await expect(bar).toHaveText('New session');

    failDeleted = false;
    failBootstrap = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(firstTable).toBeVisible();
    await expect(bar).toHaveText('Create session');
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    let dropCreate = true;
    await page.route('**/api/sessions', async route => {
      if (route.request().method() !== 'POST' || !dropCreate) { await route.continue(); return; }
      dropCreate = false;
      expect((await route.fetch()).status()).toBe(400);
      await route.abort('failed');
    });
    await typeInput(firstTable.getByLabel('Session name', { exact: true }), '   ');
    await typeInput(firstTable.getByLabel('Location', { exact: true }), 'Kept club');
    await bar.click();
    await expect(firstTable.getByRole('button', { name: 'Check saved result', exact: true })).toBeVisible();
    await expect(page.getByTestId('session-bottom-bar').getByRole('button')).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('region', { name: 'Unconfirmed forms', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toBeVisible();
    await expect(firstTable).toHaveCount(0);
    await expect(bar).toHaveText('New session');

    await page.getByRole('button', { name: 'Check saved form: New session', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Unconfirmed forms', exact: true })).toHaveCount(0);
    await expect(firstTable).toBeVisible();
    await expect(firstTable.getByLabel('Location', { exact: true })).toHaveValue('Kept club');
    await expect(bar).toHaveText('Create session');
  });
});

// Intent (docs/UX.md): deleted sessions stay distinct from first visit with Recently deleted
// reachable, and relaunching with existing or deleted sessions never flashes first-table.
test('keeps deleted sessions distinct with Recently deleted reachable and never flashes first visit on relaunch', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  const firstTable = page.getByTestId('first-table');
  const bar = page.getByTestId('session-bottom-bar').getByRole('button');
  await expect(firstTable).toBeVisible();

  await typeInput(firstTable.getByLabel('Session name', { exact: true }), 'Only game');
  await bar.click();
  await expect(page.getByRole('heading', { name: 'Only game', exact: true })).toBeVisible();
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '50');

  await page.addInitScript(() => {
    (window as unknown as { __sawFirstTable?: boolean }).__sawFirstTable = false;
    const check = () => {
      if (document.querySelector('[data-testid="first-table"]')) {
        (window as unknown as { __sawFirstTable?: boolean }).__sawFirstTable = true;
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    check();
  });

  await page.reload();
  await workspaceReady(page);
  await expect(page.getByRole('heading', { name: 'Only game', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __sawFirstTable?: boolean }).__sawFirstTable)).toBe(false);

  await menu(page, 'Delete session');
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toBeVisible();
  await expect(firstTable).toHaveCount(0);
  await expect(bar).toHaveText('New session');
  await expect(page.getByTestId('recently-deleted-sessions')).toBeVisible();

  await page.reload();
  await workspaceReady(page);
  await expect(page.getByRole('heading', { name: 'No active sessions', exact: true })).toBeVisible();
  await expect(firstTable).toHaveCount(0);
  await expect(bar).toHaveText('New session');
  expect(await page.evaluate(() => (window as unknown as { __sawFirstTable?: boolean }).__sawFirstTable)).toBe(false);

  await bar.click();
  await expect(page.getByRole('dialog', { name: 'New session', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const recent = page.getByTestId('recently-deleted-sessions');
  await recent.getByText('Recently deleted (1)', { exact: true }).click();
  await recent.getByRole('button', { name: 'Restore Only game', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Only game', exact: true })).toBeVisible();
  expect((await current(page)).totals.total_in_minor).toBe('5000');
});

// Intent (docs/UX.md): offline startup with no saved copy stays distinct from first visit.
test('keeps offline no-copy distinct from first visit and recovers on reconnect', async ({ page, context }) => {
  await page.setViewportSize({ width: 393, height: 659 });
  await createAccount(page);
  await workerReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  const firstTable = page.getByTestId('first-table');
  const bar = page.getByTestId('session-bottom-bar').getByRole('button');
  await expect(firstTable).toBeVisible();

  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'No saved copy on this device', exact: true })).toBeVisible();
    await expect(firstTable).toHaveCount(0);
    await expect(bar).toHaveText('New session');
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open sessions', exact: true })).toBeVisible();

    await context.setOffline(false);
    await expect(firstTable).toBeVisible({ timeout: 15000 });
    await expect(bar).toHaveText('Create session');
  } finally {
    await context.setOffline(false);
  }
});

// Intent (docs/UX.md): an earlier empty session read resolving after a session is chosen
// cannot revert Table to first visit.
test('ignores a stale empty session read after a session is opened', async ({ page }) => {
  const account = await createAccount(page);
  const created = await call<{ session: { id: string; name: string } }>(page, '/sessions', 'POST', {
    op_id: randomUUID(), name: 'Existing table', played_on: '2026-11-12', currency: 'USD',
  });
  let releaseStale!: () => void;
  const staleGate = new Promise<void>(resolve => { releaseStale = resolve; });
  let intercepted = false;
  await page.route('**/api/auth/me*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'X-PB-Banker-ID': account.banker.id },
    body: JSON.stringify({ banker: account.banker }),
  }));
  await page.route(url => url.pathname === '/api/sessions', async route => {
    if (!intercepted && route.request().method() === 'GET') {
      intercepted = true;
      await staleGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'X-PB-Banker-ID': account.banker.id },
        body: JSON.stringify({ sessions: [], next: null }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await page.goto(`/?session=${created.session.id}`);
    await expect(page.getByRole('heading', { name: 'Existing table', exact: true })).toBeVisible();
    releaseStale();
    await page.waitForTimeout(150);
    await expect(page.getByRole('heading', { name: 'Existing table', exact: true })).toBeVisible();
    await expect(page.getByTestId('first-table')).toHaveCount(0);
  } finally {
    releaseStale?.();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});
