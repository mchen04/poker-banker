import type { Page } from '@playwright/test';
import type { SessionState } from '../src/domain/session';
import { test, expect, screen } from './fixtures';
import { randomUUID } from 'node:crypto';
import { addPlayer, call, createAccount, current, menu, money, newContextLike, newSession, openMoney, share } from './helpers';
import { typeInput } from './input';

const longName = 'Alexandria Montgomery-Whitfield';

function activityRow(page: Page, id: string) {
  return page.locator('.session-board').getByTestId('activity').getByTestId(`entry-${id}`);
}
function toast(page: Page) {
  return page.getByTestId('save-status');
}
function bought(state: SessionState, id: string) {
  return state.players.find(player => player.id === id)?.bought_in_minor;
}
async function players(page: Page) {
  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Players', exact: true })).toBeVisible();
}
async function table(page: Page) {
  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Table', exact: true }).click();
}

test('deleting an entry offers Undo, a later Restore and an offline delete that syncs on reconnect', async ({ page }, info) => {
  await createAccount(page);
  await newSession(page, 'Deletion ledger');
  const sam = await addPlayer(page, 'Sam');
  const priya = await addPlayer(page, 'Priya');
  await money(page, sam.id, '50', { paid: false });
  let state = await money(page, priya.id, '100', { paid: false });
  expect(state.totals.total_in_minor).toBe('15000');
  const samBuy = state.entries.find(entry => entry.player_id === sam.id && entry.kind === 'buy_in')!;

  await activityRow(page, samBuy.id).getByRole('button').click();
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete entry', exact: true });
  await expect(confirm).toContainText("Delete Sam's $50.00 buy-in?");
  await expect(confirm).toContainText('Totals update right away.');
  expect((await current(page)).revision).toBe(state.revision);
  await screen(page, info, 'delete-entry-confirm');
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted buy-in · Sam · $50.00');
  await expect(toast(page).getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await expect(activityRow(page, samBuy.id)).toContainText('Deleted');
  for (const part of ['.entry-title.voided', '.entry-amount.voided']) await expect(activityRow(page, samBuy.id).locator(part)).toHaveCSS('text-decoration-line', 'line-through');
  state = await current(page);
  expect(state.totals.total_in_minor).toBe('10000');
  expect(bought(state, sam.id)).toBe('0');
  await screen(page, info, 'delete-entry-toast');

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toContainText('Restored buy-in · Sam · $50.00');
  state = await current(page);
  expect(state.totals.total_in_minor).toBe('15000');
  expect(bought(state, sam.id)).toBe('5000');
  await expect(activityRow(page, samBuy.id)).toHaveCount(0);
  const restored = state.entries.find(entry => entry.restores_entry_id === samBuy.id)!;
  await expect(activityRow(page, restored.id)).toContainText('$50.00');

  await activityRow(page, restored.id).getByRole('button').click();
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted buy-in · Sam · $50.00');
  expect((await current(page)).totals.total_in_minor).toBe('10000');
  await activityRow(page, restored.id).getByRole('button', { name: /^Deleted Buy-in \$50\.00 · Sam · / }).click();
  const sheet = page.getByRole('dialog', { name: 'Deleted entry', exact: true });
  await expect(sheet).toContainText('Buy-in · Sam');
  await screen(page, info, 'restore-entry-sheet');
  await sheet.getByRole('button', { name: 'Restore entry', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(toast(page)).toContainText('Restored buy-in · Sam · $50.00');
  state = await current(page);
  expect(state.totals.total_in_minor).toBe('15000');
  expect(bought(state, sam.id)).toBe('5000');

  const priyaBuy = state.entries.find(entry => entry.player_id === priya.id && entry.kind === 'buy_in')!;
  await page.context().setOffline(true);
  await activityRow(page, priyaBuy.id).getByRole('button').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(activityRow(page, priyaBuy.id).getByRole('button')).toBeFocused();
  await expect(page.getByLabel('Unsent entries', { exact: true })).toContainText('Delete buy-in · Priya · $100.00');
  await expect(activityRow(page, priyaBuy.id)).toContainText('Delete pending');
  await expect(page.getByTestId('totals')).toContainText('$150.00');
  await expect(page.getByTestId(`player-${priya.id}`)).toContainText('$100.00');
  await screen(page, info, 'offline-delete-pending');
  await page.reload();
  await expect(page.getByLabel('Unsent entries', { exact: true })).toContainText('Delete buy-in · Priya · $100.00');
  await expect(page.getByTestId('totals')).toContainText('$150.00');
  await page.context().setOffline(false);
  await expect(toast(page)).toContainText('Deleted buy-in · Priya · $100.00');
  await expect(page.getByLabel('Unsent entries', { exact: true })).toHaveCount(0);
  await expect(activityRow(page, priyaBuy.id)).toContainText('Deleted');
  state = await current(page);
  expect(state.totals.total_in_minor).toBe('5000');
  expect(bought(state, priya.id)).toBe('0');
  expect(state.entries.filter(entry => entry.voids_entry_id === priyaBuy.id)).toHaveLength(1);
});

test('removing a player deletes their entries recoverably through Undo and the Removed list', async ({ page }, info) => {
  await createAccount(page);
  await newSession(page, 'Removal game');
  const sam = await addPlayer(page, 'Sam');
  const alexandria = await addPlayer(page, longName);
  await money(page, sam.id, '50', { paid: false });
  await money(page, alexandria.id, '100', { paid: false });
  let state = await money(page, alexandria.id, '25', { paid: false });
  expect(state.totals.total_in_minor).toBe('17500');

  await page.getByTestId(`player-${alexandria.id}`).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Remove player', exact: true });
  await expect(confirm).toContainText(`Remove ${longName} from this game?`);
  await expect(confirm).toContainText('Their 2 entries will be deleted. Totals update right away.');
  await screen(page, info, 'remove-player-confirm');
  await confirm.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(toast(page)).toContainText(`Removed ${longName}`);
  state = await current(page);
  expect(state.players.map(player => player.id)).toEqual([sam.id]);
  expect(state.removed_players.map(player => player.id)).toEqual([alexandria.id]);
  expect(state.totals.total_in_minor).toBe('5000');
  await expect(page.getByTestId(`player-${alexandria.id}`)).toHaveCount(0);

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toContainText(`Restored ${longName}`);
  await expect(page.getByTestId(`player-${alexandria.id}`)).toBeVisible();
  state = await current(page);
  expect(state.removed_players).toHaveLength(0);
  expect(state.totals.total_in_minor).toBe('17500');
  expect(bought(state, alexandria.id)).toBe('12500');

  await page.getByTestId(`player-${alexandria.id}`).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(toast(page)).toContainText(`Removed ${longName}`);
  expect((await current(page)).totals.total_in_minor).toBe('5000');
  const removed = page.getByTestId('removed-players');
  await removed.getByText('Removed (1)', { exact: true }).click();
  await screen(page, info, 'removed-disclosure');
  await removed.getByRole('button', { name: `Restore ${longName}`, exact: true }).click();
  await expect(page.getByTestId(`player-${alexandria.id}`)).toBeVisible();
  await expect(removed).toHaveCount(0);
  state = await current(page);
  expect(state.totals.total_in_minor).toBe('17500');
  expect(bought(state, alexandria.id)).toBe('12500');
});

test('deleting a session moves to the next session, kills its viewer link and restores from Undo or Recently deleted', async ({ page, browser, baseURL }, info) => {
  await createAccount(page);
  const older = await newSession(page, 'Older game');
  await newSession(page, 'Friday home game');
  const sam = await addPlayer(page, 'Sam');
  let state = await money(page, sam.id, '80', { paid: false });
  const sessionId = state.session.id;
  const link = await share(page);

  await menu(page, 'Delete session');
  const confirm = page.getByRole('alertdialog', { name: 'Delete session', exact: true });
  await expect(confirm).toContainText('Delete Friday home game?');
  await expect(confirm).toContainText('It disappears from history and reports, and its viewer link stops working.');
  await expect(confirm).toContainText('Not settled yet: $80.00 owed to you. These amounts leave player balances until you restore the session.');
  await screen(page, info, 'delete-session-confirm');
  await confirm.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Older game', exact: true })).toBeVisible();
  await expect(toast(page)).toContainText('Deleted Friday home game');
  await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBe(older.session.id);
  expect((await call<{ sessions: { id: string }[] }>(page, '/sessions')).sessions.map(row => row.id)).toEqual([older.session.id]);
  expect((await call<{ sessions: { id: string }[] }>(page, '/sessions/deleted')).sessions.map(row => row.id)).toEqual([sessionId]);
  await screen(page, info, 'delete-session-toast');

  const viewerContext = await newContextLike(page, browser, baseURL!);
  try {
    const viewer = await viewerContext.newPage();
    await viewer.goto(link);
    await expect(viewer.getByRole('heading', { name: "This viewer link isn’t available" })).toBeVisible();
    await expect(viewer.getByText('Ask the banker for a current link.', { exact: true })).toBeVisible();
  } finally { await viewerContext.close(); }

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Friday home game', exact: true })).toBeVisible();
  await expect(toast(page)).toContainText('Restored Friday home game');
  state = await current(page);
  expect(state.session.id).toBe(sessionId);
  expect(state.totals.total_in_minor).toBe('8000');

  await menu(page, 'Delete session');
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Older game', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Switch session', exact: true }).click();
  const picker = page.getByTestId('sessions-screen');
  await picker.getByText('Recently deleted (1)', { exact: true }).click();
  await screen(page, info, 'recently-deleted-sessions');
  await picker.getByRole('button', { name: 'Restore Friday home game', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Friday home game', exact: true })).toBeVisible();
  await expect(toast(page)).toContainText('Restored Friday home game');
  state = await current(page);
  expect(state.totals.total_in_minor).toBe('8000');
  expect(bought(state, sam.id)).toBe('8000');
  expect((await call<{ sessions: unknown[] }>(page, '/sessions/deleted')).sessions).toHaveLength(0);
});

test('restores a deleted session from the second page of Recently deleted', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Current game');
  let oldest = '';
  for (let index = 0; index < 32; index++) {
    const created = await call<SessionState>(page, '/sessions', 'POST', { op_id: randomUUID(), name: index === 0 ? 'Oldest deleted' : `Deleted page ${index}`, played_on: '2026-11-10', currency: 'USD' });
    if (index === 0) oldest = created.session.id;
    await call(page, `/sessions/${created.session.id}/delete`, 'POST', { op_id: randomUUID() });
  }
  await page.getByRole('button', { name: 'Switch session', exact: true }).click();
  const picker = page.getByTestId('sessions-screen');
  await picker.getByText('Recently deleted', { exact: true }).click();
  await expect(picker.getByRole('button', { name: 'Restore Oldest deleted', exact: true })).toHaveCount(0);
  await picker.getByRole('button', { name: 'Load more deleted sessions', exact: true }).click();
  await picker.getByRole('button', { name: 'Restore Oldest deleted', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Oldest deleted', exact: true })).toBeVisible();
  expect((await current(page)).session.id).toBe(oldest);
});

async function deletedPlayers(page: Page, count: number) {
  for (let index = 0; index < count; index++) {
    const created = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: `Race player ${index}` });
    await call(page, `/players/${created.player.id}/delete`, 'POST', { op_id: randomUUID() });
  }
}

test.describe('deleted-player paging with routed responses', () => {
  test.use({ serviceWorkers: 'block' });
  test('discards a deleted-player page that started before a restore', async ({ page }) => {
    await createAccount(page);
    await deletedPlayers(page, 32);
    await players(page);
    const list = page.getByTestId('recently-deleted-players');
    await expect(list).toBeVisible();
    await list.getByText('Recently deleted', { exact: true }).click();
    await page.route(url => url.pathname === '/api/players/deleted' && url.searchParams.has('before'), async route => {
      await new Promise(resolve => setTimeout(resolve, 600));
      await route.continue();
    });
    await list.getByRole('button', { name: 'Load more deleted players', exact: true }).click();
    await list.getByRole('button', { name: /^Restore / }).first().click();
    await expect(list.getByText('Race player 31', { exact: true })).toHaveCount(0);
    await expect.poll(async () => {
      const names = await list.locator('.recover-name').allTextContents();
      return names.length === new Set(names).size;
    }).toBe(true);
  });
  test('a retry after a failed page waits for the restored list before appending', async ({ page }) => {
    const account = await createAccount(page);
    await deletedPlayers(page, 32);
    await players(page);
    const list = page.getByTestId('recently-deleted-players');
    await expect(list).toBeVisible();
    await list.getByText('Recently deleted', { exact: true }).click();
    let fail = true;
    await page.route(url => url.pathname === '/api/players/deleted' && url.searchParams.has('before'), route => fail
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Deleted players unavailable' } }) })
      : route.continue());
    await list.getByRole('button', { name: 'Load more deleted players', exact: true }).click();
    await expect(list.getByText('Deleted players unavailable', { exact: true })).toBeVisible();
    await page.route(url => url.pathname === '/api/players/deleted' && !url.searchParams.has('before'), async route => {
      await new Promise(resolve => setTimeout(resolve, 800));
      await route.continue();
    });
    await list.getByRole('button', { name: /^Restore / }).first().click();
    await expect(list.getByText('Deleted players unavailable', { exact: true })).toHaveCount(0);
    fail = false;
    await list.getByRole('button', { name: 'Load more deleted players', exact: true }).click();
    await expect(list.locator('.recover-name')).toHaveCount(31);
  });
  test('shows an error when loading more deleted players fails', async ({ page }) => {
    const account = await createAccount(page);
    await deletedPlayers(page, 32);
    await players(page);
    const list = page.getByTestId('recently-deleted-players');
    await expect(list).toBeVisible();
    await list.getByText('Recently deleted', { exact: true }).click();
    let fail = true;
    await page.route(url => url.pathname === '/api/players/deleted' && url.searchParams.has('before'), route => fail
      ? route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Deleted players unavailable' } }) })
      : route.continue());
    await list.getByRole('button', { name: 'Load more deleted players', exact: true }).click();
    await expect(list.getByText('Deleted players unavailable', { exact: true })).toBeVisible();
    await list.getByRole('button', { name: /^Restore / }).first().click();
    await expect(list.getByText('Deleted players unavailable', { exact: true })).toHaveCount(0);
    fail = false;
    await list.getByRole('button', { name: 'Load more deleted players', exact: true }).click();
    await expect(list.locator('.recover-name')).toHaveCount(31);
  });
});

test.describe('session-list paging with routed responses', () => {
  test.use({ serviceWorkers: 'block' });
  async function friSessions(page: Page, count: number) {
    for (let index = 0; index < count; index++) await call(page, '/sessions', 'POST', { op_id: randomUUID(), name: `Fri game ${index}`, played_on: '2026-11-10', currency: 'USD' });
  }
  test('discards a session page that started before a search change', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Friday current');
    await friSessions(page, 40);
    await page.getByRole('button', { name: 'Switch session', exact: true }).click();
    const picker = page.getByTestId('sessions-screen');
    let release!: () => void;
    const stale = new Promise<void>(resolve => { release = resolve; });
    await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('q') === '' && url.searchParams.has('before'), async route => {
      await new Promise(resolve => setTimeout(resolve, 600));
      await route.continue();
      release();
    });
    await picker.getByRole('button', { name: 'Load more sessions', exact: true }).click();
    await picker.getByLabel('Search sessions', { exact: true }).fill('Fri');
    await expect(picker.getByText(/Fri game 39/)).toBeVisible();
    await stale;
    await page.waitForTimeout(200);
    await expect(picker.getByRole('button', { name: 'Load more sessions', exact: true })).toBeVisible();
  });
  test('ignores a session page failure from before a search change', async ({ page }) => {
    const account = await createAccount(page);
    await newSession(page, 'Friday current');
    await friSessions(page, 40);
    await page.getByRole('button', { name: 'Switch session', exact: true }).click();
    const picker = page.getByTestId('sessions-screen');
    let release!: () => void;
    const stale = new Promise<void>(resolve => { release = resolve; });
    await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('q') === '' && url.searchParams.has('before'), async route => {
      await new Promise(resolve => setTimeout(resolve, 600));
      await route.fulfill({ status: 500, contentType: 'application/json', headers: { 'X-PB-Banker-ID': account.banker.id }, body: JSON.stringify({ error: { code: 'request_failed', message: 'Stale session error' } }) });
      release();
    });
    await picker.getByRole('button', { name: 'Load more sessions', exact: true }).click();
    await picker.getByLabel('Search sessions', { exact: true }).fill('Fri');
    await expect(picker.getByText(/Fri game 39/)).toBeVisible();
    await stale;
    await page.waitForTimeout(200);
    await expect(picker.getByText('Stale session error', { exact: true })).toHaveCount(0);
  });
});


test('an offline buy-in for a session deleted on another device stays listed until discarded', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Older game');
  const friday = await newSession(page, 'Friday home game');
  const sam = await addPlayer(page, 'Sam');
  await page.context().setOffline(true);
  await openMoney(page, sam.id);
  await typeInput(page.getByTestId('money-amount'), '40');
  await page.getByTestId('money-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const unsent = page.getByLabel('Unsent entries', { exact: true });
  await expect(unsent).toContainText('$40.00');
  await call(page, `/sessions/${friday.session.id}/delete`, 'POST', { op_id: randomUUID() });
  await page.context().setOffline(false);
  await expect(unsent.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(unsent).toContainText('$40.00');
  await unsent.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(unsent).toHaveCount(0);
});

test('a roster player can be deleted only once out of every game, with Undo and Recently deleted restore', async ({ page }, info) => {
  await createAccount(page);
  await newSession(page, 'Roster game');
  const jordan = await addPlayer(page, 'Jordan');

  await players(page);
  await page.getByTestId(`roster-player-${jordan.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  const blocked = page.getByRole('dialog', { name: 'Delete player', exact: true });
  await expect(blocked).toContainText('Remove them from their games first');
  await expect(blocked.getByRole('button', { name: 'Confirm delete', exact: true })).toHaveCount(0);
  await blocked.getByRole('button', { name: 'Close sheet', exact: true }).click();

  await page.getByRole('button', { name: 'Back to players', exact: true }).click();
  await table(page);
  await page.getByTestId(`player-${jordan.id}`).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true }).click();
  await expect(page.getByRole('alertdialog', { name: 'Remove player', exact: true })).toContainText('They have no entries.');
  await page.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(toast(page)).toContainText('Removed Jordan');

  await players(page);
  await page.getByTestId(`roster-player-${jordan.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete player', exact: true });
  await expect(confirm).toContainText('Delete Jordan?');
  await expect(confirm).toBeFocused();
  await screen(page, info, 'delete-player-confirm');
  await confirm.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted Jordan');
  await expect(page.getByRole('searchbox', { name: 'Find a player', exact: true })).toBeFocused();
  await expect(page.getByTestId(`roster-player-${jordan.id}`)).toHaveCount(0);
  expect((await call<{ players: { id: string }[] }>(page, '/players')).players.map(row => row.id)).not.toContain(jordan.id);

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toContainText('Restored Jordan');
  await expect(page.getByTestId(`roster-player-${jordan.id}`)).toBeVisible();
  expect((await call<{ players: { id: string }[] }>(page, '/players')).players.map(row => row.id)).toContain(jordan.id);

  await page.getByTestId(`roster-player-${jordan.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted Jordan');
  const recent = page.getByTestId('recently-deleted-players');
  await recent.getByText('Recently deleted (1)', { exact: true }).click();
  await screen(page, info, 'recently-deleted-players');
  await recent.getByRole('button', { name: 'Restore Jordan', exact: true }).click();
  await expect(page.getByTestId(`roster-player-${jordan.id}`)).toBeVisible();
  await expect(recent).toHaveCount(0);
  expect((await call<{ players: { id: string }[] }>(page, '/players')).players.map(row => row.id)).toContain(jordan.id);
});

test('a long name with a nine-digit amount stays fully readable with reachable actions at 320, 375 and 393', async ({ page }, info) => {
  await createAccount(page);
  await newSession(page, 'Readable rows');
  const sam = await addPlayer(page, 'Sam');
  const alexandria = await addPlayer(page, longName);
  await money(page, sam.id, '50', { paid: false });
  const state = await money(page, alexandria.id, '123456789', { paid: false });
  const buy = state.entries.find(entry => entry.player_id === alexandria.id && entry.kind === 'buy_in')!;
  for (const width of [320, 375, 393]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(150);
    const row = page.getByTestId(`player-${alexandria.id}`);
    const name = await row.locator('strong[title]').evaluate(element => ({ text: element.textContent, overflow: getComputedStyle(element).textOverflow, scroll: element.scrollWidth, client: element.clientWidth }));
    expect(name, `name at ${width}`).toMatchObject({ text: longName });
    expect(name.overflow).not.toBe('ellipsis');
    expect(name.scroll, `name at ${width} ${JSON.stringify(name)}`).toBeLessThanOrEqual(name.client);
    const amount = await row.locator('.player-position').evaluate(element => ({ text: element.textContent, scroll: element.scrollWidth, client: element.clientWidth }));
    expect(amount.text).toBe('$123,456,789.00');
    expect(amount.scroll).toBeLessThanOrEqual(amount.client);
    await expect(row.locator('.player-balance')).toHaveText('Owes bank $123,456,789.00');
    const balance = await row.locator('.player-balance').evaluate(element => ({ scroll: element.scrollWidth, client: element.clientWidth, right: element.getBoundingClientRect().right }));
    expect(balance.scroll).toBeLessThanOrEqual(balance.client);
    expect(balance.right).toBeLessThanOrEqual(width);
    for (const action of [`cash-out-${alexandria.id}`, `repeat-buy-in-${alexandria.id}`]) {
      const control = page.getByTestId(action);
      await control.scrollIntoViewIfNeeded();
      await expect(control).toBeInViewport({ ratio: 1 });
      await control.click({ trial: true });
    }
    const label = await activityRow(page, buy.id).locator('.entry-label').evaluate(element => ({ text: element.textContent, scroll: element.scrollWidth, client: element.clientWidth }));
    expect(label.text).toMatch(/^Buy-in/);
    expect(label.scroll).toBeLessThanOrEqual(label.client);
    await page.evaluate(() => scrollTo(0, 0));
    await screen(page, info, `long-name-row-${width}`);
  }
});

test('opening Removed scrolls the Restore row above the toast without a page error', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 320, height: 568 });
  await createAccount(page);
  await newSession(page, 'Removed scroll');
  await addPlayer(page, 'Alice');
  for (const name of ['Bea', 'Cy', 'Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo']) await addPlayer(page, name);
  const last = await addPlayer(page, 'Al');
  await page.getByTestId(`player-${last.id}`).click();
  await page.getByRole('button', { name: 'Remove from game', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(toast(page)).toContainText('Removed Al');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="removed-players"] summary')?.focus({ preventScroll: true }));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  const geometry = await page.evaluate(() => {
    const restore = document.querySelector<HTMLElement>('[data-testid="removed-players"] button');
    const notice = document.querySelector<HTMLElement>('.notice');
    const nav = document.querySelector<HTMLElement>('.bottom-navigation');
    if (!restore) return null;
    const box = restore.getBoundingClientRect();
    return { top: Math.round(box.top), bottom: Math.round(box.bottom), toastTop: notice ? Math.round(notice.getBoundingClientRect().top) : Math.round(innerHeight), navTop: nav ? Math.round(nav.getBoundingClientRect().top) : Math.round(innerHeight) };
  });
  expect(errors).toEqual([]);
  expect(geometry && geometry.top >= 0 && geometry.bottom <= Math.min(geometry.toastTop, geometry.navTop), JSON.stringify(geometry)).toBe(true);
});

test('the Players Restore row and Sign out clear the toast at 320', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 320, height: 568 });
  await createAccount(page);
  await newSession(page, 'Players toast');
  const long = await addPlayer(page, 'Alexandra Montgomery-Whitfield');
  await money(page, long.id, '50');
  await expect(page.getByTestId('saved-confirmation')).toBeVisible();
  const jordan = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Alexandra Montgomery-Whitfield' })).player;
  for (const name of ['Roster One', 'Roster Two', 'Roster Three', 'Roster Four', 'Roster Five', 'Roster Six']) await call(page, '/players', 'POST', { op_id: randomUUID(), display_name: name });
  await players(page);
  await expect(page.locator('[data-testid^="roster-player-"]').first()).toBeVisible();
  await page.waitForTimeout(300);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(300);
  const signOut = await page.evaluate(() => {
    const button = [...document.querySelectorAll<HTMLElement>('button')].find(item => item.textContent?.trim() === 'Sign out');
    const notice = document.querySelector<HTMLElement>('.notice');
    const nav = document.querySelector<HTMLElement>('.bottom-navigation');
    if (!button) return null;
    const box = button.getBoundingClientRect();
    return { top: Math.round(box.top), bottom: Math.round(box.bottom), toastTop: notice ? Math.round(notice.getBoundingClientRect().top) : Math.round(innerHeight), navTop: nav ? Math.round(nav.getBoundingClientRect().top) : Math.round(innerHeight) };
  });
  expect(signOut && signOut.top >= 0 && signOut.bottom <= Math.min(signOut.toastTop, signOut.navTop), JSON.stringify(signOut)).toBe(true);
  await page.getByTestId(`roster-player-${jordan.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Delete player', exact: true }).getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted Alexandra Montgomery-Whitfield');
  await expect(page.getByTestId('recently-deleted-players')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="recently-deleted-players"] summary')?.focus({ preventScroll: true }));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  const restore = await page.evaluate(() => {
    const button = document.querySelector<HTMLElement>('[data-testid="recently-deleted-players"] button');
    const notice = document.querySelector<HTMLElement>('.notice');
    const nav = document.querySelector<HTMLElement>('.bottom-navigation');
    if (!button) return null;
    const box = button.getBoundingClientRect();
    return { top: Math.round(box.top), bottom: Math.round(box.bottom), toastTop: notice ? Math.round(notice.getBoundingClientRect().top) : Math.round(innerHeight), navTop: nav ? Math.round(nav.getBoundingClientRect().top) : Math.round(innerHeight) };
  });
  expect(errors).toEqual([]);
  expect(restore && restore.top >= 0 && restore.bottom <= Math.min(restore.toastTop, restore.navTop), JSON.stringify(restore)).toBe(true);
});

async function expectFocusRecovered(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return !!active && active !== document.body && active !== document.documentElement && !active.closest('.notice');
  })).toBe(true);
}

test('destructive paths keep on cancel, show unsettled sums, restore exact order and totals, explain disabled states and recover focus', async ({ page }) => {
  const originalViewport = page.viewportSize();
  await createAccount(page);
  await newSession(page, 'Older game');
  await newSession(page, 'Safety order game');
  const sam = await addPlayer(page, 'Sam');
  const priya = await addPlayer(page, 'Priya');
  await money(page, sam.id, '50', { paid: true, method: 'cash' });
  await money(page, sam.id, '80', { kind: 'Cash out', paid: false });
  let state = await money(page, priya.id, '100', { paid: false });
  const samBuy = state.entries.find(entry => entry.player_id === sam.id && entry.kind === 'buy_in')!;

  await activityRow(page, samBuy.id).getByRole('button').click();
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  const entryConfirm = page.getByRole('alertdialog', { name: 'Delete entry', exact: true });
  await expect(entryConfirm).toContainText("Delete Sam's $50.00 buy-in?");
  await expect(entryConfirm).toContainText('Not settled after delete: $130.00 you owe.');
  await entryConfirm.getByRole('button', { name: 'Keep entry', exact: true }).click();
  await expect(entryConfirm).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete entry', exact: true })).toBeFocused();
  expect((await current(page)).revision).toBe(state.revision);

  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted buy-in · Sam · $50.00');
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toContainText('Restored buy-in · Sam · $50.00');
  state = await current(page);
  const restoredOnce = state.entries.find(entry => entry.restores_entry_id === samBuy.id)!;
  expect(state.totals.total_in_minor).toBe('15000');
  expect(state.totals.total_out_minor).toBe('8000');
  expect(state.players.find(player => player.id === sam.id)).toMatchObject({ state: 'cashed_out', bought_in_minor: '5000', cashed_out_minor: '8000', result_minor: '3000', balance_minor: '-8000' });
  await expect(activityRow(page, restoredOnce.id).getByRole('button')).toBeFocused();

  await activityRow(page, restoredOnce.id).getByRole('button').click();
  await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted buy-in · Sam · $50.00');
  await page.context().setOffline(true);
  await activityRow(page, restoredOnce.id).getByRole('button', { name: /^Deleted Buy-in \$50\.00 · Sam · / }).click();
  const restoreEntrySheet = page.getByRole('dialog', { name: 'Deleted entry', exact: true });
  await expect(restoreEntrySheet.getByRole('button', { name: 'Restore entry', exact: true })).toBeDisabled();
  await expect(restoreEntrySheet).toContainText('Reconnect to restore.');
  await page.context().setOffline(false);
  await expect(restoreEntrySheet.getByRole('button', { name: 'Restore entry', exact: true })).toBeEnabled();
  await restoreEntrySheet.getByRole('button', { name: 'Restore entry', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(toast(page)).toContainText('Restored buy-in · Sam · $50.00');
  state = await current(page);
  const restoredTwice = state.entries.find(entry => entry.restores_entry_id === restoredOnce.id)!;
  expect(state.totals.total_in_minor).toBe('15000');
  expect(state.players.find(player => player.id === sam.id)).toMatchObject({ state: 'cashed_out', bought_in_minor: '5000', result_minor: '3000' });
  await expect(activityRow(page, restoredTwice.id).getByRole('button')).toBeFocused();

  await page.getByTestId(`player-${priya.id}`).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true }).click();
  const seatConfirm = page.getByRole('alertdialog', { name: 'Remove player', exact: true });
  await expect(seatConfirm).toContainText('Not settled yet: $100.00 owed to you.');
  await seatConfirm.getByRole('button', { name: 'Keep player', exact: true }).click();
  await expect(seatConfirm).toHaveCount(0);
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true })).toBeFocused();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(toast(page)).toContainText('Removed Priya');
  await expectFocusRecovered(page);
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toContainText('Restored Priya');
  await expect(page.getByTestId(`player-${priya.id}`)).toBeFocused();
  expect((await current(page)).totals.total_in_minor).toBe('15000');

  await page.getByTestId(`player-${priya.id}`).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove from game', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm remove', exact: true }).click();
  await expect(toast(page)).toContainText('Removed Priya');
  await page.context().setOffline(true);
  const removed = page.getByTestId('removed-players');
  await removed.getByText('Removed (1)', { exact: true }).click();
  await expect(removed.getByRole('button', { name: 'Restore Priya', exact: true })).toBeDisabled();
  await expect(removed).toContainText('Reconnect to restore.');
  await page.context().setOffline(false);
  await expect(removed.getByRole('button', { name: 'Restore Priya', exact: true })).toBeEnabled();
  await removed.getByRole('button', { name: 'Restore Priya', exact: true }).click();
  await expect(page.getByTestId(`player-${priya.id}`)).toBeFocused();
  expect((await current(page)).totals.total_in_minor).toBe('15000');

  const devon = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Devon' })).player;
  await players(page);
  await page.getByTestId(`roster-player-${priya.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  const refused = page.getByRole('dialog', { name: 'Delete player', exact: true });
  await expect(refused).toContainText('Remove them from their games first');
  await expect(refused).toContainText('Not settled yet: $100.00 owed to you.');
  await expect(refused.getByRole('button', { name: 'Confirm delete', exact: true })).toHaveCount(0);
  await refused.getByRole('button', { name: 'Close sheet', exact: true }).click();
  await page.getByRole('button', { name: 'Back to players', exact: true }).click();

  await page.getByTestId(`roster-player-${devon.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  const rosterConfirm = page.getByRole('alertdialog', { name: 'Delete player', exact: true });
  await rosterConfirm.getByRole('button', { name: 'Keep player', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete player', exact: true })).toBeFocused();
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  await expect(rosterConfirm.getByRole('button', { name: 'Confirm delete', exact: true })).toBeDisabled();
  await expect(rosterConfirm).toContainText('Reconnect to delete this player.');
  await page.context().setOffline(false);
  await expect(rosterConfirm.getByRole('button', { name: 'Confirm delete', exact: true })).toBeEnabled();
  await rosterConfirm.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted Devon');
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toContainText('Restored Devon');
  await expect(page.getByTestId(`roster-player-${devon.id}`)).toBeVisible();
  await expectFocusRecovered(page);

  await page.getByTestId(`roster-player-${devon.id}`).click();
  await page.getByRole('button', { name: 'Delete player', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(toast(page)).toContainText('Deleted Devon');
  const recentPlayers = page.getByTestId('recently-deleted-players');
  await page.context().setOffline(true);
  await recentPlayers.getByText('Recently deleted (1)', { exact: true }).click();
  await expect(recentPlayers.getByRole('button', { name: 'Restore Devon', exact: true })).toBeDisabled();
  await expect(recentPlayers).toContainText('Reconnect to restore deleted players.');
  await page.context().setOffline(false);
  await expect(recentPlayers.getByRole('button', { name: 'Restore Devon', exact: true })).toBeEnabled();
  await recentPlayers.getByRole('button', { name: 'Restore Devon', exact: true }).click();
  await expect(page.getByTestId(`roster-player-${devon.id}`)).toBeVisible();
  await expectFocusRecovered(page);

  await table(page);
  await menu(page, 'Delete session');
  const sessionConfirm = page.getByRole('alertdialog', { name: 'Delete session', exact: true });
  await expect(sessionConfirm).toContainText('Not settled yet: $100.00 owed to you, $80.00 you owe.');
  if (originalViewport) {
    await page.setViewportSize({ width: Math.min(originalViewport.width, 393), height: 380 });
    await expect(sessionConfirm.getByRole('button', { name: 'Keep session', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(sessionConfirm.getByRole('button', { name: 'Confirm delete', exact: true })).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(originalViewport);
  }
  await sessionConfirm.getByRole('button', { name: 'Keep session', exact: true }).click();
  await expect(sessionConfirm).toHaveCount(0);
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Delete session', exact: true })).toBeFocused();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete session', exact: true }).click();
  await sessionConfirm.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Older game', exact: true })).toBeVisible();
  await expectFocusRecovered(page);
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Safety order game', exact: true })).toBeVisible();
  await expectFocusRecovered(page);
  expect((await current(page)).totals.total_in_minor).toBe('15000');

  await menu(page, 'Delete session');
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Older game', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Switch session', exact: true }).click();
  const picker = page.getByTestId('sessions-screen');
  await expect(picker.getByTestId('recently-deleted-sessions')).toBeVisible();
  await page.context().setOffline(true);
  await picker.getByText('Recently deleted (1)', { exact: true }).click();
  const recentSessions = picker.getByTestId('recently-deleted-sessions');
  await expect(recentSessions.getByRole('button', { name: 'Restore Safety order game', exact: true })).toBeDisabled();
  await expect(recentSessions).toContainText('Reconnect to restore.');
  await page.context().setOffline(false);
  await expect(recentSessions.getByRole('button', { name: 'Restore Safety order game', exact: true })).toBeEnabled();
  await recentSessions.getByRole('button', { name: 'Restore Safety order game', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Safety order game', exact: true })).toBeVisible();
  await expectFocusRecovered(page);
  expect((await current(page)).totals.total_in_minor).toBe('15000');
});

test.describe('stale state and lost-reply recovery across destructive paths', () => {
  test.use({ serviceWorkers: 'block' });

  async function dropFirstCommittedPost(page: Page, path: string) {
    const opIds: string[] = [];
    let dropped = false;
    const matcher = (url: URL) => url.pathname === path;
    await page.route(matcher, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      const body = route.request().postDataJSON() as { op_id?: string };
      if (body.op_id) opIds.push(body.op_id);
      if (!dropped) {
        dropped = true;
        await route.fetch();
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    return { opIds, stop: () => page.unroute(matcher) };
  }

  test('handles cross-tab stale state without crashes and replays lost replies with the same op_id', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Older game');
    const created = await newSession(page, 'Stale safety game');
    const sessionId = created.session.id;
    const sam = await addPlayer(page, 'Sam');
    let state = await money(page, sam.id, '50', { paid: false });
    const samBuy = state.entries.find(entry => entry.player_id === sam.id && entry.kind === 'buy_in')!;

    await page.getByTestId(`player-${sam.id}`).click();
    await call(page, `/sessions/${sessionId}/players/${sam.id}/remove`, 'POST', { op_id: randomUUID() });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    const playerDialog = page.getByRole('dialog');
    await expect(playerDialog).toContainText('Player removed from this game');
    await expect(playerDialog.getByRole('alert')).toBeFocused();
    await expect(playerDialog.getByRole('button', { name: 'Confirm remove', exact: true })).toHaveCount(0);
    await playerDialog.getByRole('button', { name: 'Close sheet', exact: true }).click();

    state = await call<SessionState>(page, `/sessions/${sessionId}/players/${sam.id}/restore`, 'POST', { op_id: randomUUID() });
    const activeBuy = state.entries.find(entry => entry.player_id === sam.id && entry.kind === 'buy_in' && entry.restores_entry_id === samBuy.id)!;
    await call(page, `/sessions/${sessionId}/entries/${activeBuy.id}/void`, 'POST', { op_id: randomUUID() });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    await activityRow(page, activeBuy.id).getByRole('button', { name: /^Deleted Buy-in \$50\.00 · Sam · / }).click();
    const restoreDialog = page.getByRole('dialog', { name: 'Deleted entry', exact: true });
    state = await call<SessionState>(page, `/sessions/${sessionId}/entries/${activeBuy.id}/restore`, 'POST', { op_id: randomUUID() });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    await expect(restoreDialog.getByRole('button', { name: 'Restore entry', exact: true })).toBeDisabled();
    await expect(restoreDialog).toContainText('This entry has already been restored.');
    await restoreDialog.getByRole('button', { name: 'Close sheet', exact: true }).click();

    const latestBuy = state.entries.find(entry => entry.restores_entry_id === activeBuy.id)!;
    const paidBuyState = await money(page, sam.id, '25', { paid: true, method: 'cash' });
    const paidBuy = paidBuyState.entries.find(entry => entry.player_id === sam.id && entry.kind === 'buy_in' && entry.amount_minor === '2500')!;
    await activityRow(page, paidBuy.id).getByRole('button').click();
    await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
    const voidedEntryConfirm = page.getByRole('alertdialog', { name: 'Delete entry', exact: true });
    await expect(voidedEntryConfirm).toContainText('Not settled after delete:');
    await call(page, `/sessions/${sessionId}/entries/${paidBuy.id}/void`, 'POST', { op_id: randomUUID() });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    await expect(voidedEntryConfirm.getByRole('button', { name: 'Confirm delete', exact: true })).toBeDisabled();
    await expect(voidedEntryConfirm).toContainText('This entry is no longer active.');
    await expect(voidedEntryConfirm).not.toContainText('Not settled after delete:');
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();

    await activityRow(page, latestBuy.id).getByRole('button').click();
    await page.getByRole('button', { name: 'Delete entry', exact: true }).click();
    const cashState = await call<SessionState>(page, `/sessions/${sessionId}/entries`, 'POST', { op_id: randomUUID(), player_id: sam.id, kind: 'cash_out', amount_minor: '5000', paid_now: false, occurred_at: state.server_now });
    await call(page, `/sessions/${sessionId}/close`, 'POST', { op_id: randomUUID(), expected_revision: cashState.revision, accept_discrepancy_minor: '0' });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    const staleEntryConfirm = page.getByRole('alertdialog', { name: 'Delete entry', exact: true });
    await expect(staleEntryConfirm.getByRole('button', { name: 'Confirm delete', exact: true })).toBeDisabled();
    await expect(staleEntryConfirm).toContainText('Reopen this session to delete entries.');
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await call(page, `/sessions/${sessionId}/reopen`, 'POST', { op_id: randomUUID(), reason: 'Continue checks' });

    const devon = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Devon' })).player;
    const casey = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: randomUUID(), display_name: 'Casey' })).player;
    await players(page);
    await page.getByTestId(`roster-player-${casey.id}`).click();
    await page.getByRole('button', { name: 'Delete player', exact: true }).click();
    await call(page, `/players/${casey.id}/delete`, 'POST', { op_id: randomUUID() });
    await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    const alreadyDeleted = page.getByRole('dialog', { name: 'Delete player', exact: true });
    await expect(alreadyDeleted).toContainText('Player already deleted');
    await expect(alreadyDeleted.getByRole('alert')).toBeFocused();
    await expect(page.getByText(/Record not found/)).toHaveCount(0);
    await alreadyDeleted.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await expect(page.getByRole('searchbox', { name: 'Find a player', exact: true })).toBeFocused();
    await expect(page.getByText(/Record not found/)).toHaveCount(0);

    await page.getByTestId(`roster-player-${devon.id}`).click();
    await page.getByRole('button', { name: 'Delete player', exact: true }).click();
    await call(page, `/sessions/${sessionId}/players`, 'POST', { op_id: randomUUID(), player_id: devon.id });
    await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    const staleRoster = page.getByRole('dialog', { name: 'Delete player', exact: true });
    await expect(staleRoster).toContainText('Remove them from their games first');
    await expect(staleRoster.getByRole('alert')).toBeFocused();
    await expect(staleRoster.getByRole('button', { name: 'Confirm delete', exact: true })).toHaveCount(0);
    await staleRoster.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await call(page, `/sessions/${sessionId}/players/${devon.id}/remove`, 'POST', { op_id: randomUUID() });
    await page.getByRole('button', { name: 'Back to players', exact: true }).click();

    await page.getByTestId(`roster-player-${devon.id}`).click();
    await page.getByRole('button', { name: 'Delete player', exact: true }).click();
    const deletePlayer = await dropFirstCommittedPost(page, `/api/players/${devon.id}/delete`);
    await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    await expect(page.getByRole('alertdialog', { name: 'Delete player', exact: true })).toContainText('Could not confirm player deletion');
    await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    await expect(toast(page)).toContainText('Deleted Devon');
    expect(deletePlayer.opIds).toHaveLength(2);
    expect(deletePlayer.opIds[1]).toBe(deletePlayer.opIds[0]);

    const restorePlayer = await dropFirstCommittedPost(page, `/api/players/${devon.id}/restore`);
    const recentPlayers = page.getByTestId('recently-deleted-players');
    await recentPlayers.getByText('Recently deleted (2)', { exact: true }).click();
    await recentPlayers.getByRole('button', { name: 'Restore Devon', exact: true }).click();
    await expect(recentPlayers).toContainText('Could not confirm player restore');
    await recentPlayers.getByRole('button', { name: 'Restore Devon', exact: true }).click();
    await expect(page.getByTestId(`roster-player-${devon.id}`)).toBeVisible();
    expect(restorePlayer.opIds).toHaveLength(2);
    expect(restorePlayer.opIds[1]).toBe(restorePlayer.opIds[0]);

    await deletePlayer.stop();
    await restorePlayer.stop();
    const secondDeleteOps: string[] = [];
    const secondDeleteMatcher = (url: URL) => url.pathname === `/api/players/${devon.id}/delete`;
    await page.route(secondDeleteMatcher, async route => {
      const body = route.request().postDataJSON() as { op_id?: string };
      if (body.op_id) secondDeleteOps.push(body.op_id);
      await route.continue();
    });
    await page.getByTestId(`roster-player-${devon.id}`).click();
    await page.getByRole('button', { name: 'Delete player', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    await expect(toast(page)).toContainText('Deleted Devon');
    expect(secondDeleteOps).toHaveLength(1);
    expect(secondDeleteOps[0]).not.toBe(deletePlayer.opIds[0]);
    expect((await call<{ players: { id: string }[] }>(page, '/players')).players.map(row => row.id)).not.toContain(devon.id);
    await page.unroute(secondDeleteMatcher);

    await table(page);
    await call(page, `/sessions/${sessionId}/entries/${latestBuy.id}/void`, 'POST', { op_id: randomUUID() });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    await activityRow(page, latestBuy.id).getByRole('button', { name: /^Deleted Buy-in \$50\.00 · Sam · / }).click();
    // Abort background ?since= polls during two-click lost-reply checks so polling cannot auto-reconcile before retry (Playwright WebKit rejects 3xx route.fulfill).
    const holdPolls = (url: URL) => url.pathname === `/api/sessions/${sessionId}` && url.searchParams.has('since');
    await page.route(holdPolls, route => route.abort('failed'));
    const restoreEntry = await dropFirstCommittedPost(page, `/api/sessions/${sessionId}/entries/${latestBuy.id}/restore`);
    await page.getByRole('button', { name: 'Restore entry', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Deleted entry', exact: true })).toContainText('Could not confirm restore');
    await page.getByRole('button', { name: 'Restore entry', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(toast(page)).toContainText('Restored buy-in · Sam · $50.00');
    expect(restoreEntry.opIds).toHaveLength(2);
    expect(restoreEntry.opIds[1]).toBe(restoreEntry.opIds[0]);

    await page.unroute(holdPolls);
    await call(page, `/sessions/${sessionId}/players/${sam.id}/remove`, 'POST', { op_id: randomUUID() });
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    const removed = page.getByTestId('removed-players');
    await removed.getByText('Removed (2)', { exact: true }).click();
    await page.route(holdPolls, route => route.abort('failed'));
    const restoreSeat = await dropFirstCommittedPost(page, `/api/sessions/${sessionId}/players/${sam.id}/restore`);
    await removed.getByRole('button', { name: 'Restore Sam', exact: true }).click();
    await expect(removed).toContainText('Could not confirm restore');
    await removed.getByRole('button', { name: 'Restore Sam', exact: true }).click();
    await expect(page.getByTestId(`player-${sam.id}`)).toBeVisible();
    expect(restoreSeat.opIds).toHaveLength(2);
    expect(restoreSeat.opIds[1]).toBe(restoreSeat.opIds[0]);
    await page.unroute(holdPolls);

    const deleteSessionOps: string[] = [];
    let deleteCommitted = false;
    let allowDeleteReplay = false;
    await page.route(url => url.pathname === `/api/sessions/${sessionId}/delete`, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      const body = route.request().postDataJSON() as { op_id?: string };
      if (!deleteCommitted) {
        deleteCommitted = true;
        if (body.op_id) deleteSessionOps.push(body.op_id);
        await route.fetch();
        await route.abort('failed');
        return;
      }
      if (!allowDeleteReplay) { await route.abort('failed'); return; }
      if (body.op_id) deleteSessionOps.push(body.op_id);
      await route.continue();
    });
    await menu(page, 'Delete session');
    await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
    const unsent = page.getByLabel('Unsent entries', { exact: true });
    await expect(unsent.getByRole('button', { name: 'Check saved entry', exact: true })).toBeVisible();
    const poll404 = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${sessionId}` && response.status() === 404);
    await page.evaluate(() => window.dispatchEvent(new Event('pb-session-stale')));
    await poll404;
    await expect(page.getByText(/Session not found/)).toHaveCount(0);
    await expect(unsent.getByRole('button', { name: 'Check saved entry', exact: true })).toBeVisible();
    allowDeleteReplay = true;
    await unsent.getByRole('button', { name: 'Check saved entry', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Older game', exact: true })).toBeVisible();
    await expect(toast(page)).toContainText('Deleted Stale safety game');
    expect(deleteSessionOps).toHaveLength(2);
    expect(deleteSessionOps[1]).toBe(deleteSessionOps[0]);

    await page.getByRole('button', { name: 'Switch session', exact: true }).click();
    const picker = page.getByTestId('sessions-screen');
    const recentSessions = picker.getByTestId('recently-deleted-sessions');
    await recentSessions.getByText('Recently deleted (1)', { exact: true }).click();
    const restoreSession = await dropFirstCommittedPost(page, `/api/sessions/${sessionId}/restore`);
    await recentSessions.getByRole('button', { name: 'Restore Stale safety game', exact: true }).click();
    await expect(recentSessions).toContainText('Could not confirm restore');
    await recentSessions.getByRole('button', { name: 'Restore Stale safety game', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Stale safety game', exact: true })).toBeVisible();
    expect(restoreSession.opIds).toHaveLength(2);
    expect(restoreSession.opIds[1]).toBe(restoreSession.opIds[0]);
  });
});
