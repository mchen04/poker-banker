import { typeInput } from './input';
import { test, expect } from './fixtures';
import { addPlayer, call, createAccount, current, newSession, openMoney } from './helpers';

test.use({ serviceWorkers: 'block' });

test('offline entries retain their two-hour submission interval when replayed together', async ({ page, context }) => {
  await page.clock.install({ time: new Date() });
  await createAccount(page); await newSession(page, 'Offline occurrence');
  const player = await addPlayer(page, 'Justin');
  await expect.poll(async () => page.evaluate(async () => {
    const response = await fetch(`/api/sessions/${new URL(location.href).searchParams.get('session')}`, { cache: 'no-store' });
    return response.ok;
  })).toBe(true);
  const before = await current(page);
  await call(page, `/sessions/${before.session.id}/timing`, 'PATCH', { op_id: crypto.randomUUID(), started_at: new Date(Date.parse(before.server_now) - 3 * 3600000).toISOString(), ended_at: null });
  const sent = new Map<string, string>();
  await page.route('**/api/sessions/*/entries', async route => {
    const body = route.request().postDataJSON();
    const occurred_at = new Date(Date.parse(body.occurred_at) - 7260000).toISOString();
    sent.set(body.kind, occurred_at);
    await route.continue({ postData: JSON.stringify({ ...body, occurred_at }) });
  });
  await context.setOffline(true);
  await openMoney(page, player.id); await typeInput(page.getByTestId('money-amount'), '100');
  await page.getByTestId('money-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.clock.fastForward(7200000);
  await openMoney(page, player.id, 'Cash out'); await typeInput(page.getByTestId('money-amount'), '150');
  await page.getByTestId('money-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const times = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('poker-banker'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    return new Promise<(string | null)[]>((resolve, reject) => { const request = db.transaction('outbox').objectStore('outbox').getAll(); request.onsuccess = () => { const rows = request.result.sort((a, b) => a.order - b.order); db.close(); resolve(rows.map(row => row.body.occurred_at)); }; request.onerror = () => reject(request.error); });
  });
  expect(times).toHaveLength(2); expect(typeof times[0]).toBe('string'); expect(typeof times[1]).toBe('string');
  const elapsed = Date.parse(times[1]!) - Date.parse(times[0]!);
  expect(elapsed).toBeGreaterThanOrEqual(7200000); expect(elapsed).toBeLessThan(7202000);
  await context.setOffline(false); await page.clock.resume();
  await expect.poll(async () => (await current(page)).players[0]!.duration_ms).toBe(String(elapsed));
  const saved = await current(page);
  expect(Date.parse(sent.get('cash_out')!) - Date.parse(sent.get('buy_in')!)).toBe(elapsed);
  expect(Date.parse(sent.get('cash_out')!)).toBeLessThanOrEqual(Date.parse(saved.server_now));
  expect(saved.entries.filter(entry => entry.kind === 'buy_in')).toHaveLength(1);
  expect(saved.entries.filter(entry => entry.kind === 'cash_out')).toHaveLength(1);
  expect(saved.players[0]).toMatchObject({ state: 'cashed_out', result_minor: '5000', duration_ms: String(elapsed) });
});
