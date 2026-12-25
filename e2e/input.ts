import { expect, type Browser, type Locator, type Page } from '@playwright/test';

const macWebKitTabKeys = new WeakMap<Browser, Promise<'Tab' | 'Alt+Tab'>>();

// macOS WebKit skips buttons on plain Tab unless Full Keyboard Access is on; Option+Tab traverses all controls instead.
async function tabNavigationKey(page: Page): Promise<'Tab' | 'Alt+Tab'> {
  const browser = page.context().browser();
  if (process.platform !== 'darwin' || browser?.browserType().name() !== 'webkit') return 'Tab';
  let pending = macWebKitTabKeys.get(browser);
  if (!pending) {
    pending = (async () => {
      const context = await browser.newContext();
      try {
        const probe = await context.newPage();
        await probe.setContent('<button id="a">A</button><button id="b">B</button>');
        await probe.locator('#a').focus();
        await probe.keyboard.press('Tab');
        if (await probe.evaluate(() => document.activeElement?.id === 'b')) return 'Tab';
        await probe.locator('#a').focus();
        await probe.keyboard.press('Alt+Tab');
        expect(await probe.evaluate(() => document.activeElement?.id === 'b'), 'macOS WebKit must traverse buttons with Tab or Alt+Tab').toBe(true);
        return 'Alt+Tab';
      } finally {
        await context.close();
      }
    })();
    pending.catch(() => { macWebKitTabKeys.delete(browser); });
    macWebKitTabKeys.set(browser, pending);
  }
  return pending;
}

export async function pressTab(page: Page) {
  await page.keyboard.press(await tabNavigationKey(page));
}

export async function typeInput(field: Locator, value: string, options: { append?: boolean; expectedValue?: string } = {}) {
  const shape = await field.evaluate(element => ({
    type: element instanceof HTMLInputElement ? element.type : element instanceof HTMLTextAreaElement ? 'textarea' : element.tagName.toLowerCase(),
    locale: navigator.language,
  }));
  const segmented = shape.type === 'month' || shape.type === 'date' || shape.type === 'datetime-local';
  expect(segmented || ['text', 'password', 'search', 'email', 'url', 'tel', 'number', 'textarea'].includes(shape.type), 'Physical keyboard entry requires a typed input or textarea').toBe(true);
  const keyboard = field.page().keyboard;
  const expected = options.expectedValue ?? (options.append ? await field.inputValue() + value : value);
  if (segmented) {
    expect(options.append, 'Native date fields require a complete ISO value').not.toBe(true);
    expect(shape.locale, 'Native date keyboard entry requires the configured en-US locale').toBe('en-US');
    if (value === '') {
      const count = shape.type === 'month' ? 2 : shape.type === 'date' ? 3 : 7;
      await field.click();
      for (let index = 0; index < count; index++) {
        for (let position = 0; position < count; position++) await keyboard.press('ArrowLeft');
        for (let position = 0; position < index; position++) await keyboard.press('ArrowRight');
        await keyboard.press('Delete');
      }
      expect(await field.inputValue() === '', 'Native date keyboard entry must clear every segment').toBe(true);
      return;
    }
    const match = (shape.type === 'month' ? /^(\d{4})-(\d{2})$/ : /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/).exec(value);
    expect(!!match, 'Native date keyboard entry requires an ISO date or datetime').toBe(true);
    const [, year, month, day, hour, minute, second] = match!;
    const segments = shape.type === 'month' ? [month!, year!] : [month!, day!, year!];
    if (shape.type === 'datetime-local') {
      expect(hour !== undefined, 'Native datetime keyboard entry requires a time').toBe(true);
      segments.push(String(Number(hour) % 12 || 12).padStart(2, '0'), minute!, second ?? '00', Number(hour) < 12 ? 'a' : 'p');
    }
    await field.click();
    for (const [index, segment] of segments.entries()) {
      for (let position = 0; position < segments.length; position++) await keyboard.press('ArrowLeft');
      for (let position = 0; position < index; position++) await keyboard.press('ArrowRight');
      await keyboard.press('Delete');
      if (segment === 'a' || segment === 'p') {
        await keyboard.press('ArrowDown');
        if (segment === 'a') await keyboard.press('ArrowUp');
      } else if (shape.type === 'month' && index === 0) {
        // WebKit keeps a 1-second type-ahead buffer across Delete on symbolic month segments, so step from cleared state with ArrowUp.
        for (let step = 0; step < Number(segment); step++) await keyboard.press('ArrowUp');
      } else {
        await keyboard.type(segment);
      }
    }
    const normalized = shape.type === 'datetime-local' && value.endsWith(':00') && value.length === 19 ? value.slice(0, -3) : value;
    expect(await field.inputValue() === normalized, 'Native date keyboard entry must retain the complete requested value').toBe(true);
    return;
  }
  await field.click();
  await keyboard.press('ControlOrMeta+A');
  if (options.append) {
    await keyboard.press('ArrowRight');
  } else {
    await keyboard.press('Backspace');
  }
  await keyboard.type(value);
  if (options.expectedValue !== undefined) await expect(field).toHaveValue(expected);
  else expect(await field.inputValue() === expected, 'Physical keyboard entry must retain the complete requested value').toBe(true);
}
