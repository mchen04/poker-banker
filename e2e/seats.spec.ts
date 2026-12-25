import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, createAccount, current, newSession } from './helpers';
import { typeInput } from './input';

// Table redesign: one control may seat an unambiguous saved ID, never create a buy-in.
test('empty table offers four unique players in roster order; search retains removed, seated and same-name choices', async ({ page }) => {
  await createAccount(page);
  const ids = new Map<string, string>();
  for (const display_name of ['Theo', 'Leo', 'Maya', 'Bea', 'June', 'Zoe', 'Alex', 'Ａlex']) {
    const { player } = await call<{ player: { id: string } }>(page, '/players', 'POST', { op_id: crypto.randomUUID(), display_name });
    ids.set(display_name, player.id);
  }
  const { session } = await newSession(page, 'Friday night');
  const seats = `/sessions/${session.id}/players`;
  await call(page, seats, 'POST', { op_id: crypto.randomUUID(), player_id: ids.get('Bea') });
  await call(page, `${seats}/${ids.get('Bea')}/remove`, 'POST', { op_id: crypto.randomUUID() });
  await page.reload();
  await expect(page.getByTestId('removed-players')).toBeVisible();
  const offers = page.locator('.session-table').getByRole('listitem');
  await expect(offers).toHaveText(['JuneAdd', 'LeoAdd', 'MayaAdd', 'TheoAdd']);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Add Leo').click();
  await expect(page.getByTestId(`player-${ids.get('Leo')}`)).toBeVisible();
  const saved = await current(page);
  expect(saved.players.map(player => player.id)).toEqual([ids.get('Leo')]);
  expect(saved.entries).toEqual([]);
  expect(saved.session.started_at).toBeNull();
  await expect(button('Add Maya')).toHaveCount(0);
  await button('Add player').click();
  await expect(button('Bea, Removed from this game')).toBeDisabled();
  await expect(button('Leo, In game')).toBeDisabled();
  const search = page.getByLabel('Search players', { exact: true });
  await typeInput(search, 'Jules');
  await button('Clear search').click();
  await expect(search).toHaveValue('');
  await expect(button('Zoe')).toBeEnabled();
  await typeInput(search, 'alex');
  const create = button("Add 'alex' as new");
  await expect(page.getByRole('checkbox', { name: 'This is a different person' })).toBeVisible();
  await expect(create).toBeDisabled();
  const choices = page.getByRole('dialog').getByRole('listitem');
  await expect(choices).toHaveCount(2);
  await choices.filter({ hasText: 'Ａlex' }).getByRole('button').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await current(page)).players.map(player => player.id)).toEqual([ids.get('Leo'), ids.get('Ａlex')]);
  await button('Add player').click();
  await typeInput(search, 'Alex');
  await page.getByRole('checkbox', { name: 'This is a different person' }).check();
  await button("Add 'Alex' as new").click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const people = (await current(page)).players;
  expect(people).toHaveLength(3);
  expect([...ids.values()]).not.toContain(people[2]!.id);
  await page.getByTestId('session-bottom-bar').getByRole('button', { name: 'Buy-in' }).click();
  await expect(page.getByTestId('money-amount')).toHaveCount(0);
  await page.getByTestId(`choose-buy-in-${people[2]!.id}`).click();
  await expect(page.getByTestId('money-player')).toHaveText(`Alex · ${people[2]!.id.slice(0, 8)}`);
  await expect(page.getByTestId('money-amount')).toHaveValue('');
  expect((await current(page)).entries).toEqual([]);
});

// Table redesign: Re-enter replaces the third tap, not the fixed-player review.
test('only paid-up cash-outs offer Re-enter, with a blank reviewed amount and one explicit save', async ({ page }, info) => {
  await createAccount(page);
  const { session } = await newSession(page, 'Two rounds');
  const path = `/sessions/${session.id}`;
  const ids: string[] = [];
  for (const new_player_name of ['Maya', 'Leo']) {
    const state = await call<SessionState>(page, `${path}/players`, 'POST', { op_id: crypto.randomUUID(), new_player_name });
    const player_id = state.players.at(-1)!.id;
    ids.push(player_id);
    await call(page, `${path}/entries`, 'POST', { op_id: crypto.randomUUID(), player_id, kind: 'buy_in', amount_minor: '2500', paid_now: true, method: 'venmo', occurred_at: null });
    await call(page, `${path}/entries`, 'POST', { op_id: crypto.randomUUID(), player_id, kind: 'cash_out', amount_minor: new_player_name === 'Maya' ? '0' : '2500', paid_now: false, occurred_at: null });
  }
  await page.reload();
  const result = page.getByTestId(`result-${ids[0]}`);
  await expect(result).toHaveText('−$25.00');
  await expect(page.getByTestId(`result-${ids[1]}`)).toHaveText('Even');
  await expect(page.getByTestId(`settle-${ids[1]}`)).toBeEnabled();
  await expect(page.getByRole('button', { name: /^Re-enter / })).toHaveCount(1);
  await page.getByRole('button', { name: 'Per hour', exact: true }).click();
  await expect(result).toHaveText('No time recorded');
  await page.getByRole('button', { name: 'Total', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByTestId(`player-${ids[0]}`).locator('.ledger-out')).toBeVisible();
  await expect(page.getByTestId(`player-${ids[0]}`).locator('.ledger-out')).toContainText('$0.00');
  await page.setViewportSize({ width: 393, height: 852 });
  await expect(page.getByTestId(`player-${ids[0]}`).locator('.ledger-out')).toBeHidden();
  const before = await current(page);
  await page.getByRole('button', { name: 'Re-enter Maya' }).click();
  await expect(page.getByTestId('money-player')).toHaveText('Maya');
  const amount = page.getByTestId('money-amount');
  await expect(amount).toBeEnabled();
  await expect(amount).toHaveValue('');
  await typeInput(amount, '15');
  await expect(page.getByRole('button', { name: 'Venmo', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect((await current(page)).entries).toEqual(before.entries);
  await page.screenshot({ path: info.outputPath('review.png'), scale: 'css' });
  await page.getByTestId('money-submit').click();
  await expect(result).toHaveText('Playing');
  await expect(page.getByRole('button', { name: 'Re-enter Maya' })).toHaveCount(0);
  await expect(page.getByTestId(`repeat-buy-in-${ids[0]}`)).toBeVisible();
  await page.reload();
  await expect(result).toHaveText('Playing');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const returned = page.getByTestId(`player-${ids[0]}`).locator('.ledger-out');
  await expect(returned).toBeVisible();
  await expect(returned).toContainText('$0.00');
  const after = await current(page);
  const added = after.entries.filter(entry => !before.entries.some(previous => previous.id === entry.id));
  expect(added).toHaveLength(2);
  expect(added).toEqual(expect.arrayContaining([
    expect.objectContaining({ player_id: ids[0], amount_minor: '1500', kind: 'buy_in' }),
    expect.objectContaining({ player_id: ids[0], amount_minor: '1500', kind: 'payment_in', method: 'venmo' }),
  ]));
  await info.attach('confirmed', { body: JSON.stringify({ added, totals: after.totals }), contentType: 'application/json' });
});

// A tablet with larger text must leave room for both player actions when Activity no longer fits alongside.
test('tablet text zoom keeps the row and both money actions clear of Activity', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 852 });
  await createAccount(page);
  const { session } = await newSession(page, 'Saturday at the neighborhood card club');
  const path = `/sessions/${session.id}`;
  const { players } = await call<SessionState>(page, `${path}/players`, 'POST', { op_id: crypto.randomUUID(), new_player_name: 'Maya' });
  const id = players[0]!.id;
  await call(page, `${path}/entries`, 'POST', { op_id: crypto.randomUUID(), player_id: id, kind: 'buy_in', amount_minor: '99999', paid_now: false, occurred_at: null });
  await page.reload();
  const row = page.getByTestId(`player-${id}`);
  const cash = page.getByTestId(`cash-out-${id}`);
  const rebuy = page.getByTestId(`repeat-buy-in-${id}`);
  await expect(rebuy).toBeVisible();
  for (const scale of ['200%', '100%']) {
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, scale);
    await expect.poll(async () => {
      const [detail, first, second, activity] = await Promise.all([row, cash, rebuy, page.getByTestId('activity')].map(item => item.boundingBox()));
      if (!detail || !first || !second || !activity) return false;
      const end = second.x + second.width;
      return detail.width >= 44 && first.width >= 44 && second.width >= 44 && end <= 768 &&
        (first.y >= detail.y + detail.height - 1 || first.x >= detail.x + detail.width - 1) &&
        (activity.y >= second.y + second.height - 1 || activity.x >= end - 1);
    }).toBe(true);
  }
  await rebuy.click();
  await expect(page.getByTestId('money-amount')).toHaveValue('999.99');
});
