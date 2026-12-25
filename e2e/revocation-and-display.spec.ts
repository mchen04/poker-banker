import type { Page } from '@playwright/test';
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
        read<{ op_id: string; banker_id: string; session_id: string; status: string }>('outbox'),
        read<{ key: string; banker_id: string }>('snapshots'),
      ]);
      const localKeys = Object.keys(localStorage).sort();
      return { localKeys, drafts, outbox, snapshots };
    } finally { db.close(); }
  });
}

async function revokeSessionRemotely(page: Page) {
  const origin = new URL(page.url()).origin;
  const cookies = await page.context().cookies();
  const remote = await page.context().browser()!.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
  try {
    await remote.addCookies(cookies);
    const response = await remote.request.post(`${origin}/api/auth/logout`, {
      headers: { origin, 'content-type': 'application/json' },
      data: {},
    });
    expect(response.status()).toBe(200);
  } finally { await remote.close(); }
}

test('cold-start 401 revocation clears saved identity and snapshots so offline reload shows Sign in', async ({ page }) => {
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

  await revokeSessionRemotely(page);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
  const after401 = await inspectStorage(page);
  expect(after401.localKeys).not.toContain('pb-banker');
  expect(after401.localKeys).not.toContain(`pb-session-${account.banker.id}`);
  expect(after401.localKeys).not.toContain(`pb-display-${account.banker.id}`);
  expect(after401.localKeys).not.toContain('pb-display');
  expect(after401.snapshots.filter(row => row.banker_id === account.banker.id)).toHaveLength(0);

  await page.context().setOffline(true);
  try {
    await page.reload();
    await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(page.locator('.session-board')).toHaveCount(0);
    await expect(page.getByText('Revoked Friday Table', { exact: false })).toHaveCount(0);
    await expect(page.getByText('$100.00', { exact: false })).toHaveCount(0);
  } finally { await page.context().setOffline(false); }
});

test('cold-start 401 revocation preserves unsent drafts and pending entries without leaking offline or to another banker', async ({ page }) => {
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

  await page.context().setOffline(true);
  await openMoney(page, taylor.id);
  await typeInput(page.getByTestId('money-amount'), '25');
  await page.getByTestId('money-submit').click();
  await expect(page.getByText('Not saved yet', { exact: true }).first()).toBeVisible();

  await revokeSessionRemotely(page);

  await page.context().setOffline(false);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();

  const after401 = await inspectStorage(page);
  expect(after401.localKeys).not.toContain('pb-banker');
  expect(after401.snapshots.filter(row => row.banker_id === bankerA.banker.id)).toHaveLength(0);
  expect(after401.drafts.find(row => row.key === draftKey)?.value?.amount).toBe('42.');
  expect(after401.outbox.filter(row => row.banker_id === bankerA.banker.id)).toHaveLength(1);

  await page.context().setOffline(true);
  try {
    await page.reload();
    await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
    await expect(page.locator('.session-board')).toHaveCount(0);
  } finally { await page.context().setOffline(false); }

  await createAccount(page);
  await newSession(page, 'Banker B Clean Table');
  await expect(page.getByRole('region', { name: 'Unsent entries', exact: true })).toHaveCount(0);
  await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
  await signOut(page);

  await signIn(page, bankerA.username, password);
  await expect(page.getByRole('heading', { name: 'Unsent Work Table', exact: true })).toBeVisible();
  await expect(page.getByTestId(`player-${taylor.id}`)).toContainText('Bought $25.00');
  await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);
  const confirmed = await current(page, sessionA.session.id);
  expect(confirmed.entries.filter(entry => entry.player_id === taylor.id && entry.kind === 'buy_in')).toHaveLength(1);

  await openMoney(page, alex.id);
  await expect(page.getByTestId('money-amount')).toHaveValue('42.');
});

test('network failure, server 503, and timed-out startup keep the offline table instead of revoking it', async ({ page }) => {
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

  await page.route('**/api/auth/me*', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'unavailable', message: 'Temporary outage' } }),
  }));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Offline Safe Table', exact: true })).toBeVisible();
  await expect(page.getByTestId('totals')).toContainText('$100.00');
  await page.unroute('**/api/auth/me*');

  await page.route('**/api/auth/me*', route => route.abort('timedout'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Offline Safe Table', exact: true })).toBeVisible();
  await expect(page.getByTestId('totals')).toContainText('$100.00');
  await page.unroute('**/api/auth/me*');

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
