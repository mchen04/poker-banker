import { randomUUID } from 'node:crypto';
import type { Browser, Cookie, Page } from '@playwright/test';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, createAccount, fixtureSession, newSession, password, signIn, signOut, switchSession, workerReady, workspaceReady } from './helpers';
import { typeInput } from './input';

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

test.describe('Instant Players and Player Report cache, rename, focus refresh, and hidden-Table poll pause', () => {
  test.use({ serviceWorkers: 'block' });

  // Intent: Players and Player Report paint from the shared banker cache on repeat visits across reloads
  // with zero skeleton flashes, and player renames appear on Table and cached sessions immediately.
  test('serves Players and Player Report from the shared cache on repeat visits and shows renames on Table immediately', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    const account = await createAccount(page);
    const playerIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const { player } = await call<{ player: { id: string } }>(page, '/players', 'POST', {
        op_id: randomUUID(), display_name: `Player ${String(i).padStart(2, '0')}`,
      });
      playerIds.push(player.id);
    }
    const p1 = playerIds[0]!;
    await fixtureSession(page, p1, { name: 'Friday night', day: '2026-11-06', result: '6000', hours: 2, blind: '200', location: 'Home', game: 'NLH' });
    const earlier = await newSession(page, 'Thursday table');
    await call(page, `/sessions/${earlier.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: p1 });
    const live = await newSession(page, 'Saturday table');
    await call(page, `/sessions/${live.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: p1 });
    await call(page, `/sessions/${live.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: p1, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: null,
    });
    await switchSession(page, earlier.session.id, 'table');
    await switchSession(page, live.session.id, 'table');

    const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByTestId(`roster-player-${p1}`)).toBeVisible();
    await page.getByTestId(`roster-player-${p1}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('heading', { name: 'Overall · USD', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await nav.getByRole('button', { name: 'Table', exact: true }).click();

    await page.reload();
    await workspaceReady(page);
    await expect.poll(async () => {
      const db = await inspectCacheDbs(page);
      const keys = new Set(db.cacheEntries.filter(e => e.banker_id === account.banker.id).map(e => e.resource));
      return db.mainVersion === 2 && keys.has('players-roster') && keys.has(`player-report:${p1}`);
    }).toBe(true);

    // Delay GET /api/players* so any uncached render visibly exposes RowsSkeleton before the server replies.
    await page.route(url => url.pathname.startsWith('/api/players'), async route => {
      if (route.request().method() === 'GET') await new Promise(resolve => setTimeout(resolve, 250));
      await route.continue();
    });

    await page.evaluate(() => {
      const win = window as unknown as { __obs?: { playersSkel: number; reportSkel: number; stop?: () => void }; __resetObs?: () => void };
      const vis = (el: Element | null) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none';
      win.__resetObs = () => {
        win.__obs?.stop?.();
        const state = { playersSkel: 0, reportSkel: 0, stop: undefined as (() => void) | undefined };
        const sample = () => {
          if (vis(document.querySelector('[data-testid="players-screen"] .roster-list.skeleton'))) state.playersSkel++;
          if (vis(document.querySelector('.player-report .roster-list.skeleton'))) state.reportSkel++;
        };
        const observer = new MutationObserver(sample);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
        state.stop = () => observer.disconnect();
        win.__obs = state;
        sample();
      };
      win.__resetObs();
    });
    const resetObs = () => page.evaluate(() => (window as unknown as { __resetObs: () => void }).__resetObs());
    const readObs = () => page.evaluate(() => {
      const o = (window as unknown as { __obs: { playersSkel: number; reportSkel: number } }).__obs;
      return { playersSkel: o.playersSkel, reportSkel: o.reportSkel };
    });

    await resetObs();
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.locator('[data-testid="players-screen"] .roster-list:not(.skeleton) .roster-row')).toHaveCount(6);
    expect((await readObs()).playersSkel).toBe(0);

    await resetObs();
    await page.getByTestId(`roster-player-${p1}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('region', { name: 'Player totals', exact: true })).toContainText('+$60.00');
    await expect(page.getByRole('button', { name: 'Rename player', exact: true })).toBeEnabled();
    expect((await readObs()).reportSkel).toBe(0);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.getByRole('button', { name: 'Rename player', exact: true }).click();
    await typeInput(page.getByLabel('Player name', { exact: true }), 'Player 01 Renamed');
    await page.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Player 01 Renamed', exact: true })).toBeVisible();

    let tableSincePollSeen = false;
    await page.route(url => url.pathname === `/api/sessions/${live.session.id}`, async route => {
      if (route.request().method() === 'GET') {
        if (new URL(route.request().url()).searchParams.has('since')) tableSincePollSeen = true;
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      await route.continue();
    });

    await page.evaluate(pid => {
      const win = window as unknown as { __names?: string[]; __stopNames?: () => void };
      const log: string[] = [];
      const sample = () => {
        const card = document.querySelector(`[data-testid="player-${pid}"]`);
        if (card && card.getClientRects().length > 0) {
          const first = (card.textContent ?? '').trim();
          if (log.at(-1) !== first) log.push(first);
        }
      };
      const observer = new MutationObserver(sample);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      win.__names = log;
      win.__stopNames = () => observer.disconnect();
    }, p1);

    await nav.getByRole('button', { name: 'Table', exact: true }).click();
    await expect(page.getByTestId(`player-${p1}`)).toContainText('Player 01 Renamed');
    await expect(page.getByTestId('activity')).toContainText('Player 01 Renamed');
    const seenNames = await page.evaluate(() => {
      const win = window as unknown as { __names?: string[]; __stopNames?: () => void };
      win.__stopNames?.();
      return win.__names ?? [];
    });
    expect(seenNames.length).toBeGreaterThan(0);
    expect(seenNames.every(text => text.includes('Player 01 Renamed'))).toBe(true);
    await expect.poll(() => tableSincePollSeen).toBe(true);

    await page.route(url => url.pathname === `/api/sessions/${earlier.session.id}`, async route => {
      if (route.request().method() === 'GET') await new Promise(resolve => setTimeout(resolve, 400));
      await route.continue();
    });
    await switchSession(page, earlier.session.id, 'table');
    await expect(page.getByTestId(`player-${p1}`)).toContainText('Player 01 Renamed');
  });

  // Intent: Players and Player Report refresh on focus after second-device edits,
  // while the hidden Table stops polling /api/sessions/:id on Players and resumes immediately on return.
  test('refreshes Players and Player Report on focus after second-device edits and pauses hidden Table polling on Players', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    const live = await newSession(page, 'Live table');
    const { player: p1 } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Maya' });
    await call(page, `/sessions/${live.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: p1.id });
    await call(page, `/sessions/${live.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: p1.id, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: null,
    });
    await page.reload();
    await workspaceReady(page);
    await expect(page.getByTestId(`player-${p1.id}`)).toContainText('$100.00');

    const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByTestId(`roster-player-${p1.id}`)).toContainText('Owes bank $100.00');

    // Wait past two 2-second Table poll intervals while Players stays open to confirm hidden polling is paused.
    const hiddenSessionGets: string[] = [];
    const onReq = (req: { method: () => string; url: () => string }) => {
      const url = new URL(req.url());
      if (req.method() === 'GET' && url.pathname === `/api/sessions/${live.session.id}`) hiddenSessionGets.push(url.pathname + url.search);
    };
    page.on('request', onReq);
    await page.waitForTimeout(4500);

    await call(page, `/sessions/${live.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: p1.id, kind: 'buy_in', amount_minor: '33300', paid_now: false, occurred_at: null,
    });
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.getByTestId(`roster-player-${p1.id}`)).toContainText('Owes bank $433.00');

    await page.getByTestId(`roster-player-${p1.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('region', { name: 'Player totals', exact: true })).toContainText('Owes bank $433.00');
    await call(page, `/sessions/${live.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: p1.id, kind: 'buy_in', amount_minor: '11100', paid_now: false, occurred_at: null,
    });
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.getByRole('region', { name: 'Player totals', exact: true })).toContainText('Owes bank $544.00');
    expect(hiddenSessionGets).toEqual([]);
    page.off('request', onReq);

    let resumePollSeen = false;
    page.on('request', req => {
      const url = new URL(req.url());
      if (req.method() === 'GET' && url.pathname === `/api/sessions/${live.session.id}` && url.searchParams.has('since')) resumePollSeen = true;
    });
    await nav.getByRole('button', { name: 'Table', exact: true }).click();
    await expect.poll(() => resumePollSeen).toBe(true);
    await expect(page.getByTestId(`player-${p1.id}`)).toContainText('$544.00');
  });

  // Intent: Players and Player Report cache entries stay isolated per banker and clear on sign-out and 401 revocation.
  test('keeps cached Players and Player Report isolated per banker and clears them on sign-out and 401 revocation', async ({ page, context, browser }) => {
    const bankerA = await createAccount(page);
    await newSession(page, 'Banker A Table');
    const { player: secretPlayer } = await call<{ player: { id: string } }>(page, '/players', 'POST', {
      op_id: randomUUID(), display_name: 'Secret Roster Player',
    });
    const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByTestId(`roster-player-${secretPlayer.id}`)).toBeVisible();
    await page.getByTestId(`roster-player-${secretPlayer.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await expect.poll(async () => {
      const keys = (await inspectCacheDbs(page)).cacheEntries.filter(e => e.banker_id === bankerA.banker.id).map(e => e.resource);
      return keys.includes('players-roster') && keys.includes(`player-report:${secretPlayer.id}`);
    }).toBe(true);

    await signOut(page);
    const afterSignOut = await inspectCacheDbs(page);
    expect(afterSignOut.cacheEntries.filter(e => e.banker_id === bankerA.banker.id)).toEqual([]);

    await createAccount(page);
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByText('Secret Roster Player')).toHaveCount(0);
    await signOut(page);

    await signIn(page, bankerA.username, password);
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByTestId(`roster-player-${secretPlayer.id}`)).toBeVisible();
    await page.getByTestId(`roster-player-${secretPlayer.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect.poll(async () => {
      const keys = (await inspectCacheDbs(page)).cacheEntries.filter(e => e.banker_id === bankerA.banker.id).map(e => e.resource);
      return keys.includes('players-roster') && keys.includes(`player-report:${secretPlayer.id}`);
    }).toBe(true);

    const origin = new URL(page.url()).origin;
    const cookies = await context.cookies();
    await page.close();
    await revokeRemotely(browser, origin, cookies);

    const coldPage = await context.newPage();
    await coldPage.goto('/');
    await expect(coldPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    const after401 = await inspectCacheDbs(coldPage);
    expect(after401.cacheEntries.filter(e => e.banker_id === bankerA.banker.id)).toEqual([]);
  });
});

// Intent: With an active Service Worker, offline Players serves prefetched/saved rows with local search
// and no error alert, offline cached Player Report renders saved metrics, and uncached reports fall back cleanly.
test('serves Players and cached Player Report offline after reload with local search and clean uncached fallback', async ({ page, context }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const account = await createAccount(page);
  const { player: maya } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Maya' });
  const { player: leo } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Leo' });
  await fixtureSession(page, maya.id, { name: 'Friday night', day: '2026-11-06', result: '5000', hours: 2, blind: '200', location: 'Home', game: 'NLH' });
  const live = await newSession(page, 'Saturday live');
  await call(page, `/sessions/${live.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya.id });
  await call(page, `/sessions/${live.session.id}/entries`, 'POST', {
    op_id: randomUUID(), player_id: maya.id, kind: 'buy_in', amount_minor: '8000', paid_now: false, occurred_at: null,
  });

  // Stay on Table before going offline so this proves offline Players works from idle prefetch alone.
  await page.reload();
  await workspaceReady(page);
  await workerReady(page);
  await page.reload();
  await workspaceReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await expect.poll(async () =>
    (await inspectCacheDbs(page)).cacheEntries.some(e => e.banker_id === account.banker.id && e.resource === 'players-roster'),
  ).toBe(true);

  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });

  await context.setOffline(true);
  try {
    await page.reload();
    await expect(page.locator('.offline-banner')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Saturday live', exact: true })).toBeVisible();

    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    const playersScreen = page.getByTestId('players-screen');
    await expect(playersScreen.getByText('Offline · saved players on this device', { exact: true })).toBeVisible();
    await expect(playersScreen.getByTestId(`roster-player-${maya.id}`)).toContainText('Owes bank $80.00');
    await expect(playersScreen.getByTestId(`roster-player-${leo.id}`)).toBeVisible();
    await expect(playersScreen.getByRole('alert')).toHaveCount(0);

    const find = playersScreen.getByLabel('Find a player', { exact: true });
    await typeInput(find, 'Maya');
    await expect(playersScreen.getByTestId(`roster-player-${maya.id}`)).toBeVisible();
    await expect(playersScreen.getByTestId(`roster-player-${leo.id}`)).toHaveCount(0);
    await typeInput(find, 'Ghost');
    await expect(playersScreen.getByText('No matching players.', { exact: true })).toBeVisible();
    await playersScreen.getByRole('button', { name: 'Clear search', exact: true }).click();
    await expect(playersScreen.getByTestId(`roster-player-${leo.id}`)).toBeVisible();

    await playersScreen.getByTestId(`roster-player-${leo.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('heading', { name: 'No saved copy on this device', exact: true })).toBeVisible();
    await expect(page.locator('.player-report [role="alert"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to players', exact: true }).click();

    await context.setOffline(false);
    await playersScreen.getByTestId(`roster-player-${maya.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('region', { name: 'Player totals', exact: true })).toContainText('+$50.00');
    await page.getByRole('button', { name: 'Back to players', exact: true }).click();
    await nav.getByRole('button', { name: 'Table', exact: true }).click();
    await expect.poll(async () =>
      (await inspectCacheDbs(page)).cacheEntries.some(e => e.banker_id === account.banker.id && e.resource === `player-report:${maya.id}`),
    ).toBe(true);

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('.offline-banner')).toBeVisible();
    await nav.getByRole('button', { name: 'Players', exact: true }).click();
    await page.getByTestId(`roster-player-${maya.id}`).click();
    await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('.player-report').getByText('Offline · saved report on this device', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Player totals', exact: true })).toContainText('+$50.00');
    await expect(page.getByRole('region', { name: 'Player totals', exact: true })).toContainText('Owes bank $80.00');
    await expect(page.locator('.player-report [role="alert"]')).toHaveCount(0);
  } finally {
    await context.setOffline(false);
  }
});
