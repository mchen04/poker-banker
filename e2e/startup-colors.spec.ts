import { expect, test } from './fixtures';

test('PWA startup matches the page canvas before and after the theme stylesheet loads', async ({ page }) => {
  // The manifest has one fallback for both schemes. Only the document can follow dark mode.
  const light = '#f6f4ef';
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Sign in to table' })).toBeVisible();
    const colors = await page.evaluate(() => {
      const root = document.documentElement;
      const theme = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
        .filter(meta => matchMedia(meta.media).matches).map(meta => meta.content);
      const body = getComputedStyle(document.body).backgroundColor;
      const canvas = getComputedStyle(root).backgroundColor;
      // Isolate the HTML fallback without racing a stylesheet download or the service worker.
      const sheets = Array.from(document.styleSheets).filter(sheet => sheet.href && !sheet.disabled);
      for (const sheet of sheets) sheet.disabled = true;
      const inline = getComputedStyle(root).backgroundColor;
      for (const sheet of sheets) sheet.disabled = false;
      return { theme, body, canvas, inline };
    });
    const expected = colorScheme === 'light' ? 'rgb(246, 244, 239)' : 'rgb(11, 17, 14)';
    expect(colors).toEqual({ theme: [colorScheme === 'light' ? light : '#0b110e'], body: expected, canvas: expected, inline: expected });
  }
  const href = await page.locator('link[rel="manifest"]').evaluate((link: HTMLLinkElement) => link.href);
  const manifest = await page.request.get(href);
  expect(await manifest.json()).toMatchObject({ theme_color: light, background_color: light });
});
