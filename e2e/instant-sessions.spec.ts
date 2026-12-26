import { randomUUID } from 'node:crypto';
import type { Browser, Cookie, Page } from '@playwright/test';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, createAccount, money, newSession, openSessions, password, signIn, signOut, switchSession, workspaceReady } from './helpers';
import { typeInput } from './input';

test.use({ serviceWorkers: 'block' });

async function inspectCacheDbs(page: Page) {
  return page.evaluate(async () => {
    const open = (name: string) => new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const readAll = <T>(db: IDBDatabase, store: string) => new Promise<T[]>((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result as T[]);
      req.onerror = () => reject(req.error);
    });
    const mainDb = await open('poker-banker');
    const mainVersion = mainDb.version;
    const snapshots = await readAll<{ key: string; banker_id: string }>(mainDb, 'snapshots');
    mainDb.close();
    let cacheEntries: { key: string; banker_id: string; resource: string; value: unknown }[] = [];
    try {
      const cacheDb = await open('poker-banker-cache');
      if (cacheDb.objectStoreNames.contains('entries')) {
        cacheEntries = await readAll<{ key: string; banker_id: string; resource: string; value: unknown }>(cacheDb, 'entries');
      }
      cacheDb.close();
    } catch {}
    return { mainVersion, snapshots, cacheEntries };
  });
}

async function revokeRemotely(browser: Browser, origin: string, cookies: Cookie[]) {
  const remote = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
  try {
    await remote.addCookies(cookies);
    const res = await remote.request.post(`${origin}/api/auth/logout`, { headers: { origin, 'content-type': 'application/json' }, data: {} });
    expect(res.status()).toBe(200);
  } finally { await remote.close(); }
}

// Intent: Sessions list, session switching, Add player (open and local search), and New game
// paint saved rows on frame 1 across reloads with zero loading/skeleton flashes and refresh behind them.
test('shows saved Sessions, cached session switch, Add player search, and New game roster on frame 1 across reload', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await createAccount(page);
  const playerIds: string[] = [];
  for (let i = 1; i <= 14; i++) {
    const { player } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: `Player ${String(i).padStart(2, '0')}` });
    playerIds.push(player.id);
  }
  for (let i = 1; i <= 10; i++) {
    const created = await call<SessionState>(page, '/sessions', 'POST', {
      op_id: randomUUID(), name: `Club night ${String(i).padStart(2, '0')}`,
      played_on: `2026-10-${String(10 + i).padStart(2, '0')}`, currency: 'USD', location: 'Clubhouse', game: 'PLO',
    });
    await call(page, `/sessions/${created.session.id}/close`, 'POST', { op_id: randomUUID(), expected_revision: created.revision });
  }
  const thursday = await newSession(page, 'Thursday club');
  await call(page, `/sessions/${thursday.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: playerIds[0] });
  await page.reload();
  await workspaceReady(page);
  await money(page, playerIds[0]!, '100', { method: 'cash' });

  const friday = await newSession(page, 'Friday late');
  await call(page, `/sessions/${friday.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: playerIds[1] });
  await switchSession(page, thursday.session.id, 'table');
  await switchSession(page, friday.session.id, 'table');

  // Reload to verify device-persisted cache hydrates cleanly before user interactions.
  await page.reload();
  await workspaceReady(page);
  await expect(page.getByRole('heading', { name: 'Friday late', exact: true })).toBeVisible();
  await expect.poll(async () => (await inspectCacheDbs(page)).cacheEntries.length).toBeGreaterThanOrEqual(4);

  // Add +200 ms GET latency so any missing cache would visibly flash loading/skeleton states.
  await page.route('**/api/**', async route => {
    if (route.request().method() === 'GET') await new Promise(resolve => setTimeout(resolve, 200));
    await route.continue();
  });

  await page.evaluate(() => {
    const win = window as unknown as { __obs?: { tableSkel: number; rowsSkel: number; searching: number; loadingRoster: number; sessionsCounts: number[]; stop?: () => void }; __resetObs?: () => void };
    const vis = (el: Element | null) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
    win.__resetObs = () => {
      win.__obs?.stop?.();
      const state = { tableSkel: 0, rowsSkel: 0, searching: 0, loadingRoster: 0, sessionsCounts: [] as number[], stop: undefined as (() => void) | undefined };
      const sample = () => {
        if (vis(document.querySelector('[data-testid="table-skeleton"]'))) state.tableSkel++;
        const sessions = document.querySelector('[data-testid="sessions-screen"]');
        if (vis(sessions)) {
          if (vis(sessions!.querySelector('.roster-list.skeleton'))) state.rowsSkel++;
          const n = sessions!.querySelectorAll('[data-testid^="session-tab-"]').length;
          if (n > 0 && state.sessionsCounts.at(-1) !== n) state.sessionsCounts.push(n);
        }
        const dialog = document.querySelector('[role="dialog"]');
        if (vis(dialog)) {
          const text = dialog!.textContent ?? '';
          if (text.includes('Searching players')) state.searching++;
          if (text.includes('Loading saved roster')) state.loadingRoster++;
        }
      };
      const observer = new MutationObserver(sample);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      state.stop = () => observer.disconnect();
      win.__obs = state;
      sample();
    };
    win.__resetObs();
  });
  const resetObs = () => page.evaluate(() => (window as unknown as { __resetObs: () => void }).__resetObs());
  const readObs = () => page.evaluate(() => {
    const o = (window as unknown as { __obs: { tableSkel: number; rowsSkel: number; searching: number; loadingRoster: number; sessionsCounts: number[] } }).__obs;
    return { tableSkel: o.tableSkel, rowsSkel: o.rowsSkel, searching: o.searching, loadingRoster: o.loadingRoster, sessionsCounts: o.sessionsCounts };
  });

  // 1. Sessions list opens with all 12 rows immediately (no 1 -> 12 jump, 0 RowsSkeleton).
  await resetObs();
  await page.getByRole('button', { name: 'Switch session', exact: true }).click();
  await expect(page.getByTestId('sessions-screen').locator('[data-testid^="session-tab-"]')).toHaveCount(12);
  let obs = await readObs();
  expect(obs.rowsSkel).toBe(0);
  expect(obs.sessionsCounts).toEqual([12]);

  // 2. Switching to previously opened Thursday club shows real rows immediately (0 TableSkeleton) and refreshes behind it.
  let sincePollSeen = false;
  page.on('request', req => {
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname === `/api/sessions/${thursday.session.id}` && url.searchParams.has('since')) sincePollSeen = true;
  });
  await resetObs();
  await page.getByTestId('sessions-screen').getByTestId(`session-tab-${thursday.session.id}`).click();
  await expect(page.getByRole('heading', { name: 'Thursday club', exact: true })).toBeVisible();
  await expect(page.getByTestId('totals')).toContainText('$100.00');
  obs = await readObs();
  expect(obs.tableSkel).toBe(0);
  await expect.poll(() => sincePollSeen).toBe(true);

  // 3. Add player opens with all 14 rows immediately (0 Searching players) and filters locally per keystroke.
  await resetObs();
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: 'Add player', exact: true });
  await expect(addDialog.locator('.flat-list li')).toHaveCount(14);
  obs = await readObs();
  expect(obs.searching).toBe(0);

  await resetObs();
  const searchInput = addDialog.getByLabel('Search players', { exact: true });
  await searchInput.fill('Player 05');
  await expect(addDialog.getByRole('button', { name: 'Player 05', exact: true })).toBeVisible();
  await expect(addDialog.getByText('An exact name match already exists.', { exact: false })).toBeVisible();
  await typeInput(searchInput, 'Player 0');
  await expect(addDialog.getByRole('button', { name: 'Player 05', exact: true })).toBeVisible();
  await expect(addDialog.getByRole('button', { name: "Add 'Player 0' as new", exact: true })).toBeEnabled();
  obs = await readObs();
  expect(obs.searching).toBe(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // 4. New session opens with 12 preview pills, Show all (14), and past suggestions immediately (0 Loading saved roster).
  await resetObs();
  await page.locator('.session-heading').getByRole('button', { name: 'New session', exact: true }).click();
  const newDialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await expect(newDialog.locator('[data-testid^="setup-roster-"]')).toHaveCount(12);
  await expect(newDialog.getByRole('button', { name: 'Show all (14)', exact: true })).toBeVisible();
  await expect(newDialog.locator('#past-locations option').filter({ hasText: 'Clubhouse' })).toHaveCount(1);
  obs = await readObs();
  expect(obs.loadingRoster).toBe(0);
});

// Intent: Sessions, Add player, and New game refresh on focus after a second-device edit,
// and an older in-flight GET response never overwrites a newer local session creation.
test('refreshes Sessions, Add player, and New game on focus after second-device edits and ignores stale responses', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Initial table');
  await call(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Maya' });

  // Focus refresh while Sessions is open.
  const sessions = await openSessions(page, 'table');
  await expect(sessions.locator('[data-testid^="session-tab-"]')).toHaveCount(1);
  await call(page, '/sessions', 'POST', { op_id: randomUUID(), name: 'Second-device table', played_on: '2026-12-25', currency: 'USD' });
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
  await expect(sessions.getByRole('button', { name: /Second-device table/ })).toBeVisible();
  await sessions.getByRole('button', { name: 'Back to table', exact: true }).click();

  // Focus refresh while Add player is open.
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: 'Add player', exact: true });
  await expect(addDialog.getByRole('button', { name: 'Maya', exact: true })).toBeVisible();
  await call(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'AA Second Device Add' });
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
  await expect(addDialog.getByRole('button', { name: 'AA Second Device Add', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // Focus refresh while New session is open.
  await page.locator('.session-heading').getByRole('button', { name: 'New session', exact: true }).click();
  const newDialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await expect(newDialog.getByRole('button', { name: 'Maya', exact: true })).toBeVisible();
  await call(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'AA Second Device Roster' });
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
  await expect(newDialog.getByRole('button', { name: 'AA Second Device Roster', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // Stale prefetch GET /api/sessions?q= started before creating a newer local session must not wipe the newer session.
  let holdStale = true;
  let releaseStale!: () => void;
  const staleGate = new Promise<void>(resolve => { releaseStale = resolve; });
  let staleHeld = false;
  await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('q') === '' && !url.searchParams.has('before'), async route => {
    if (holdStale && route.request().method() === 'GET') {
      holdStale = false;
      const response = await route.fetch();
      staleHeld = true;
      await staleGate;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.reload();
  await workspaceReady(page);
  await expect.poll(() => staleHeld).toBe(true);
  await page.locator('.session-heading').getByRole('button', { name: 'New session', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await typeInput(createDialog.getByLabel('Session name', { exact: true }), 'Local newer table');
  await createDialog.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Local newer table', exact: true })).toBeVisible();
  const staleResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/sessions' && url.searchParams.get('q') === '' && !url.searchParams.has('before') && response.request().method() === 'GET';
  });
  releaseStale();
  await staleResponse;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const cachedSessions = (await inspectCacheDbs(page)).cacheEntries.find(entry => entry.resource === 'sessions')?.value as { sessions: Array<{ name: string }> } | undefined;
  expect(cachedSessions?.sessions.some(session => session.name === 'Local newer table')).toBe(true);
  await openSessions(page, 'table');
  await expect(sessions.getByRole('button', { name: /Local newer table/ })).toBeVisible();
});

// Intent: saved caches stay separate per banker, keep poker-banker at IDB v2,
// and clear on explicit sign-out and cold 401 session revocation.
test('keeps saved caches separate per banker and clears them on sign-out and 401 revocation', async ({ page, context, browser }) => {
  const bankerA = await createAccount(page);
  await newSession(page, 'Banker A Private Table');
  await call(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Banker A Secret Player' });
  await page.reload();
  await workspaceReady(page);
  await expect.poll(async () => (await inspectCacheDbs(page)).cacheEntries.filter(e => e.banker_id === bankerA.banker.id).length).toBeGreaterThanOrEqual(4);
  expect((await inspectCacheDbs(page)).mainVersion).toBe(2);

  // Explicit sign-out wipes Banker A cache and snapshots; Banker B sees nothing from Banker A.
  await signOut(page);
  const afterSignOut = await inspectCacheDbs(page);
  expect(afterSignOut.cacheEntries.filter(e => e.banker_id === bankerA.banker.id)).toEqual([]);
  expect(afterSignOut.snapshots.filter(s => s.banker_id === bankerA.banker.id)).toEqual([]);

  const bankerB = await createAccount(page);
  await newSession(page, 'Banker B Clean Table');
  const bSessions = await openSessions(page, 'table');
  await expect(bSessions.getByText('Banker A Private Table')).toHaveCount(0);
  await bSessions.getByRole('button', { name: 'Back to table', exact: true }).click();
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await expect(page.getByRole('dialog').getByText('Banker A Secret Player')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await signOut(page);
  expect(bankerB.banker.id).not.toBe(bankerA.banker.id);

  // Cold 401 revocation wipes Banker A's persisted read cache and snapshots too.
  await signIn(page, bankerA.username, password);
  await expect(page.getByRole('heading', { name: 'Banker A Private Table', exact: true })).toBeVisible();
  await expect.poll(async () => (await inspectCacheDbs(page)).cacheEntries.filter(e => e.banker_id === bankerA.banker.id).length).toBeGreaterThanOrEqual(4);

  const origin = new URL(page.url()).origin;
  const cookies = await context.cookies();
  await page.close();
  await revokeRemotely(browser, origin, cookies);

  const coldPage = await context.newPage();
  await coldPage.goto('/');
  await expect(coldPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
  const after401 = await inspectCacheDbs(coldPage);
  expect(after401.cacheEntries.filter(e => e.banker_id === bankerA.banker.id)).toEqual([]);
  expect(after401.snapshots.filter(s => s.banker_id === bankerA.banker.id)).toEqual([]);
});
