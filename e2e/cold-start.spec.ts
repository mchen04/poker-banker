import { randomUUID } from 'node:crypto';
import type { Browser, Cookie, Page } from '@playwright/test';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { addPlayer, call, createAccount, money, newContextLike, newSession, switchSession, workerReady, workspaceReady } from './helpers';

const SKELETON_OBSERVER_SOURCE = `(() => {
  window.__coldObs = { tableSkel: 0, boardFrames: 0, firstHeading: '' };
  const sample = () => {
    const skel = document.querySelector('[data-testid="table-skeleton"]');
    if (skel && skel.getClientRects().length > 0 && getComputedStyle(skel).display !== 'none') {
      window.__coldObs.tableSkel++;
    }
    const totals = document.querySelector('.session-board:not(.skeleton) [data-testid="totals"]');
    if (totals && totals.getClientRects().length > 0 && getComputedStyle(totals).display !== 'none') {
      window.__coldObs.boardFrames++;
      if (!window.__coldObs.firstHeading) {
        window.__coldObs.firstHeading = (document.querySelector('h1')?.textContent || '').replace(/\\u2060/g, '').trim();
      }
    }
  };
  const mo = new MutationObserver(sample);
  const attach = () => {
    if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    sample();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
  else attach();
  const loop = () => { sample(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
})();`;

async function inspectSnapshots(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('poker-banker');
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      const version = db.version;
      const snapshots = await new Promise<{ key: string; banker_id: string }[]>((resolve, reject) => {
        const req = db.transaction('snapshots', 'readonly').objectStore('snapshots').getAll();
        req.onsuccess = () => resolve(req.result as { key: string; banker_id: string }[]);
        req.onerror = () => reject(req.error);
      });
      return { version, snapshots, localKeys: Object.keys(localStorage).sort() };
    } finally { db.close(); }
  });
}

async function revokeSessionRemotely(browser: Browser, origin: string, cookies: Cookie[]) {
  const remote = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
  try {
    await remote.addCookies(cookies);
    const res = await remote.request.post(`${origin}/api/auth/logout`, {
      headers: { origin, 'content-type': 'application/json' },
      data: {},
    });
    expect(res.status()).toBe(200);
  } finally { await remote.close(); }
}

// Intent (instant cold start + offline revocation): with an active Service Worker, offline cold reload opens
// both the banker's remembered table and a shared viewer link on frame 1 (0 TableSkeleton),
// marks saved viewer numbers as not yet refreshed, clears turned-off viewer links on 404,
// and clears revoked banker sessions on 401 so neither can reopen offline.
test('offline cold relaunch with active SW draws saved banker and viewer tables on frame 1 and clears revoked copies', async ({ page, context, browser, baseURL }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const account = await createAccount(page);
  const older = await newSession(page, 'Thursday offline table');
  const maya = await addPlayer(page, 'Maya');
  await money(page, maya.id, '75', { method: 'venmo' });

  await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
  await page.getByRole('button', { name: 'Enable sharing', exact: true }).click();
  const link = await page.getByLabel('Viewer link', { exact: true }).inputValue();
  const token = new URL(link).pathname.split('/')[2]!;
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

  await workerReady(page);
  await page.reload();
  await workspaceReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  // Banker offline cold reload opens saved table on frame 1 with 0 TableSkeleton frames.
  await page.addInitScript({ content: SKELETON_OBSERVER_SOURCE });
  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thursday offline table', exact: true })).toBeVisible();
    await expect(page.getByTestId('totals')).toContainText('$75.00');
    await expect(page.locator('.offline-banner')).toContainText('Offline. Saved totals are read only.');
    const bankerObs = await page.evaluate(() => (window as unknown as { __coldObs: { tableSkel: number; firstHeading: string } }).__coldObs);
    expect(bankerObs.tableSkel).toBe(0);
    expect(bankerObs.firstHeading).toBe('Thursday offline table');
  } finally {
    await context.setOffline(false);
  }

  // Fresh login-free viewer warms its SW + viewer/<token> snapshot, reopens offline on frame 1,
  // and stops showing the saved copy once the banker disables sharing (404).
  const viewerContext = await newContextLike(page, browser, baseURL!);
  try {
    const viewer = await viewerContext.newPage();
    await viewer.setViewportSize({ width: 393, height: 852 });
    await viewer.goto(link);
    await expect(viewer.getByRole('heading', { name: 'Thursday offline table', exact: true })).toBeVisible();
    await expect(viewer.getByTestId('totals')).toContainText('$75.00');
    await workerReady(viewer);
    await viewer.reload();
    await expect(viewer.getByRole('heading', { name: 'Thursday offline table', exact: true })).toBeVisible();
    await expect.poll(() => viewer.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

    const stored = await inspectSnapshots(viewer);
    expect(stored.version).toBe(2);
    expect(stored.snapshots.some(row => row.key === `viewer/${token}` && row.banker_id === 'viewer')).toBe(true);

    await viewer.addInitScript({ content: SKELETON_OBSERVER_SOURCE });
    await viewerContext.setOffline(true);
    await viewer.reload({ waitUntil: 'domcontentloaded' });
    await expect(viewer.getByRole('heading', { name: 'Thursday offline table', exact: true })).toBeVisible();
    await expect(viewer.getByTestId('totals')).toContainText('$75.00');
    await expect(viewer.locator('.offline-banner')).toHaveText('Offline. Showing the last saved update.');
    await expect(viewer.getByTestId('viewer-label')).toContainText('not yet refreshed');
    expect((await viewer.evaluate(() => (window as unknown as { __coldObs: { tableSkel: number } }).__coldObs)).tableSkel).toBe(0);
    await viewerContext.setOffline(false);

    // Disable sharing on the banker side, then reconnect / open viewer link -> 404 clears snapshot immediately.
    await call(page, `/sessions/${older.session.id}/share`, 'POST', { op_id: randomUUID(), action: 'disable' });
    const revokedViewer = await viewerContext.newPage();
    try {
      await revokedViewer.goto(link);
      await expect(revokedViewer.getByRole('heading', { name: 'This viewer link isn’t available', exact: true })).toBeVisible({ timeout: 5000 });
      await expect(revokedViewer.locator('.session-board')).toHaveCount(0);
      await expect.poll(async () => (await inspectSnapshots(revokedViewer)).snapshots.some(row => row.key === `viewer/${token}`)).toBe(false);

      await viewerContext.setOffline(true);
      await revokedViewer.reload();
      await expect(revokedViewer.getByRole('heading', { name: 'Unable to load this session', exact: true })).toBeVisible();
      await expect(revokedViewer.locator('.session-board')).toHaveCount(0);
      await expect(revokedViewer.getByText('$75.00')).toHaveCount(0);
    } finally {
      await viewerContext.setOffline(false);
      await revokedViewer.close();
    }
  } finally {
    await viewerContext.close();
  }

  // A remotely revoked banker session (401) must clear the saved table immediately so it cannot reopen offline.
  const origin = new URL(page.url()).origin;
  const cookies = await context.cookies();
  await page.close();
  await revokeSessionRemotely(browser, origin, cookies);

  const revokedPage = await context.newPage();
  try {
    await revokedPage.goto('/');
    await expect(revokedPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    const after401 = await inspectSnapshots(revokedPage);
    expect(after401.localKeys).not.toContain('pb-banker');
    expect(after401.snapshots.filter(row => row.banker_id === account.banker.id)).toEqual([]);

    await context.setOffline(true);
    await revokedPage.reload();
    await expect(revokedPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(revokedPage.locator('.session-board')).toHaveCount(0);
    await expect(revokedPage.getByText('Thursday offline table')).toHaveCount(0);
  } finally {
    await context.setOffline(false);
    await revokedPage.close();
  }
});

// Fault-injection and request-count checks block workers so Playwright routes intercept /api/* in WebKit as well as Chromium.
test.describe('Snapshot-first cold launch, single-RTT remembered session, and stalled server markers', () => {
  test.use({ serviceWorkers: 'block' });

  // Intent (instant cold start): warm relaunch paints the remembered older session on frame 1
  // (0 TableSkeleton frames) while asking the server once via /api/auth/me?bootstrap=1&session=<older>,
  // updating in place without a redundant session GET, and falls back cleanly if that remembered session was deleted.
  test('warm relaunch paints remembered older session on frame 1 with one server call and handles deleted remembered sessions', async ({ page, context }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    const account = await createAccount(page);
    const older = await call<SessionState>(page, '/sessions', 'POST', {
      op_id: randomUUID(), name: 'Thursday older game', played_on: '2026-11-05', currency: 'USD',
    });
    const { player: maya } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Maya' });
    await call(page, `/sessions/${older.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya.id });
    await call(page, `/sessions/${older.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: maya.id, kind: 'buy_in', amount_minor: '12000', paid_now: false, occurred_at: null,
    });

    const newer = await call<SessionState>(page, '/sessions', 'POST', {
      op_id: randomUUID(), name: 'Friday latest game', played_on: '2026-11-12', currency: 'USD',
    });
    await call(page, `/sessions/${newer.session.id}/players`, 'POST', { op_id: randomUUID(), player_id: maya.id });
    await call(page, `/sessions/${newer.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: maya.id, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'cash', occurred_at: null,
    });

    await page.goto(`/?session=${newer.session.id}`);
    await workspaceReady(page);
    await switchSession(page, older.session.id, 'table');
    await expect(page.getByRole('heading', { name: 'Thursday older game', exact: true })).toBeVisible();
    await expect(page.getByTestId('totals')).toContainText('$120.00');

    // Second-device update to the remembered older session before relaunching.
    await call(page, `/sessions/${older.session.id}/entries`, 'POST', {
      op_id: randomUUID(), player_id: maya.id, kind: 'buy_in', amount_minor: '3000', paid_now: false, occurred_at: null,
    });

    const relaunch = await context.newPage();
    let releaseAuth!: () => void;
    try {
      await relaunch.setViewportSize({ width: 393, height: 852 });
      await relaunch.addInitScript({ content: SKELETON_OBSERVER_SOURCE });
      const authGate = new Promise<void>(resolve => { releaseAuth = resolve; });
      const authCalls: string[] = [];
      const sessionCalls: string[] = [];
      await relaunch.route('**/api/auth/me*', async route => {
        const url = new URL(route.request().url());
        authCalls.push(url.pathname + url.search);
        const response = await route.fetch();
        await authGate;
        await route.fulfill({ response });
      });
      await relaunch.route(`**/api/sessions/${older.session.id}*`, async route => {
        if (route.request().method() === 'GET') {
          const url = new URL(route.request().url());
          sessionCalls.push(url.pathname + url.search);
        }
        await route.continue();
      });

      await relaunch.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(relaunch.getByRole('heading', { name: 'Thursday older game', exact: true })).toBeVisible();
      await expect(relaunch.getByTestId('totals')).toContainText('$120.00');
      const duringBootstrap = await relaunch.evaluate(() => (window as unknown as { __coldObs: { tableSkel: number; firstHeading: string } }).__coldObs);
      expect(duringBootstrap.tableSkel).toBe(0);
      expect(duringBootstrap.firstHeading).toBe('Thursday older game');
      await expect.poll(() => authCalls.length).toBe(1);
      expect(authCalls[0]).toBe(`/api/auth/me?bootstrap=1&session=${older.session.id}`);
      expect(sessionCalls).toEqual([]);

      releaseAuth();
      await expect(relaunch.getByTestId('totals')).toContainText('$150.00');
      await relaunch.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(authCalls).toHaveLength(1);
      expect(sessionCalls).toEqual([]);
      expect((await relaunch.evaluate(() => (window as unknown as { __coldObs: { tableSkel: number } }).__coldObs)).tableSkel).toBe(0);
      expect((await inspectSnapshots(relaunch)).version).toBe(2);
    } finally {
      releaseAuth?.();
      await relaunch.close();
    }

    // If the remembered older session is deleted remotely, cold launch clears it and opens the remaining session.
    await call(page, `/sessions/${older.session.id}/delete`, 'POST', { op_id: randomUUID() });
    const afterDelete = await context.newPage();
    try {
      await afterDelete.goto('/');
      await expect(afterDelete.getByRole('heading', { name: 'Friday latest game', exact: true })).toBeVisible();
      await expect(afterDelete.getByTestId('totals')).toContainText('$50.00');
      const snapInfo = await inspectSnapshots(afterDelete);
      expect(snapInfo.snapshots.some(row => row.key === `${account.banker.id}/${older.session.id}`)).toBe(false);
    } finally {
      await afterDelete.close();
    }
  });

  // Intent (instant cold start): a stalled or unreachable server never holds cold launch on a 15 s skeleton;
  // both banker and viewer paint saved numbers at once, mark them not yet refreshed until the server responds,
  // and clear the marker cleanly on recovery.
  test('stalled server draws saved banker and viewer tables immediately, marks them not yet refreshed, and clears on recovery', async ({ page, context, browser, baseURL }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await createAccount(page);
    const session = await newSession(page, 'Stall Safe Table');
    const maya = await addPlayer(page, 'Maya');
    await money(page, maya.id, '100', { method: 'venmo' });

    await page.locator('.session-heading').getByRole('button', { name: 'Share session', exact: true }).click();
    await page.getByRole('button', { name: 'Enable sharing', exact: true }).click();
    const link = await page.getByLabel('Viewer link', { exact: true }).inputValue();
    const token = new URL(link).pathname.split('/')[2]!;
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

    // 1. Banker stalled server check.
    const stalledPage = await context.newPage();
    let releaseAuth!: () => void;
    try {
      await stalledPage.setViewportSize({ width: 393, height: 852 });
      await stalledPage.addInitScript({ content: SKELETON_OBSERVER_SOURCE });
      const authGate = new Promise<void>(resolve => { releaseAuth = resolve; });
      await stalledPage.route('**/api/auth/me*', async route => {
        await authGate;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'unavailable', message: 'Temporary outage' } }),
        });
      });
      let blockPoll = true;
      await stalledPage.route(`**/api/sessions/${session.session.id}*`, async route => {
        if (blockPoll && route.request().method() === 'GET') {
          await route.abort('timedout');
          return;
        }
        await route.continue();
      });

      const started = Date.now();
      await stalledPage.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(stalledPage.getByRole('heading', { name: 'Stall Safe Table', exact: true })).toBeVisible();
      await expect(stalledPage.getByTestId('totals')).toContainText('$100.00');
      expect(Date.now() - started).toBeLessThan(3000);
      expect((await stalledPage.evaluate(() => (window as unknown as { __coldObs: { tableSkel: number } }).__coldObs)).tableSkel).toBe(0);

      await expect(stalledPage.getByTestId('saved-not-refreshed')).toContainText('not yet refreshed', { timeout: 4000 });
      releaseAuth();
      await expect(stalledPage.getByTestId('saved-not-refreshed')).toContainText('not yet refreshed');

      blockPoll = false;
      await stalledPage.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(stalledPage.getByTestId('saved-not-refreshed')).toHaveCount(0, { timeout: 6000 });
    } finally {
      releaseAuth?.();
      await stalledPage.close();
    }

    // 2. Viewer stalled server warm relaunch check (one early call, 0 TableSkeleton, not-yet-refreshed marker clears on reply).
    const viewerContext = await browser.newContext({
      baseURL: baseURL!,
      ignoreHTTPSErrors: true,
      viewport: { width: 393, height: 852 },
      serviceWorkers: 'block',
      locale: 'en-US',
      timezoneId: 'UTC',
    });
    try {
      const seedViewer = await viewerContext.newPage();
      await seedViewer.goto(link);
      await expect(seedViewer.getByRole('heading', { name: 'Stall Safe Table', exact: true })).toBeVisible();
      await expect(seedViewer.getByTestId('totals')).toContainText('$100.00');
      await seedViewer.close();

      await money(page, maya.id, '25', { method: 'cash' });

      const warmViewer = await viewerContext.newPage();
      let releaseView!: () => void;
      try {
        await warmViewer.addInitScript({ content: SKELETON_OBSERVER_SOURCE });
        const viewGate = new Promise<void>(resolve => { releaseView = resolve; });
        const viewCalls: string[] = [];
        await warmViewer.route(`**/api/view/${token}*`, async route => {
          const url = new URL(route.request().url());
          viewCalls.push(url.pathname + url.search);
          const response = await route.fetch();
          await viewGate;
          await route.fulfill({ response });
        });

        await warmViewer.goto(link, { waitUntil: 'domcontentloaded' });
        await expect(warmViewer.getByRole('heading', { name: 'Stall Safe Table', exact: true })).toBeVisible();
        await expect(warmViewer.getByTestId('totals')).toContainText('$100.00');
        expect((await warmViewer.evaluate(() => (window as unknown as { __coldObs: { tableSkel: number } }).__coldObs)).tableSkel).toBe(0);
        await expect(warmViewer.locator('.viewer-sync-error')).toContainText('Showing the last saved update', { timeout: 4000 });
        await expect.poll(() => viewCalls.length).toBe(1);

        releaseView();
        await expect(warmViewer.getByTestId('totals')).toContainText('$125.00');
        await expect(warmViewer.locator('.viewer-sync-error')).toHaveCount(0);
        await expect(warmViewer.getByTestId('viewer-label')).not.toContainText('not yet refreshed');
        expect(viewCalls).toHaveLength(1);
      } finally {
        releaseView?.();
        await warmViewer.close();
      }
    } finally {
      await viewerContext.close();
    }
  });
});
