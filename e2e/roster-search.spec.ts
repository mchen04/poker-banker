import { typeInput } from './input';
import { test, expect } from './fixtures';
import { addPlayer, call, createAccount, newSession } from './helpers';

// Intent (Add player local roster filter): Add player filters its loaded/cached minimal roster locally without per-keystroke
// /api/players requests while preserving exact-name duplicate protection, and Players debounces remote search.
test('Add player filters locally with exact-name protection while Players debounces remote search', async ({ page }) => {
  await createAccount(page);
  await newSession(page, 'Roster search');
  await addPlayer(page, 'Justin');
  await call(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Mike' });
  const searches: string[] = [];
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname === '/api/players') searches.push(url.searchParams.get('q') ?? ''); });
  const minimalRefresh = page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/players' && url.searchParams.get('minimal') === '1';
  });
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await minimalRefresh;
  await expect(page.getByRole('button', { name: 'Justin, In game', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mike', exact: true })).toBeVisible();
  searches.length = 0;
  const search = page.getByLabel('Search players', { exact: true });
  await typeInput(search, 'Justin', { append: true });
  await expect(page.getByRole('button', { name: "Add 'Justin' as new", exact: true })).toBeDisabled();
  await expect(page.getByText('An exact name match already exists.', { exact: false })).toBeVisible();
  await typeInput(search, 'Mike');
  await expect(page.getByRole('button', { name: "Add 'Mike' as new", exact: true })).toBeDisabled();
  await expect(page.getByText('An exact name match already exists.', { exact: false })).toBeVisible();
  expect(searches).toEqual([]);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
  const initialPlayers = page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/players' && (url.searchParams.get('q') ?? '') === '' && !url.searchParams.has('minimal');
  });
  await page.getByRole('button', { name: 'Players', exact: true }).click();
  await initialPlayers;
  await expect(page.getByTestId(/^roster-player-/)).toHaveCount(2);
  searches.length = 0;
  const find = page.getByLabel('Find a player', { exact: true });
  await typeInput(find, 'Mike', { append: true });
  await expect(page.getByTestId(/^roster-player-/)).toHaveCount(1);
  await expect(page.getByTestId(/^roster-player-/)).toContainText('Mike');
  await expect.poll(() => searches).toEqual(['Mike']);
});

test.describe('cold uncached exact-name lookup guard', () => {
  test.use({ serviceWorkers: 'block' });

  // Intent (cold exact-name duplicate protection): when no cached roster exists yet, Add player keeps creating a new player
  // disabled until the initial minimal-roster lookup resolves so exact-name duplicates are still caught.
  test('waits for initial minimal-roster lookup before allowing new-player creation on an uncached load', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Cold roster guard');
    await call(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name: 'Justin' });

    let releaseRoster!: () => void;
    let rosterHeld = false;
    const rosterGate = new Promise<void>(resolve => { releaseRoster = resolve; });
    const rosterPattern = (url: URL) => url.pathname === '/api/players' && url.searchParams.get('minimal') === '1';
    const rosterHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
      if (route.request().method() === 'GET') {
        rosterHeld = true;
        await rosterGate;
      }
      await route.continue().catch(() => {});
    };
    await page.route(rosterPattern, rosterHandler);

    try {
      await page.evaluate(() => new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase('poker-banker-cache');
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      }));
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Cold roster guard', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Add player', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Add player', exact: true });
      await expect.poll(() => rosterHeld).toBe(true);
      await typeInput(dialog.getByLabel('Search players', { exact: true }), 'Justin');
      const createNew = dialog.getByRole('button', { name: "Add 'Justin' as new", exact: true });
      await expect(createNew).toBeDisabled();
      releaseRoster();
      await expect(dialog.getByText('An exact name match already exists.', { exact: false })).toBeVisible();
      await expect(createNew).toBeDisabled();
      await dialog.getByRole('checkbox', { name: 'This is a different person', exact: true }).check();
      await expect(createNew).toBeEnabled();
    } finally {
      releaseRoster();
      await page.unroute(rosterPattern, rosterHandler);
    }
  });
});
