import { expect, test, type Page } from '@playwright/test';
import { readdir } from 'node:fs/promises';
import { build } from 'vite';

// Verify FitText skips layout measurement on short labels while never clipping
// amounts at 320 px wide or under 200% text zoom and WCAG text spacing.
let example: string;
test.beforeAll(async () => {
  const result = await build({
    configFile: false, envDir: false, logLevel: 'error',
    build: { write: false, rollupOptions: { input: 'e2e/fit-text-example.tsx', output: { format: 'iife' } } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  const script = bundle && 'output' in bundle && bundle.output.find(file => file.type === 'chunk');
  if (!script) throw new Error('Missing fit-text example');
  example = script.code;
});

async function mount(page: Page, mode: 'fast' | 'bounds' | 'dynamic' | 'zoom-reset', viewport: { width: number; height: number }, instrument = false) {
  await page.setViewportSize(viewport);
  await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root" data-mode="${mode}"></div>`);
  const styles = (await readdir('dist/assets')).filter(file => file.endsWith('.css'));
  for (const file of styles) await page.addStyleTag({ path: `dist/assets/${file}` });
  if (instrument) {
    await page.evaluate(`(() => {
      const stats = { clientWidthReads: 0, scrollWidthReads: 0, observeCalls: 0 };
      window.__fitStats = stats;
      const cw = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
      const sw = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth');
      Object.defineProperty(Element.prototype, 'clientWidth', {
        configurable: true,
        get() { if (this.classList && this.classList.contains('fit-text')) stats.clientWidthReads++; return cw.get.call(this); },
      });
      Object.defineProperty(Element.prototype, 'scrollWidth', {
        configurable: true,
        get() { if (this.classList && this.classList.contains('fit-text')) stats.scrollWidthReads++; return sw.get.call(this); },
      });
      const origObserve = ResizeObserver.prototype.observe;
      ResizeObserver.prototype.observe = function (...args) { stats.observeCalls++; return origObserve.apply(this, args); };
    })()`);
  }
  await page.addScriptTag({ content: example });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function clippedLabels(page: Page) {
  return page.evaluate(() => {
    const issues: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('.fit-text')) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (el.scrollWidth > el.clientWidth + 1) {
        issues.push(`${el.dataset.testid ?? el.className} "${el.textContent}" scroll ${el.scrollWidth} > client ${el.clientWidth}`);
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = [...range.getClientRects()].filter(r => r.width > 0);
      if (rects.some(r => r.right > box.right + 1.5 || r.left < box.left - 1.5)) {
        issues.push(`${el.dataset.testid ?? el.className} "${el.textContent}" text outside box`);
      }
    }
    return issues;
  });
}

async function oversizedLabels(page: Page) {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.fit-text')].map(element => {
    const inline = element.style.fontSize;
    if (!inline) return null;
    element.style.fontSize = '';
    const base = Number.parseFloat(getComputedStyle(element).fontSize);
    element.style.fontSize = inline;
    const fitted = Number.parseFloat(inline);
    return fitted > base + 0.5 ? `${element.dataset.testid ?? element.className} "${element.textContent}" ${fitted}px > ${base}px` : null;
  }).filter(Boolean));
}

test('skips FitText layout reads and ResizeObserver for short long-table and month-report labels', async ({ page }) => {
  for (const viewport of [{ width: 393, height: 852 }, { width: 320, height: 568 }]) {
    await mount(page, 'fast', viewport, true);
    await expect(page.getByTestId('fit-fast-scene')).toBeVisible();
    const stats = await page.evaluate(() => ({ ...(window as unknown as Record<string, Record<string, number>>).__fitStats! }));
    const count = await page.locator('.fit-text').count();
    expect(count).toBe(190);
    expect(stats, `at ${viewport.width}px`).toEqual({ clientWidthReads: 0, scrollWidthReads: 0, observeCalls: 0 });
    expect(await clippedLabels(page), `clipped at ${viewport.width}px`).toEqual([]);
  }
});

test('never cuts off boundary or extreme amounts at 320 px, 375 px, 432 px, or 700 px', async ({ page }, info) => {
  await mount(page, 'bounds', { width: 320, height: 568 });
  await expect(page.getByTestId('fit-bounds-scene')).toBeVisible();
  for (const [width, height] of [[320, 568], [375, 812], [432, 812], [700, 900]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect.poll(() => clippedLabels(page), { message: `clipped at ${width}px` }).toEqual([]);
    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
    expect(pageOverflow, `page overflow at ${width}px`).toBe(false);
    if (width === 320) {
      await page.screenshot({ path: info.outputPath('bounds-320.png'), fullPage: true, scale: 'css' });
    }
  }
});

test('refits dynamically when text grows, shrinks back, or zooms to 200% with WCAG spacing', async ({ page }) => {
  await mount(page, 'dynamic', { width: 393, height: 852 }, true);
  await expect(page.getByTestId('fit-dynamic-scene')).toBeVisible();
  expect(await page.evaluate(() => ({ ...(window as unknown as Record<string, Record<string, number>>).__fitStats! }))).toEqual({
    clientWidthReads: 0, scrollWidthReads: 0, observeCalls: 0,
  });

  // Grow text at 320 px wide -> must measure and shrink without clipping, then clear inline style when short again.
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('button', { name: 'Make huge' }).click();
  await expect.poll(() => page.getByTestId('dyn-entry').evaluate(el => (el as HTMLElement).style.fontSize !== '' || el.classList.contains('fit-wrap'))).toBe(true);
  await expect.poll(() => clippedLabels(page)).toEqual([]);

  await page.getByRole('button', { name: 'Make short' }).click();
  await expect.poll(() => page.getByTestId('dyn-entry').evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap'))).toBe(true);

  // Dynamically zoom to 200% + WCAG 1.4.12 spacing -> previously skipped +$100.00 must refit and never clip.
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.id = 'wcag-spacing-test';
    style.textContent = '*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}';
    document.head.append(style);
    document.documentElement.style.fontSize = '200%';
  });
  await expect.poll(() => clippedLabels(page)).toEqual([]);
  await expect.poll(() => page.getByTestId('dyn-zoom').evaluate(el => (el as HTMLElement).style.fontSize !== '' || el.classList.contains('fit-wrap'))).toBe(true);

  // Restore 100% -> inline fontSize and fit-wrap must reset cleanly.
  await page.evaluate(() => {
    document.getElementById('wcag-spacing-test')?.remove();
    document.documentElement.style.fontSize = '';
  });
  await expect.poll(() => page.getByTestId('dyn-zoom').evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap'))).toBe(true);
});

test('resets inline font-size and fit-wrap cleanly across refit toggles, Activity hides, and sync unzoom renders', async ({ page }) => {
  await mount(page, 'zoom-reset', { width: 320, height: 568 });
  await expect(page.getByTestId('fit-zoom-reset-scene')).toBeVisible();

  const applyZoom = async () => {
    await page.evaluate(async () => {
      const style = document.createElement('style');
      style.id = 'wcag-spacing-test';
      style.textContent = '*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}';
      document.head.append(style);
      document.documentElement.style.fontSize = '32px';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  };
  const clearZoom = async () => {
    await page.evaluate(async () => {
      document.getElementById('wcag-spacing-test')?.remove();
      document.documentElement.style.fontSize = '';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  };

  await applyZoom();
  await expect.poll(() => page.getByTestId('zoom-big-position').evaluate(el => (el as HTMLElement).style.fontSize !== '')).toBe(true);
  await expect.poll(() => page.getByTestId('zoom-big-balance').evaluate(el => (el as HTMLElement).style.fontSize !== '')).toBe(true);
  await expect.poll(() => page.getByTestId('zoom-priya-balance').evaluate(el => (el as HTMLElement).style.fontSize !== '')).toBe(true);
  await expect.poll(() => page.getByTestId('zoom-wrap').evaluate(el => el.classList.contains('fit-wrap'))).toBe(true);
  await page.getByRole('button', { name: 'Toggle refit' }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await clearZoom();
  await page.getByRole('button', { name: 'Toggle refit' }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  expect(await oversizedLabels(page)).toEqual([]);
  expect(await clippedLabels(page)).toEqual([]);
  for (const id of ['zoom-big-position', 'zoom-big-balance', 'zoom-priya-balance', 'zoom-net-position', 'zoom-tab-fast']) {
    await expect.poll(() => page.getByTestId(id).evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap')), { message: id }).toBe(true);
  }

  await page.getByRole('button', { name: 'Toggle wrap text' }).click();
  await expect.poll(() => page.getByTestId('zoom-wrap').evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap'))).toBe(true);
  await page.getByRole('button', { name: 'Toggle wrap text' }).click();

  await applyZoom();
  await expect.poll(() => page.getByTestId('zoom-big-position').evaluate(el => (el as HTMLElement).style.fontSize !== '')).toBe(true);
  await expect.poll(() => page.getByTestId('zoom-tab-fast').evaluate(el => (el as HTMLElement).style.fontSize !== '')).toBe(true);
  await page.getByRole('button', { name: 'Hide tab' }).click();
  await expect.poll(() => page.getByTestId('zoom-big-position').evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap'))).toBe(true);
  await clearZoom();
  expect(await oversizedLabels(page)).toEqual([]);
  await expect.poll(() => page.getByTestId('zoom-tab-fast').evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap'))).toBe(true);
  await page.getByRole('button', { name: 'Show tab' }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await oversizedLabels(page)).toEqual([]);
  expect(await clippedLabels(page)).toEqual([]);

  await applyZoom();
  await expect.poll(() => page.getByTestId('sync-sibling').evaluate(el => (el as HTMLElement).style.fontSize !== '')).toBe(true);
  // Trigger a render-phase isEnvSafe() read before the MutationObserver microtask runs refreshEnv().
  await page.evaluate(() => {
    document.getElementById('wcag-spacing-test')?.remove();
    document.documentElement.style.fontSize = '';
    const button = [...document.querySelectorAll('button')].find(item => item.textContent === 'Sync render');
    button?.click();
  });
  await expect.poll(() => page.getByTestId('sync-sibling').evaluate(el => (el as HTMLElement).style.fontSize === '' && !el.classList.contains('fit-wrap'))).toBe(true);
  expect(await oversizedLabels(page)).toEqual([]);
});
