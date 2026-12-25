import { test, expect } from '@playwright/test';
import { pressTab, typeInput } from './input';

test('physical input retains text, prefixes, replacements, and native date segments', async ({ page, context }, testInfo) => {
  if (testInfo.project.name === 'iphone-standalone') await context.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
  });
  await page.setContent('<label>Text<input></label><label>Password<input type="password"></label><label>Search<input type="search"></label><label>Decimal<input inputmode="decimal"></label><label>Notes<textarea></textarea></label><label>Month<input type="month"></label><label>Date<input type="date"></label><label>Time<input type="datetime-local" step="1"></label>');
  for (const label of ['Text', 'Password', 'Search', 'Decimal', 'Notes']) {
    const field = page.getByLabel(label, { exact: true });
    await typeInput(field, '1');
    await expect(field).toHaveValue('1');
    await typeInput(field, '2', { append: true });
    await expect(field).toHaveValue('12');
    await typeInput(field, '37.25');
    await expect(field).toHaveValue('37.25');
    await typeInput(field, ' abc-XYZ');
    await expect(field).toHaveValue(' abc-XYZ');
    await typeInput(field, ' appended', { append: true });
    await expect(field).toHaveValue(' abc-XYZ appended');
    await typeInput(field, '');
    await expect(field).toHaveValue('');
  }
  await typeInput(page.getByLabel('Notes', { exact: true }), 'First line\nSecond line');
  await expect(page.getByLabel('Notes', { exact: true })).toHaveValue('First line\nSecond line');
  const month = page.getByLabel('Month', { exact: true });
  await typeInput(month, '2028-02');
  await expect(month).toHaveValue('2028-02');
  await typeInput(month, '2026-11');
  await expect(month).toHaveValue('2026-11');
  await typeInput(month, '');
  await expect(month).toHaveValue('');
  const date = page.getByLabel('Date', { exact: true });
  await typeInput(date, '2028-02-29');
  await expect(date).toHaveValue('2028-02-29');
  await typeInput(date, '2026-11-10');
  await expect(date).toHaveValue('2026-11-10');
  await typeInput(date, '');
  await expect(date).toHaveValue('');
  const time = page.getByLabel('Time', { exact: true });
  await typeInput(time, '2028-02-29T00:00:00');
  await expect(time).toHaveValue('2028-02-29T00:00');
  await typeInput(time, '2026-11-10T23:07:45');
  await expect(time).toHaveValue('2026-11-10T23:07:45');
  await typeInput(time, '2026-11-10T12:34:00');
  await expect(time).toHaveValue('2026-11-10T12:34');
  await typeInput(time, '');
  await expect(time).toHaveValue('');
});

test('pressTab traverses buttons and inputs in DOM order while keeping plain Tab on Linux WebKit and Chromium', async ({ page, browserName }) => {
  await page.setContent('<style>button:focus-visible, input:focus-visible { outline: 2px solid green; }</style><button id="first">First</button><button id="second">Second</button><input id="search" type="search" aria-label="Search"><input id="amount" inputmode="decimal" aria-label="Amount">');
  await page.evaluate(() => {
    const events: { key: string; altKey: boolean }[] = [];
    (window as unknown as { __tabs: typeof events }).__tabs = events;
    window.addEventListener('keydown', event => {
      if (event.key === 'Tab') events.push({ key: event.key, altKey: event.altKey });
    }, true);
  });
  for (const id of ['first', 'second', 'search', 'amount']) {
    await pressTab(page);
    const control = page.locator(`#${id}`);
    await expect(control).toBeFocused();
    await expect(control).toHaveCSS('outline-style', 'solid');
  }
  const tabs = await page.evaluate(() => (window as unknown as { __tabs: { key: string; altKey: boolean }[] }).__tabs);
  expect(tabs).toHaveLength(4);
  if (process.platform !== 'darwin' || browserName !== 'webkit') {
    expect(tabs.every(event => !event.altKey)).toBe(true);
  }
});
