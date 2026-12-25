import { readdir } from 'node:fs/promises';
import { build } from 'vite';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, closeSession, createAccount, current, menu, openNewSession, workspaceReady } from './helpers';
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

test.describe('Partial seating recovery and frozen retries with roster', () => {
  test.use({ serviceWorkers: 'block' });

  // Session setup spec: retry remaining seats without a second game, open partially seated, and reconcile frozen create with queued roster.
  test('retries remaining seats with the same per-seat op_id, supports opening partially seated, and seats queued players after frozen reconciliation', async ({ page }) => {
    const account = await createAccount(page);
    const maya = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Maya' })).player.id;
    const leo = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Leo' })).player.id;
    const june = (await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'June' })).player.id;

    let sessionCreates = 0;
    const seatPosts: { player_id?: string; new_player_name?: string; op_id: string }[] = [];
    let failLeoOnce = true;
    await page.route('**/api/sessions', async route => {
      if (route.request().method() === 'POST') sessionCreates += 1;
      await route.continue();
    });
    await page.route('**/api/sessions/*/players', async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      const body = route.request().postDataJSON() as { player_id?: string; new_player_name?: string; op_id: string };
      seatPosts.push(body);
      if (failLeoOnce && body.player_id === leo) {
        failLeoOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          headers: { 'X-PB-Banker-ID': account.banker.id },
          body: JSON.stringify({ error: { code: 'seat_unavailable', message: 'Temporary seat error' } }),
        });
        return;
      }
      await route.continue();
    });

    await page.reload();
    await workspaceReady(page);
    const firstForm = await openNewSession(page);
    await typeInput(firstForm.getByLabel('Session name', { exact: true }), 'Partial seat retry');
    await firstForm.getByTestId(`setup-roster-${maya}`).click();
    await firstForm.getByTestId(`setup-roster-${leo}`).click();
    await firstForm.getByTestId(`setup-roster-${june}`).click();
    await page.getByRole('button', { name: 'Create session', exact: true }).click();

    await expect(firstForm.getByRole('alert').first()).toContainText('Partial seat retry is created. 1 of 3 players seated; 2 still not seated. No money was recorded.');
    await expect(firstForm.getByRole('button', { name: 'Open session (1 seated)', exact: true })).toBeVisible();
    expect(sessionCreates).toBe(1);

    await firstForm.getByRole('button', { name: 'Seat remaining 2 players', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Partial seat retry', exact: true })).toBeVisible();

    expect(sessionCreates).toBe(1);
    const leoAttempts = seatPosts.filter(item => item.player_id === leo);
    expect(leoAttempts).toHaveLength(2);
    expect(leoAttempts[0]!.op_id).toBe(leoAttempts[1]!.op_id);
    expect(seatPosts.filter(item => item.player_id === maya)).toHaveLength(1);
    expect(seatPosts.filter(item => item.player_id === june)).toHaveLength(1);
    const retried = await current(page);
    expect(retried.players.map(player => player.id).sort()).toEqual([june, leo, maya].sort());
    expect(retried.entries).toEqual([]);

    failLeoOnce = true;
    const dialog = await openNewSession(page);
    await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Open partial');
    await dialog.getByTestId(`setup-roster-${maya}`).click();
    await dialog.getByTestId(`setup-roster-${leo}`).click();
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(dialog.getByRole('alert').first()).toContainText('Open partial is created. 1 of 2 players seated; 1 still not seated.');
    await dialog.getByRole('button', { name: 'Open session (1 seated)', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Open partial', exact: true })).toBeVisible();
    const partial = await current(page);
    expect(partial.players.map(player => player.id)).toEqual([maya]);
    expect(partial.entries).toEqual([]);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    let dropCreateOnce = true;
    let frozenCreateCount = 0;
    await page.route('**/api/sessions', async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      frozenCreateCount += 1;
      if (!dropCreateOnce) { await route.continue(); return; }
      dropCreateOnce = false;
      expect((await route.fetch()).status()).toBe(200);
      await route.abort('failed');
    });

    await openNewSession(page);
    await typeInput(dialog.getByLabel('Session name', { exact: true }), 'Frozen with roster');
    await dialog.getByTestId(`setup-roster-${maya}`).click();
    await dialog.getByTestId(`setup-roster-${june}`).click();
    await dialog.getByRole('button', { name: 'Create session', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Check saved result', exact: true })).toBeEnabled();

    await page.reload();
    await workspaceReady(page);
    await openNewSession(page);
    await dialog.getByRole('button', { name: 'Check saved result', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Frozen with roster', exact: true })).toBeVisible();

    expect(frozenCreateCount).toBe(2);
    const reconciled = await current(page);
    expect(reconciled.players.map(player => player.id).sort()).toEqual([june, maya].sort());
    expect(reconciled.entries).toEqual([]);
    const history = await call<{ sessions: { name: string }[] }>(page, '/sessions');
    expect(history.sessions.map(session => session.name).sort()).toEqual(['Frozen with roster', 'Open partial', 'Partial seat retry']);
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
