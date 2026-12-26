import type { Browser, Cookie, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { typeInput } from './input';
import { addPlayer, createAccount, current, keepMoneyDraft, money, newSession, openMoney, password, signIn, signOut, workerReady } from './helpers';

async function inspectStorage(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('poker-banker');
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    const read = <T>(store: string) => new Promise<T[]>((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result as T[]);
      request.onerror = () => reject(request.error);
    });
    try {
      const [drafts, outbox, snapshots] = await Promise.all([
        read<{ key: string; banker_id: string; value?: { amount?: string } }>('drafts'),
        read<{ op_id: string; banker_id: string; session_id: string; status: string; delivery?: string }>('outbox'),
        read<{ key: string; banker_id: string }>('snapshots'),
      ]);
      const localKeys = Object.keys(localStorage).sort();
      return { localKeys, drafts, outbox, snapshots };
    } finally { db.close(); }
  });
}

async function revokeSessionRemotely(browser: Browser, origin: string, cookies: Cookie[]) {
  const remote = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
  try {
    await remote.addCookies(cookies);
    const response = await remote.request.post(`${origin}/api/auth/logout`, {
      headers: { origin, 'content-type': 'application/json' },
      data: {},
    });
    expect(response.status()).toBe(200);
  } finally { await remote.close(); }
}

test('cold-start 401 revocation clears saved identity and snapshots so offline reload shows Sign in', async ({ page, context, browser }) => {
  const account = await createAccount(page);
  await newSession(page, 'Revoked Friday Table');
  const alex = await addPlayer(page, 'Alex');
  await money(page, alex.id, '100');
  await money(page, alex.id, '125', { kind: 'Cash out' });
  await page.getByRole('button', { name: 'Per hour', exact: true }).click();
  await workerReady(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Revoked Friday Table', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  const before = await inspectStorage(page);
  expect(before.snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(1);
  expect(before.localKeys).toContain('pb-banker');

  const origin = new URL(page.url()).origin;
  const cookies = await context.cookies();
  await page.close();
  await revokeSessionRemotely(browser, origin, cookies);

  const coldPage = await context.newPage();
  await coldPage.goto('/');
  await expect(coldPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
  const after401 = await inspectStorage(coldPage);
  expect(after401.localKeys).not.toContain('pb-banker');
  expect(after401.localKeys).not.toContain(`pb-session-${account.banker.id}`);
  expect(after401.localKeys).not.toContain(`pb-display-${account.banker.id}`);
  expect(after401.localKeys).not.toContain('pb-display');
  expect(after401.snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(0);

  await context.setOffline(true);
  try {
    await coldPage.reload();
    await expect(coldPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(coldPage.locator('.session-board')).toHaveCount(0);
    await expect(coldPage.getByText('Revoked Friday Table', { exact: false })).toHaveCount(0);
    await expect(coldPage.getByText('$100.00', { exact: false })).toHaveCount(0);
  } finally { await context.setOffline(false); }
});

test('cold-start 401 revocation preserves unsent drafts and pending entries without leaking offline or to another banker', async ({ page, context, browser }) => {
  const bankerA = await createAccount(page);
  const sessionA = await newSession(page, 'Unsent Work Table');
  const alex = await addPlayer(page, 'Alex');
  const taylor = await addPlayer(page, 'Taylor');
  await money(page, alex.id, '100');
  await workerReady(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Unsent Work Table', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await openMoney(page, alex.id);
  await typeInput(page.getByTestId('money-amount'), '42.');
  await keepMoneyDraft(page);
  const draftKey = `${bankerA.banker.id}/${sessionA.session.id}/buy_in/${alex.id}`;

  const origin = new URL(page.url()).origin;
  const cookies = await context.cookies();
  await context.setOffline(true);
  await openMoney(page, taylor.id);
  await typeInput(page.getByTestId('money-amount'), '25');
  await page.getByTestId('money-submit').click();
  await expect(page.getByText('Not saved yet', { exact: true }).first()).toBeVisible();

  await page.close();
  await revokeSessionRemotely(browser, origin, cookies);

  await context.setOffline(false);
  const coldPage = await context.newPage();
  await coldPage.goto('/');
  await expect(coldPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();

  const after401 = await inspectStorage(coldPage);
  expect(after401.localKeys).not.toContain('pb-banker');
  expect(after401.snapshots.filter(row => row.banker_id === bankerA.banker.id)).toHaveLength(0);
  expect(after401.drafts.find(row => row.key === draftKey)?.value?.amount).toBe('42.');
  expect(after401.outbox.filter(row => row.banker_id === bankerA.banker.id)).toHaveLength(1);
  expect(after401.outbox.find(row => row.banker_id === bankerA.banker.id)?.status).toBe('pending');

  await context.setOffline(true);
  try {
    await coldPage.reload();
    await expect(coldPage.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(coldPage.locator('.session-board')).toHaveCount(0);
  } finally { await context.setOffline(false); }

  await createAccount(coldPage);
  await newSession(coldPage, 'Banker B Clean Table');
  await expect(coldPage.getByRole('region', { name: 'Unsent entries', exact: true })).toHaveCount(0);
  await expect(coldPage.getByText('Not saved yet', { exact: true })).toHaveCount(0);
  await signOut(coldPage);

  await signIn(coldPage, bankerA.username, password);
  await expect(coldPage.getByRole('heading', { name: 'Unsent Work Table', exact: true })).toBeVisible();
  await expect(coldPage.getByTestId(`player-${taylor.id}`)).toContainText('Bought $25.00');
  await expect(coldPage.getByText('Not saved yet', { exact: true })).toHaveCount(0);
  const confirmed = await current(coldPage, sessionA.session.id);
  expect(confirmed.entries.filter(entry => entry.player_id === taylor.id && entry.kind === 'buy_in')).toHaveLength(1);

  await openMoney(coldPage, alex.id);
  await expect(coldPage.getByTestId('money-amount')).toHaveValue('42.');
});

test('offline reload with an unrevoked session keeps the saved table and snapshots', async ({ page }) => {
  const account = await createAccount(page);
  await newSession(page, 'Offline Safe Table');
  const alex = await addPlayer(page, 'Alex');
  await money(page, alex.id, '100');
  await workerReady(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Offline Safe Table', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await page.context().setOffline(true);
  try {
    await page.reload();
    await expect(page.getByText(/Offline\. Saved totals are read only/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Offline Safe Table', exact: true })).toBeVisible();
    await expect(page.getByTestId('totals')).toContainText('$100.00');
  } finally { await page.context().setOffline(false); }

  const stored = await inspectStorage(page);
  expect(stored.localKeys).toContain('pb-banker');
  expect(stored.snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(1);
});

test('display setting persists for one banker, clears on sign-out, and never reaches the next banker', async ({ page, context }) => {
  const bankerA = await createAccount(page);
  await newSession(page, 'Banker A Table');
  const alex = await addPlayer(page, 'Alex');
  await money(page, alex.id, '100');
  await money(page, alex.id, '140', { kind: 'Cash out' });

  await page.getByRole('button', { name: 'Per hour', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Per hour', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Per hour', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await signOut(page);
  const afterSignOut = await inspectStorage(page);
  expect(afterSignOut.localKeys.filter(key => key.startsWith('pb-display'))).toEqual([]);

  // Seed legacy unscoped key as if upgrading from an older version to verify Banker B ignores it
  await page.evaluate(() => localStorage.setItem('pb-display', 'hourly'));

  const bankerB = await createAccount(page);
  await newSession(page, 'Banker B Table');
  const sam = await addPlayer(page, 'Sam');
  await money(page, sam.id, '100');
  await money(page, sam.id, '150', { kind: 'Cash out' });

  await expect(page.getByRole('button', { name: 'Total', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Per hour', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId(`result-${sam.id}`)).toContainText('+$50.00');

  await page.getByRole('button', { name: 'BB', exact: true }).click();
  await expect(page.getByRole('button', { name: 'BB', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const origin = new URL(page.url()).origin;
  const loginRes = await context.request.post(`${origin}/api/auth/login`, {
    headers: { origin, 'content-type': 'application/json' },
    data: { username: bankerA.username, password },
  });
  expect(loginRes.status()).toBe(200);

  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: 'Account changed', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Reload account state', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Banker A Table', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Total', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'BB', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId(`result-${alex.id}`)).toContainText('+$40.00');
  expect(bankerB.banker.id).not.toBe(bankerA.banker.id);
});

test.describe('fault-injected startup and in-session revocation boundaries', () => {
  test.use({ serviceWorkers: 'block' });

  test('server 503 and timed-out auth startup keep the offline table and snapshots', async ({ page }) => {
    const account = await createAccount(page);
    await newSession(page, 'Fault Safe Table');
    const alex = await addPlayer(page, 'Alex');
    await money(page, alex.id, '100');

    let server503Hits = 0;
    await page.route('**/api/auth/me*', route => {
      server503Hits++;
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'unavailable', message: 'Temporary outage' } }),
      });
    });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Fault Safe Table', exact: true })).toBeVisible();
    await expect(page.getByTestId('totals')).toContainText('$100.00');
    expect(server503Hits).toBeGreaterThan(0);
    await page.unroute('**/api/auth/me*');

    let timedOutHits = 0;
    await page.route('**/api/auth/me*', route => {
      timedOutHits++;
      return route.abort('timedout');
    });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Fault Safe Table', exact: true })).toBeVisible();
    await expect(page.getByTestId('totals')).toContainText('$100.00');
    expect(timedOutHits).toBeGreaterThan(0);
    await page.unroute('**/api/auth/me*');

    const stored = await inspectStorage(page);
    expect(stored.localKeys).toContain('pb-banker');
    expect(stored.snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(1);
  });

  test('in-session 401 from reconnect outbox sync or Players tab clears offline snapshots and auto-replays the queued entry after sign-in', async ({ page, context, browser }) => {
    const bankerA = await createAccount(page);
    const sessionA = await newSession(page, 'Live Revoke Table');
    const alex = await addPlayer(page, 'Alex');
    const taylor = await addPlayer(page, 'Taylor');
    await money(page, alex.id, '100');

    const origin = new URL(page.url()).origin;
    const cookies = await context.cookies();
    await context.setOffline(true);
    await openMoney(page, taylor.id);
    await typeInput(page.getByTestId('money-amount'), '25');
    await page.getByTestId('money-submit').click();
    await expect(page.getByText('Not saved yet', { exact: true }).first()).toBeVisible();

    await revokeSessionRemotely(browser, origin, cookies);
    let outbox401 = false;
    const sessionPattern = new RegExp(`/api/sessions/${sessionA.session.id}(?:[/?]|$)`);
    // Isolate the reconnect 401 to the outbox write by suppressing background GET polls, chat status, and prefetches.
    await page.route('**/api/**', async route => {
      if (route.request().method() === 'GET') return route.abort();
      if (!sessionPattern.test(new URL(route.request().url()).pathname)) return route.continue();
      const response = await route.fetch();
      if (response.status() === 401) outbox401 = true;
      await route.fulfill({ response });
    });
    await context.setOffline(false);

    await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    expect(outbox401).toBe(true);
    await page.unroute('**/api/**');
    await expect.poll(async () => (await inspectStorage(page)).snapshots.filter(row => row.banker_id === bankerA.banker.id).length).toBe(0);
    const after401 = await inspectStorage(page);
    expect(after401.localKeys).not.toContain('pb-banker');
    expect(after401.outbox.filter(row => row.banker_id === bankerA.banker.id)).toHaveLength(1);
    expect(after401.outbox.find(row => row.banker_id === bankerA.banker.id)?.status).toBe('uncertain');

    await signIn(page, bankerA.username, password);
    await expect(page.getByRole('heading', { name: 'Live Revoke Table', exact: true })).toBeVisible();
    await expect(page.getByTestId(`player-${taylor.id}`)).toContainText('Bought $25.00');
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
    const confirmed = await current(page, sessionA.session.id);
    expect(confirmed.entries.filter(entry => entry.player_id === taylor.id && entry.kind === 'buy_in')).toHaveLength(1);

    const cookies2 = await context.cookies();
    let players401 = false;
    // Isolate the Players-tab 401 by blocking background GETs outside /api/players*.
    await page.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/players')) {
        const response = await route.fetch();
        if (response.status() === 401) players401 = true;
        await route.fulfill({ response });
        return;
      }
      if (route.request().method() === 'GET') return route.abort();
      await route.continue();
    });
    await revokeSessionRemotely(browser, origin, cookies2);
    await page.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    expect(players401).toBe(true);
    await page.unroute('**/api/**');
    await expect.poll(async () => (await inspectStorage(page)).snapshots.filter(row => row.banker_id === bankerA.banker.id).length).toBe(0);
    expect((await inspectStorage(page)).localKeys).not.toContain('pb-banker');
  });

  test('a second tab finishing a pre-revocation cold bootstrap cannot resurrect pb-banker or snapshots after revocation', async ({ page, context, browser }) => {
    const account = await createAccount(page);
    await newSession(page, 'Cross-Tab Revoked Table');
    const alex = await addPlayer(page, 'Alex');
    await money(page, alex.id, '100');

    let holdReady!: () => void;
    let releaseBootstrap!: () => void;
    const bootstrapHeld = new Promise<void>(resolve => { holdReady = resolve; });
    const bootstrapRelease = new Promise<void>(resolve => { releaseBootstrap = resolve; });

    const tab2 = await context.newPage();
    await tab2.route('**/api/auth/me*', async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      holdReady();
      await bootstrapRelease;
      await route.fulfill({ response });
    });
    const tab2Loading = tab2.goto('/');
    await bootstrapHeld;

    const origin = new URL(page.url()).origin;
    const cookies = await context.cookies();
    await page.close();
    await revokeSessionRemotely(browser, origin, cookies);

    const tab1 = await context.newPage();
    await tab1.goto('/');
    await expect(tab1.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    expect((await inspectStorage(tab1)).localKeys).not.toContain('pb-banker');
    expect((await inspectStorage(tab1)).snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(0);

    // Block follow-up session polling on tab2 so only the pre-revocation bootstrap guard can stop resurrection.
    await tab2.route('**/api/sessions/**', route => route.abort('internetdisconnected'));
    releaseBootstrap();
    await tab2Loading;
    await expect(tab2.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(tab2.locator('.session-board')).toHaveCount(0);

    const afterRelease = await inspectStorage(tab2);
    expect(afterRelease.localKeys).not.toContain('pb-banker');
    expect(afterRelease.snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(0);

    await tab2.unroute('**/api/auth/me*');
    await tab2.route('**/api/auth/me*', route => route.abort('internetdisconnected'));
    await tab2.reload();
    await expect(tab2.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(tab2.locator('.session-board')).toHaveCount(0);
  });
});
