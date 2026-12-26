import { readdir } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import { build } from 'vite';
import { checkLayout } from '../.claude/skills/verify-poker-banker/scripts/layout';
import { effectiveContrastFromChain, parseRgba, type Rgba } from '../.claude/skills/verify-poker-banker/scripts/mobile';

let exampleScript = '';

test.beforeAll(async () => {
  const result = await build({
    configFile: false, envDir: false, logLevel: 'error',
    build: { write: false, rollupOptions: { input: 'e2e/navigation-example.tsx', output: { format: 'iife' } } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  const script = bundle && 'output' in bundle && bundle.output.find(file => file.type === 'chunk');
  if (!script) throw new Error('Missing navigation example');
  exampleScript = script.code;
});

async function mountNavigation(page: Page) {
  await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>');
  for (const file of await readdir('dist/assets')) if (file.endsWith('.css')) await page.addStyleTag({ path: `dist/assets/${file}` });
  await page.addScriptTag({ content: exampleScript });
}

async function navButtonContrasts(page: Page) {
  const samples = await page.locator('.bottom-navigation button').evaluateAll(buttons => buttons.map(button => {
    const style = getComputedStyle(button);
    const chain: string[] = [];
    for (let node: Element | null = button; node; node = node.parentElement) chain.push(getComputedStyle(node).backgroundColor);
    return { text: button.textContent?.trim() ?? '', color: style.color, chain };
  }));
  return samples.map(sample => {
    const fg = parseRgba(sample.color) ?? [0, 0, 0, 1] as Rgba;
    const layers = sample.chain.map(parseRgba).filter((layer): layer is Rgba => layer !== null);
    const opaqueIndex = layers.findIndex(layer => layer[3] >= .999);
    const chain = opaqueIndex >= 0 ? layers.slice(0, opaqueIndex + 1) : layers;
    return { text: sample.text, contrast: Number(effectiveContrastFromChain(fg, chain).toFixed(2)) };
  });
}

// The approved bar keeps the centre independent, uses a local inert test destination for Ask,
// and keeps outer buttons stable across both 3-slot and 5-slot configurations.
test('only registered destinations are selectable and the session action never takes their place', async ({ page }, info) => {
  await mountNavigation(page);
  const nav = page.getByRole('navigation', { name: 'Table navigation' });
  const action = page.getByTestId('session-bottom-bar').getByRole('button');
  const destination = page.getByTestId('nav-destination');
  const destinationLabels: Record<string, string> = {
    Table: 'Table destination',
    Sessions: 'Sessions destination',
    Ask: 'Ask local inert test destination',
    Players: 'Players destination',
  };
  for (const [sessions, ask] of [[false, false], [true, false], [false, true], [true, true]] as const) {
    await page.getByLabel('Register Sessions').setChecked(sessions);
    await page.getByLabel('Register Ask').setChecked(ask);
    const names = ['Table', ...(sessions ? ['Sessions'] : []), ...(ask ? ['Ask'] : []), 'Players'];
    await expect(nav.getByRole('button')).toHaveText(names);
    for (const name of names) {
      await nav.getByRole('button', { name, exact: true }).click();
      await expect(nav.locator('[aria-pressed=true]')).toHaveText(name);
      await expect(destination).toHaveText(destinationLabels[name]!);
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
        if (percent === 100 && width <= 393 && (label === 'New session' || label === 'Create session')) {
          expect(await checkLayout(page), `${names.join('-')} ${width}px ${colorScheme} ${label}`).toEqual([]);
        }
        if (width <= 393 && percent === 100 && label === 'Buy-in') {
          for (const item of await navButtonContrasts(page)) {
            expect(item.contrast, `${item.text} in ${names.join('-')} ${colorScheme}`).toBeGreaterThanOrEqual(4.5);
          }
        }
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

// The five-slot bottom bar allows balanced 2-line wrapping solely on the center action pill;
// 3 lines, a split word, or a wrapped button anywhere else must still fail checkLayout.
test('layout audit allows two whole-word lines only on the five-slot center pill and rejects 3 lines, split words, and other wrapped buttons', async ({ page }) => {
  await mountNavigation(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByLabel('Register Sessions').setChecked(true);
  await page.getByLabel('Register Ask').setChecked(true);
  const action = page.getByTestId('session-bottom-bar').getByRole('button');
  await expect(action).toHaveText('New session');
  expect(await checkLayout(page)).toEqual([]);

  // 1. Three lines on the five-slot center pill must still fail wrapped-label.
  await action.evaluate(el => { el.textContent = 'Create new poker session'; });
  const threeLines = await checkLayout(page);
  expect(threeLines.some(issue => issue.kind === 'wrapped-label' && issue.detail.includes('Create new poker session'))).toBe(true);

  // 2. A split word on the five-slot center pill must still fail mid-word-break and wrapped-label.
  await action.evaluate(el => { el.textContent = 'Supercalifragilistic'; });
  const splitWord = await checkLayout(page);
  expect(splitWord.some(issue => issue.kind === 'mid-word-break')).toBe(true);
  expect(splitWord.some(issue => issue.kind === 'wrapped-label')).toBe(true);

  // 3. A wrapped button outside the five-slot center pill must still fail wrapped-label.
  await action.evaluate(el => { el.textContent = 'New session'; });
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Create session';
    button.style.width = '82px';
    document.querySelector('.workspace')?.append(button);
  });
  const otherWrapped = await checkLayout(page);
  expect(otherWrapped.some(issue => issue.kind === 'wrapped-label' && issue.detail.includes('Create session'))).toBe(true);

  // 4. A 3-slot center pill wrapping onto two lines must also fail wrapped-label.
  await page.evaluate(() => { document.querySelector('.workspace > button:last-child')?.remove(); });
  await page.getByLabel('Register Sessions').setChecked(false);
  await page.getByLabel('Register Ask').setChecked(false);
  await action.evaluate(el => { el.style.width = '82px'; });
  const threeSlotWrapped = await checkLayout(page);
  expect(threeSlotWrapped.some(issue => issue.kind === 'wrapped-label' && issue.detail.includes('New session'))).toBe(true);
});
