import { expect, test } from '@playwright/test';
import { readdir } from 'node:fs/promises';
import { build } from 'vite';
import { typeInput } from './input';

// The shared reading layout is opt-in. Mount its React controls against the production stylesheet without a public demo route.
let example: string;
test.beforeAll(async () => {
  const result = await build({
    configFile: false, envDir: false, logLevel: 'error',
    build: { write: false, rollupOptions: { input: 'e2e/reading-example.tsx', output: { format: 'iife' } } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  const script = bundle && 'output' in bundle && bundle.output.find(file => file.type === 'chunk');
  if (!script) throw new Error('Missing reading example');
  example = script.code;
});

test.beforeEach(async ({ page }) => {
  await page.route('https://reading.test/icon-192.png', route => route.fulfill({ path: 'dist/icon-192.png' }));
  await page.setContent('<base href="https://reading.test/"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>');
  const styles = (await readdir('dist/assets')).filter(file => file.endsWith('.css'));
  for (const file of styles) await page.addStyleTag({ path: `dist/assets/${file}` });
  await page.addScriptTag({ content: example });
  await expect(page.getByRole('heading', { name: 'Friday night' })).toBeVisible();
});

test('flat lists keep the approved row rhythm and give signed amounts a full line before fitting', async ({ page }, info) => {
  for (const [width, height, percent, colorScheme] of [
    [393, 852, 100, 'light'], [393, 720, 125, 'dark'], [375, 812, 100, 'dark'], [320, 568, 100, 'dark'],
    [320, 568, 200, 'light'], [393, 659, 200, 'dark'], [1440, 1000, 100, 'light'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await page.evaluate(scale => { document.documentElement.style.fontSize = `${scale}%`; }, percent);
    const amounts = page.locator('.reading-amount');
    await expect(amounts).toHaveText(['$100.00', '$0.00', 'In $100.00', 'In $100.00', '+$92,233,720,368,547,758.07', '−$92,233,720,368,547,758.07']);
    await expect.poll(() => amounts.evaluateAll(nodes => nodes.filter(node => {
      const range = document.createRange();
      range.selectNodeContents(node.lastChild!);
      const text = range.getBoundingClientRect(), box = node.getBoundingClientRect();
      return text.right > box.right + 1 || text.left < box.left - 1 || range.getClientRects().length !== 1;
    }).map(node => node.textContent))).toEqual([]);
    const layout = await page.evaluate(() => {
      const rects = (selector: string) => [...document.querySelectorAll(selector)].map(el => el.getBoundingClientRect());
      const rows = rects('.flat-row'), labels = rects('.flat-row-label'), values = rects('.reading-amount');
      const actions = rects('.flat-row-actions')[0]!;
      const fields = rects('.reading-field');
      return {
        heights: rows.map(row => row.height),
        headingGap: rows[0]!.top - rects('h1')[0]!.bottom,
        fieldGap: fields[1]!.top - fields[0]!.bottom,
        named: labels.every((name, i) => name.right <= values[i]!.left || name.bottom <= values[i]!.top),
        aligned: values[2]!.right === values[3]!.right,
        tabular: [...document.querySelectorAll('.reading-amount')].every(el => getComputedStyle(el).fontVariantNumeric.includes('tabular-nums')),
        full: values.slice(-2).every((value, i) => value.width === rows[i + 4]!.width && value.top >= labels[i + 4]!.bottom),
        below: actions.top >= rects('.flat-row-main')[2]!.bottom,
        overflow: document.documentElement.scrollWidth > innerWidth,
        small: rects('button, input').filter(el => el.width < 44 || el.height < 44).length,
        chip: document.querySelector('img')!.naturalWidth,
      };
    });
    expect(layout).toMatchObject({ headingGap: 8, fieldGap: 12, named: true, aligned: true, tabular: true, full: true,
      below: width < 375 || percent > 100, overflow: false, small: 0, chip: 192 });
    if (percent === 100) expect(layout.heights.slice(0, 2)).toEqual([52, 52]);
    expect(layout.heights[2]).toBeGreaterThanOrEqual(60);
    expect(layout.heights[3]).toBeGreaterThanOrEqual(60);
    await page.screenshot({ path: info.outputPath(`reading-${width}-${percent}-${colorScheme}.png`), fullPage: true, scale: 'css' });
  }
});

test('player detail and row actions activate separately before focus reaches the fields', async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 380 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  for (const [name, message] of [[/^Maya/, 'Player details · Maya'], ['Cash out Maya', 'Cash out · Maya'], ['Rebuy Maya', 'Rebuy · Maya']] as const) {
    await page.keyboard.press('Tab');
    const button = page.getByRole('button', { name });
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS('outline-style', 'solid');
    await expect(button).toHaveCSS('transition-duration', '0s');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toHaveText(message);
    await page.screenshot({ path: info.outputPath(`focus-${message.split(' ')[0]}.png`), scale: 'css' });
  }
  await page.keyboard.press('Tab');
  const search = page.getByLabel('Player name');
  await expect(search).toBeFocused();
  await typeInput(search, 'Morgan');
  await expect(page.getByRole('heading', { name: 'No matches' })).toBeVisible();
  await page.keyboard.press('Tab');
  const amount = page.getByLabel('Amount · USD');
  await expect(amount).toBeFocused();
  await expect(amount).toBeInViewport({ ratio: 1 });
  await expect(amount).toHaveCSS('outline-style', 'solid');
  await page.screenshot({ path: info.outputPath('focused-field.png'), scale: 'css' });
});
