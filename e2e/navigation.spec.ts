import { readdir } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { build } from 'vite';

// The approved bar keeps the centre independent and the outer buttons stable as destinations come online.
test('only registered destinations are selectable and the session action never takes their place', async ({ page }, info) => {
  const result = await build({
    configFile: false, envDir: false, logLevel: 'error',
    build: { write: false, rollupOptions: { input: 'e2e/navigation-example.tsx', output: { format: 'iife' } } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  const script = bundle && 'output' in bundle && bundle.output.find(file => file.type === 'chunk');
  if (!script) throw new Error('Missing navigation example');
  await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>');
  for (const file of await readdir('dist/assets')) if (file.endsWith('.css')) await page.addStyleTag({ path: `dist/assets/${file}` });
  await page.addScriptTag({ content: script.code });
  const nav = page.getByRole('navigation', { name: 'Table navigation' });
  const action = page.getByTestId('session-bottom-bar').getByRole('button');
  for (const [sessions, ask] of [[false, false], [true, false], [false, true], [true, true]] as const) {
    await page.getByLabel('Register Sessions').setChecked(sessions);
    await page.getByLabel('Register Ask').setChecked(ask);
    const names = ['Table', ...(sessions ? ['Sessions'] : []), ...(ask ? ['Ask'] : []), 'Players'];
    await expect(nav.getByRole('button')).toHaveText(names);
    for (const name of names) {
      await nav.getByRole('button', { name, exact: true }).click();
      await expect(nav.locator('[aria-pressed=true]')).toHaveText(name);
    }
    for (const [width, height, percent, colorScheme] of [
      [393, 659, 100, 'light'], [320, 568, 100, 'dark'], [320, 568, 200, 'light'], [768, 852, 200, 'light'], [1440, 1000, 100, 'dark'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size}%`; }, percent);
      const positions = () => nav.getByRole('button').evaluateAll(elements => elements.map(e => {
        const { left, right, top, width, height } = e.getBoundingClientRect();
        return { left, right, top, width, height };
      }));
      const slots = await positions();
      const header = page.locator('.app-bar');
      const wordmark = header.locator('.wordmark');
      for (const label of ['New session', 'Add player', 'Buy-in', 'Create session']) {
        await expect(action).toHaveText(label);
        const box = (await action.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(48);
        expect(Math.abs(box.x + box.width / 2 - (slots[0]!.left + slots.at(-1)!.right) / 2)).toBeLessThan(1);
        expect(await positions()).toEqual(slots);
        if (width >= 700) {
          const brand = (await wordmark.boundingBox())!;
          const table = (await nav.getByRole('button', { name: 'Table' }).boundingBox())!;
          expect(Math.max(table.x - brand.x - brand.width, table.y - brand.y - brand.height),
            'The wordmark must clear Table, including at tablet width with enlarged text').toBeGreaterThanOrEqual(12);
          if (width === 768 && label === 'Buy-in') await header.screenshot({ path: info.outputPath(`tablet-${names.join('-')}.png`), scale: 'css' });
        }
        for (const [i, slot] of slots.entries()) {
          expect(Math.min(slot.width, slot.height)).toBeGreaterThanOrEqual(44);
          expect(['Table', 'Sessions'].includes(names[i]!) ? slot.right <= box.x + 1 : slot.left >= box.x + box.width - 1).toBe(true);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (sessions && ask && label === 'Buy-in') await page.locator('.bottom-navigation').screenshot({ path: info.outputPath(`full-${width}-${percent}.png`), scale: 'css' });
        await action.click();
        await expect(nav.locator('[aria-pressed=true]')).toHaveText('Players');
      }
      await expect(action).toHaveCount(0);
      expect(await positions()).toEqual(slots);
      await page.getByRole('button', { name: 'Restart' }).click();
      await nav.getByRole('button', { name: 'Players' }).click();
    }
  }
});
