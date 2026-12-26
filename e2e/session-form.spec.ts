import { readdir } from 'node:fs/promises';
import { build } from 'vite';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, closeSession, createAccount, current, menu, money, openNewSession, workspaceReady } from './helpers';
import { typeInput } from './input';

// Session setup spec: creation with and without a roster, Show all, Select all/Clear, new names, and zero money or timer start.
test('creates sessions without a roster and with saved plus new players, keeping Show all, Select all and zero initial money', async ({ page }) => {
  await createAccount(page);
  const firstForm = await openNewSession(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(firstForm.getByText('You can seat players now or when they arrive.', { exact: true })).toBeVisible();
  await typeInput(firstForm.getByLabel('Session name', { exact: true }), 'Solo opening');
  await typeInput(firstForm.getByLabel('Session date', { exact: true }), '2026-11-10');
  await typeInput(firstForm.getByLabel('Location', { exact: true }), 'Home');
  await typeInput(firstForm.getByLabel('Game', { exact: true }), "Hold'em");
  await typeInput(firstForm.getByLabel('Big blind', { exact: true }), '2');
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Solo opening', exact: true })).toBeVisible();
  const emptySaved = await current(page);
  expect(emptySaved.session).toMatchObject({ name: 'Solo opening', played_on: '2026-11-10', currency: 'USD', location: 'Home', game: "Hold'em", big_blind_minor: '200', started_at: null });
  expect(emptySaved.players).toEqual([]);
  expect(emptySaved.entries).toEqual([]);
  expect(emptySaved.totals.total_in_minor).toBe('0');

  await openNewSession(page);
  const dialog = page.getByRole('dialog', { name: 'New session', exact: true });
  await expect(dialog.getByText('No saved players yet. Add someone now or after creating the session.', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  const rosterIds: Record<string, string> = {};
  for (let index = 1; index <= 14; index++) {
    const name = `Player ${String(index).padStart(2, '0')}`;
    const { player } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: name });
    rosterIds[name] = player.id;
  }

  await openNewSession(page);
  await expect(dialog.locator('#past-locations option').filter({ hasText: 'Home' })).toHaveCount(1);
  await expect(dialog.locator('#past-games option').filter({ hasText: "Hold'em" })).toHaveCount(1);
  await expect(dialog.locator('[data-testid^="setup-roster-"]')).toHaveCount(12);
  await dialog.getByRole('button', { name: 'Show all (14)', exact: true }).click();
  await expect(dialog.locator('[data-testid^="setup-roster-"]')).toHaveCount(14);
  await dialog.getByRole('button', { name: 'Select all (14)', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Players · 14', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Players', exact: true })).toBeVisible();

  await dialog.getByTestId(`setup-roster-${rosterIds['Player 01']}`).click();
  await dialog.getByTestId(`setup-roster-${rosterIds['Player 14']}`).click();
  await dialog.getByRole('button', { name: 'Show fewer', exact: true }).click();
  await expect(dialog.getByTestId(`setup-roster-${rosterIds['Player 14']}`)).toBeVisible();
  await expect(dialog.getByTestId(`setup-roster-${rosterIds['Player 13']}`)).toHaveCount(0);

  await dialog.getByTestId('setup-add-player').click();
  await typeInput(dialog.getByLabel('New player name', { exact: true }), 'Nora');
  await dialog.getByRole('button', { name: 'Add to roster', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Players · 3', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Nora, new player', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Roster Friday');
  await typeInput(dialog.getByLabel('Session date', { exact: true }), '2026-11-14');
  await dialog.getByLabel('Currency', { exact: true }).selectOption('JPY');
  await typeInput(dialog.getByLabel('Big blind', { exact: true }), '500');
  await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Roster Friday', exact: true })).toBeVisible();

  const saved = await current(page);
  expect(saved.session).toMatchObject({ name: 'Roster Friday', played_on: '2026-11-14', currency: 'JPY', big_blind_minor: '500', started_at: null });
  expect(saved.players.map(player => player.display_name).sort()).toEqual(['Nora', 'Player 01', 'Player 14']);
  expect(saved.players.filter(player => player.id === rosterIds['Player 01'] || player.id === rosterIds['Player 14'])).toHaveLength(2);
  expect(saved.entries).toEqual([]);
  expect(saved.totals.total_in_minor).toBe('0');
});

// Session setup spec: same-name saved roster distinction and NFKC duplicate review with different-person safeguard.
test('distinguishes same-name saved players and requires different-person confirmation for duplicates', async ({ page }) => {
  await createAccount(page);
  const first = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Alex' })).player.id;
  const second = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Ａlex' })).player.id;
  await call(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Maya' });

  await page.reload();
  await workspaceReady(page);
  const form = await openNewSession(page);
  const firstChoice = form.getByTestId(`setup-roster-${first}`);
  const secondChoice = form.getByTestId(`setup-roster-${second}`);
  await expect(firstChoice).toHaveText(`Alex · ${first.slice(0, 8)}`);
  await expect(secondChoice).toHaveText(`Ａlex · ${second.slice(0, 8)}`);

  await form.getByTestId('setup-add-player').click();
  await typeInput(form.getByLabel('New player name', { exact: true }), 'alex');
  await expect(form.getByText('2 players named alex are already on the roster.', { exact: false })).toBeVisible();
  await expect(form.getByRole('button', { name: 'Add to roster', exact: true })).toBeDisabled();
  await form.getByRole('button', { name: `Select Alex · ${first.slice(0, 8)}`, exact: true }).click();
  await expect(firstChoice).toHaveAttribute('aria-pressed', 'true');

  await form.getByTestId('setup-add-player').click();
  await typeInput(form.getByLabel('New player name', { exact: true }), 'Alex');
  await form.getByRole('button', { name: `Keep Alex · ${first.slice(0, 8)} selected`, exact: true }).click();
  await expect(firstChoice).toHaveAttribute('aria-pressed', 'true');

  await form.getByTestId('setup-add-player').click();
  await typeInput(form.getByLabel('New player name', { exact: true }), 'Alex');
  await expect(form.getByRole('button', { name: 'Add to roster', exact: true })).toBeDisabled();
  await form.getByLabel('Add as a different person', { exact: true }).check();
  await form.getByRole('button', { name: 'Add to roster', exact: true }).click();
  await expect(form.getByRole('heading', { name: 'Players · 2', exact: true })).toBeVisible();

  await typeInput(form.getByLabel('Session name', { exact: true }), 'Same-name table');
  await typeInput(form.getByLabel('Session date', { exact: true }), '2026-11-15');
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Same-name table', exact: true })).toBeVisible();

  const saved = await current(page);
  expect(saved.players).toHaveLength(2);
  expect(saved.players.map(player => player.display_name)).toEqual(['Alex', 'Alex']);
  expect(saved.players.some(player => player.id === first)).toBe(true);
  expect(new Set(saved.players.map(player => player.id)).size).toBe(2);
  expect(saved.players.some(player => player.id === second)).toBe(false);
  expect(saved.entries).toEqual([]);
});

test.describe('Atomic multi-player creation, failed-seat rollback, and retry idempotency', () => {
  test.use({ serviceWorkers: 'block' });

  // Intent (POB-37 / POB-26 Repair 6): a nine-player game takes one request; a failed seat saves nothing;
  // a retry never creates a second game.
  test('creates a nine-player game in one request, saves nothing on a failed seat, and retries without creating a second game', async ({ page }) => {
    const account = await createAccount(page);
    const rosterIds: string[] = [];
    for (let index = 1; index <= 7; index++) {
      const displayName = `Seat ${String(index).padStart(2, '0')}`;
      const { player } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: displayName });
      rosterIds.push(player.id);
    }

    await page.reload();
    await workspaceReady(page);
    const firstForm = await openNewSession(page);
    await typeInput(firstForm.getByLabel('Session name', { exact: true }), 'Inline nine-player');
    await typeInput(firstForm.getByLabel('Session date', { exact: true }), '2026-11-14');
    for (const id of rosterIds) await firstForm.getByTestId(`setup-roster-${id}`).click();
    for (const extra of ['Nora', 'Sam']) {
      await firstForm.getByTestId('setup-add-player').click();
      await typeInput(firstForm.getByLabel('New player name', { exact: true }), extra);
      await firstForm.getByRole('button', { name: 'Add to roster', exact: true }).click();
    }
    await expect(firstForm.getByRole('heading', { name: 'Players · 9', exact: true })).toBeVisible();

    const inlineRequests: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const recordInline = (request: { method: () => string; url: () => string; postDataJSON: () => unknown }) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith('/api/')) return;
      inlineRequests.push({
        method: request.method(),
        path: url.pathname,
        body: request.method() === 'POST' ? request.postDataJSON() as Record<string, unknown> : undefined,
      });
    };
    page.on('request', recordInline);
    await page.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Inline nine-player', exact: true })).toBeVisible();
    await expect(page.locator('[data-player]')).toHaveCount(9);
    page.off('request', recordInline);

    expect(inlineRequests.filter(item => item.method === 'POST' && item.path === '/api/sessions')).toHaveLength(1);
    expect(inlineRequests.filter(item => item.method === 'POST' && /^\/api\/sessions\/[^/]+\/players$/.test(item.path))).toHaveLength(0);
    expect(inlineRequests.filter(item => item.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(item.path))).toHaveLength(0);
    expect(inlineRequests.find(item => item.method === 'POST' && item.path === '/api/sessions')?.body).toMatchObject({
      player_ids: rosterIds,
      new_player_names: ['Nora', 'Sam'],
    });
    const inlineSaved = await current(page);
    expect(inlineSaved.players.map(player => player.display_name)).toEqual(['Seat 01', 'Seat 02', 'Seat 03', 'Seat 04', 'Seat 05', 'Seat 06', 'Seat 07', 'Nora', 'Sam']);
    expect(inlineSaved.entries).toEqual([]);
    expect(inlineSaved.session.started_at).toBeNull();

    // Follow-on 9-player game from New session sheet also takes one request.
    const dialog = await openNewSession(page);
    await expect(dialog.getByRole('button', { name: 'Select all (9)', exact: true })).toBeVisible();
    await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Sheet nine-player');
    await dialog.getByRole('button', { name: 'Select all (9)', exact: true }).click();
    const sheetRequests: { method: string; path: string }[] = [];
    const recordSheet = (request: { method: () => string; url: () => string }) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith('/api/')) return;
      sheetRequests.push({ method: request.method(), path: url.pathname });
    };
    page.on('request', recordSheet);
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Sheet nine-player', exact: true })).toBeVisible();
    await expect(page.locator('[data-player]')).toHaveCount(9);
    page.off('request', recordSheet);

    expect(sheetRequests.filter(item => item.method === 'POST' && item.path === '/api/sessions')).toHaveLength(1);
    expect(sheetRequests.filter(item => item.method === 'POST' && /^\/api\/sessions\/[^/]+\/players$/.test(item.path))).toHaveLength(0);
    expect(sheetRequests.filter(item => item.method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(item.path))).toHaveLength(0);

    // Failed seat saves nothing: deleting a chosen player before submit rolls back the whole create
    // (0 games created, 0 new players created), keeps the form editable, and offers Remove unavailable.
    const removable = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Temporary Guest' })).player.id;
    await openNewSession(page);
    await expect(dialog.getByTestId(`setup-roster-${removable}`)).toBeVisible();
    await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Atomic seat rollback');
    await dialog.getByTestId(`setup-roster-${rosterIds[0]}`).click();
    await dialog.getByTestId(`setup-roster-${removable}`).click();
    await dialog.getByTestId('setup-add-player').click();
    await typeInput(dialog.getByLabel('New player name', { exact: true }), 'Ghost New Player');
    await dialog.getByRole('button', { name: 'Add to roster', exact: true }).click();

    await call(page, `/players/${removable}/delete`, 'POST', { op_id: crypto.randomUUID() });
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(dialog.getByRole('alert').first()).toBeVisible();
    await expect(dialog.getByLabel('Session name', { exact: true })).toHaveValue('Atomic seat rollback');
    await expect(dialog.getByText('1 selected player is no longer on the roster.', { exact: true })).toBeVisible();

    const afterFailSessions = await call<{ sessions: { name: string }[] }>(page, '/sessions');
    expect(afterFailSessions.sessions.some(session => session.name === 'Atomic seat rollback')).toBe(false);
    const afterFailPlayers = await call<{ players: { display_name: string }[] }>(page, '/players?minimal=1');
    expect(afterFailPlayers.players.some(player => player.display_name === 'Ghost New Player')).toBe(false);

    await dialog.getByRole('button', { name: 'Remove unavailable', exact: true }).click();
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Atomic seat rollback', exact: true })).toBeVisible();
    const recoveredAfterFail = await current(page);
    expect(recoveredAfterFail.players.map(player => player.display_name)).toEqual(['Seat 01', 'Ghost New Player']);

    // Retry after a dropped 200 response or transient 500 replays the exact POST /api/sessions with players
    // and never creates a second game or duplicate new players.
    let dropCreateOnce = true;
    const frozenBodies: { op_id: string; player_ids?: string[]; new_player_names?: string[] }[] = [];
    let seatPostsDuringRetry = 0;
    await page.route('**/api/sessions/*/players', async route => {
      if (route.request().method() === 'POST') seatPostsDuringRetry += 1;
      await route.continue();
    });
    await page.route('**/api/sessions', async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      frozenBodies.push(route.request().postDataJSON());
      if (!dropCreateOnce) { await route.continue(); return; }
      dropCreateOnce = false;
      expect((await route.fetch()).status()).toBe(200);
      await route.abort('failed');
    });

    await openNewSession(page);
    await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Frozen with roster');
    await dialog.getByTestId(`setup-roster-${rosterIds[0]}`).click();
    await dialog.getByTestId(`setup-roster-${rosterIds[1]}`).click();
    await dialog.getByTestId('setup-add-player').click();
    await typeInput(dialog.getByLabel('New player name', { exact: true }), 'Retry New');
    await dialog.getByRole('button', { name: 'Add to roster', exact: true }).click();
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Check saved result', exact: true })).toBeEnabled();

    await page.reload();
    await workspaceReady(page);
    await openNewSession(page);
    await dialog.getByRole('button', { name: 'Check saved result', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Frozen with roster', exact: true })).toBeVisible();

    expect(seatPostsDuringRetry).toBe(0);
    expect(frozenBodies).toHaveLength(2);
    expect(frozenBodies[0]).toEqual(frozenBodies[1]);
    const reconciled = await current(page);
    expect(reconciled.players.map(player => player.display_name)).toEqual(['Seat 01', 'Seat 02', 'Retry New']);
    expect(reconciled.entries).toEqual([]);

    // Transient 500 before server commit also retries with the same op_id and creates exactly one game.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    let failServerOnce = true;
    const transientBodies: { op_id: string }[] = [];
    await page.route('**/api/sessions', async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      transientBodies.push(route.request().postDataJSON());
      if (failServerOnce) {
        failServerOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          headers: { 'X-PB-Banker-ID': account.banker.id },
          body: JSON.stringify({ error: { code: 'internal_error', message: 'Temporary server error' } }),
        });
        return;
      }
      await route.continue();
    });
    await openNewSession(page);
    await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Transient 500 retry');
    await dialog.getByTestId(`setup-roster-${rosterIds[0]}`).click();
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Check saved result', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Check saved result', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Transient 500 retry', exact: true })).toBeVisible();
    expect(transientBodies).toHaveLength(2);
    expect(transientBodies[0]!.op_id).toBe(transientBodies[1]!.op_id);

    const history = await call<{ sessions: { name: string }[] }>(page, '/sessions');
    expect(history.sessions.map(session => session.name).sort()).toEqual([
      'Atomic seat rollback',
      'Frozen with roster',
      'Inline nine-player',
      'Sheet nine-player',
      'Transient 500 retry',
    ]);
    const finalPlayers = await call<{ players: { display_name: string }[] }>(page, '/players?minimal=1');
    expect(finalPlayers.players.filter(player => player.display_name === 'Retry New')).toHaveLength(1);
  });

  test('calibrates the entry clock on first session creation and replay without an extra session GET', async ({ page }) => {
    await createAccount(page);
    const firstForm = await openNewSession(page);
    await typeInput(firstForm.getByLabel('Session name', { exact: true }), 'Immediate clock game');
    await typeInput(firstForm.getByLabel('Session date', { exact: true }), '2026-11-14');
    await firstForm.getByTestId('setup-add-player').click();
    await typeInput(firstForm.getByLabel('New player name', { exact: true }), 'Maya');
    await firstForm.getByRole('button', { name: 'Add to roster', exact: true }).click();

    const sessionGets: string[] = [];
    const onRequest = (request: { method: () => string; url: () => string }) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && /^\/api\/sessions\/[^/]+$/.test(url.pathname)) sessionGets.push(`${url.pathname}${url.search}`);
    };
    page.on('request', onRequest);
    await page.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Immediate clock game', exact: true })).toBeVisible();
    const seatedId = await page.locator('[data-player]').first().getAttribute('data-player');
    expect(seatedId).toBeTruthy();
    await money(page, seatedId!, '100', { paid: true, method: 'cash' });
    page.off('request', onRequest);

    expect(sessionGets.filter(path => !path.includes('?since='))).toEqual([]);
    await expect(page.getByTestId('session-timer')).toContainText('Playing time');
    const saved = await current(page);
    expect(saved.session.started_at).not.toBeNull();
    const buyIn = saved.entries.find(entry => entry.kind === 'buy_in');
    expect(buyIn?.occurred_at).toBe(saved.session.started_at);
  });

  test('calibrates the entry clock from the live header when first session creation replays after a dropped response', async ({ page }) => {
    await createAccount(page);
    const firstForm = await openNewSession(page);
    await typeInput(firstForm.getByLabel('Session name', { exact: true }), 'Replayed clock game');
    await typeInput(firstForm.getByLabel('Session date', { exact: true }), '2026-11-14');
    await firstForm.getByTestId('setup-add-player').click();
    await typeInput(firstForm.getByLabel('New player name', { exact: true }), 'Leo');
    await firstForm.getByRole('button', { name: 'Add to roster', exact: true }).click();

    let dropOnce = true;
    let firstServerNow = '';
    let replayHeaderNow = '';
    await page.route('**/api/sessions', async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      if (dropOnce) {
        dropOnce = false;
        const fetched = await route.fetch();
        expect(fetched.status()).toBe(200);
        firstServerNow = ((await fetched.json()) as SessionState).server_now;
        await route.abort('failed');
        return;
      }
      const fetched = await route.fetch();
      replayHeaderNow = fetched.headers()['x-pb-server-now'] ?? '';
      await route.fulfill({ response: fetched });
    });

    await page.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(firstForm.getByRole('button', { name: 'Check saved result', exact: true })).toBeEnabled();
    await page.waitForTimeout(50);

    const unguardedGets: string[] = [];
    const onRequest = (request: { method: () => string; url: () => string }) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && /^\/api\/sessions\/[^/]+$/.test(url.pathname) && !url.searchParams.has('since')) {
        unguardedGets.push(url.pathname);
      }
    };
    page.on('request', onRequest);
    await firstForm.getByRole('button', { name: 'Check saved result', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Replayed clock game', exact: true })).toBeVisible();
    const seatedId = await page.locator('[data-player]').first().getAttribute('data-player');
    expect(seatedId).toBeTruthy();
    await money(page, seatedId!, '50', { paid: false });
    page.off('request', onRequest);

    expect(unguardedGets).toEqual([]);
    expect(Date.parse(replayHeaderNow)).toBeGreaterThan(Date.parse(firstServerNow));
    await expect(page.getByTestId('session-timer')).toContainText('Playing time');
    const saved = await current(page);
    expect(saved.session.started_at).not.toBeNull();
    expect(Date.parse(saved.session.started_at!)).toBeGreaterThanOrEqual(Date.parse(replayHeaderNow));
  });
});

// Session setup spec: restoring setup drafts across reload, currency precision, immutable currency, settings save and closed guard.
test('restores setup drafts with roster across reload, checks currency precision, keeps currency immutable and guards closed settings', async ({ page }) => {
  await createAccount(page);
  const maya = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Maya' })).player.id;

  await page.reload();
  await workspaceReady(page);
  const form = await openNewSession(page);
  await typeInput(form.getByLabel('Session name', { exact: true }), 'Drafted game');
  await typeInput(form.getByLabel('Session date', { exact: true }), '2026-11-20');
  await form.getByLabel('Currency', { exact: true }).selectOption('JPY');
  await typeInput(form.getByLabel('Location', { exact: true }), 'Club');
  await typeInput(form.getByLabel('Game', { exact: true }), 'PLO');
  await typeInput(form.getByLabel('Big blind', { exact: true }), '1.5');
  await form.getByTestId(`setup-roster-${maya}`).click();
  await form.getByTestId('setup-add-player').click();
  await typeInput(form.getByLabel('New player name', { exact: true }), 'Sam');
  await form.getByRole('button', { name: 'Add to roster', exact: true }).click();

  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(form.getByLabel('Big blind', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByLabel('Big blind', { exact: true })).toBeFocused();
  await expect(form.getByRole('alert')).toHaveText('JPY uses whole amounts. Remove the decimal part.');

  await page.reload();
  await workspaceReady(page);
  const restored = await openNewSession(page);
  await expect(restored.getByLabel('Session name', { exact: true })).toHaveValue('Drafted game');
  await expect(restored.getByLabel('Session date', { exact: true })).toHaveValue('2026-11-20');
  await expect(restored.getByLabel('Currency', { exact: true })).toHaveValue('JPY');
  await expect(restored.getByLabel('Location', { exact: true })).toHaveValue('Club');
  await expect(restored.getByLabel('Game', { exact: true })).toHaveValue('PLO');
  await expect(restored.getByLabel('Big blind', { exact: true })).toHaveValue('1.5');
  await expect(restored.getByTestId(`setup-roster-${maya}`)).toHaveAttribute('aria-pressed', 'true');
  await expect(restored.getByRole('button', { name: 'Sam, new player', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await typeInput(restored.getByLabel('Big blind', { exact: true }), '0');
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(restored.getByRole('alert')).toContainText('big blind above zero');

  await typeInput(restored.getByLabel('Big blind', { exact: true }), '200');
  await page.getByRole('button', { name: 'Create session', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Drafted game', exact: true })).toBeVisible();
  expect((await current(page)).session).toMatchObject({ currency: 'JPY', big_blind_minor: '200', location: 'Club', game: 'PLO' });

  await menu(page, 'Session settings');
  const settings = page.getByRole('dialog', { name: 'Session settings', exact: true });
  await expect(settings.getByLabel('Currency', { exact: true })).toBeDisabled();
  await expect(settings.getByText('Currency is fixed after creation.', { exact: true })).toBeVisible();
  await typeInput(settings.getByLabel('Big blind', { exact: true }), '2.5');
  await settings.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(settings.getByRole('alert')).toHaveText('JPY uses whole amounts. Remove the decimal part.');
  await typeInput(settings.getByLabel('Big blind', { exact: true }), '500');
  await typeInput(settings.getByLabel('Location', { exact: true }), 'Home');
  await settings.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await current(page)).session).toMatchObject({ currency: 'JPY', big_blind_minor: '500', location: 'Home', game: 'PLO' });

  await closeSession(page);
  await menu(page, 'Session settings');
  await expect(settings.getByText('Reopen this session to change its settings.', { exact: true })).toBeVisible();
  await expect(settings.getByLabel('Session name', { exact: true })).toBeDisabled();
  await expect(settings.getByLabel('Session date', { exact: true })).toBeDisabled();
  await expect(settings.getByLabel('Currency', { exact: true })).toBeDisabled();
  await expect(settings.getByLabel('Location', { exact: true })).toBeDisabled();
  await expect(settings.getByLabel('Game', { exact: true })).toBeDisabled();
  await expect(settings.getByLabel('Big blind', { exact: true })).toBeDisabled();
  await expect(settings.getByRole('button', { name: 'Save settings', exact: true })).toBeDisabled();
});

// Session setup spec: SessionFormBody separated from Sheet so inline first-table setup can mount it with an external Create session button.
test.describe('Reusable SessionFormBody inline mount', () => {
  test.use({ serviceWorkers: 'block' });
  let inlineScript = '';
  test.beforeAll(async () => {
    const result = await build({
      configFile: false,
      envDir: false,
      logLevel: 'error',
      build: { write: false, rollupOptions: { input: 'e2e/session-form-inline-example.tsx', output: { format: 'iife' } } },
    });
    const bundle = Array.isArray(result) ? result[0] : result;
    const chunk = bundle && 'output' in bundle && bundle.output.find(file => file.type === 'chunk');
    if (!chunk) throw new Error('Missing inline session form bundle');
    inlineScript = chunk.code;
  });

  test('mounts outside Sheet with external Create session submit, validation, roster seating and clean phone layout', async ({ page, baseURL }, info) => {
    const account = await createAccount(page);
    const maya = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Maya' })).player.id;
    const leo = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Leo' })).player.id;
    const styles = (await readdir('dist/assets')).filter(file => file.endsWith('.css'));

    await page.route('**/inline-session-form', route => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Inline session form</title></head><body><div id="root"></div></body></html>',
    }));
    await page.setViewportSize({ width: 393, height: 659 });
    await page.goto(`${baseURL}/inline-session-form`);
    await page.evaluate(banker => {
      (window as unknown as { __PB_INLINE_BANKER__: unknown }).__PB_INLINE_BANKER__ = banker;
    }, account.banker);
    for (const file of styles) await page.addStyleTag({ path: `dist/assets/${file}` });
    await page.addScriptTag({ content: inlineScript });

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.sheet-form')).toHaveCount(0);
    await expect(page.getByText('You can seat players now or when they arrive.', { exact: true })).toBeVisible();
    const externalCreate = page.getByTestId('external-bar').getByRole('button', { name: 'Create session', exact: true });
    await expect(externalCreate).toBeEnabled();
    await expect(page.getByTestId(`setup-roster-${maya}`)).toBeVisible();
    await page.getByTestId(`setup-roster-${maya}`).click();
    await page.getByTestId(`setup-roster-${leo}`).click();

    for (const [width, height, colorScheme] of [[393, 659, 'light'], [320, 568, 'dark']] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      const check = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        smallTargets: [...document.querySelectorAll('button, input:not([type=checkbox]), select')]
          .filter(el => el.getClientRects().length > 0 && !el.closest('.sr-only,[aria-hidden="true"]'))
          .filter(el => { const box = el.getBoundingClientRect(); return box.width < 44 || box.height < 44; })
          .length,
      }));
      expect(check, `inline layout at ${width}x${height} ${colorScheme}`).toEqual({ overflow: false, smallTargets: 0 });
    }
    await typeInput(page.getByLabel('Session date', { exact: true }), '2026-11-10');
    await page.setViewportSize({ width: 393, height: 659 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.screenshot({ path: info.outputPath('inline-session-form-light.png') });

    await typeInput(page.getByLabel('Session name', { exact: true }), 'First inline game');
    await typeInput(page.getByLabel('Session date', { exact: true }), '2026-11-22');
    await typeInput(page.getByLabel('Big blind', { exact: true }), '1.005');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('alert')).toContainText('2 decimal places');
    await expect(page.getByLabel('Big blind', { exact: true })).toBeFocused();

    await typeInput(page.getByLabel('Big blind', { exact: true }), '2');
    await externalCreate.click();
    await expect(page.getByTestId('inline-created')).toHaveText('First inline game · 2 seated · 0 entries');
    const sessions = await call<{ sessions: { id: string; name: string }[] }>(page, '/sessions');
    const created = sessions.sessions.find(session => session.name === 'First inline game');
    expect(created).toBeDefined();
    const state = await call<SessionState>(page, `/sessions/${created!.id}`);
    expect(state.players.map(player => player.id).sort()).toEqual([leo, maya].sort());
    expect(state.entries).toEqual([]);
    expect(state.session.big_blind_minor).toBe('200');
  });
});
