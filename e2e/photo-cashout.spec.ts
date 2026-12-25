import { addPlayer, createAccount, current, newSession, openMoney, workspaceReady } from './helpers';
import type { Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { expect, test } from './fixtures';
import { typeInput } from './input';

const HARD_PHOTO = process.env.PB_PHOTO_HARD ?? '/Users/michaelchen/.cache/supervise/turns/poker-photo-t_413f7708/photos/heldout/ab5602_poker_chips.jpg';
const SIDE_PHOTO = process.env.PB_PHOTO_CLEAR ?? '/Users/michaelchen/.cache/supervise/turns/poker-photo-t_413f7708/photos/dev/side_view.jpg';
const STRICT_PHOTOS = process.env.POKER_REQUIRE_REAL_PHOTOS === '1' || Boolean(process.env.POKER_PHOTO_DIR || process.env.POKER_PHOTO_ROOT || process.env.PB_PHOTO_HARD);

async function attachStackPhoto(page: Page, testId = 'photo-input-upload') {
  const input = page.getByTestId(testId);
  await expect(input).toBeEnabled();
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#171b1a';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const drawStack = (x: number, chips: number, body: string, dot: string) => {
      const width = 84;
      const chipHeight = 12;
      const top = 250 - chips * chipHeight;
      for (let chip = 0; chip < chips; chip++) {
        const y = top + chip * chipHeight;
        context.fillStyle = body;
        context.fillRect(x, y, width, chipHeight - 2);
        context.fillStyle = 'rgba(0,0,0,.45)';
        context.fillRect(x, y + chipHeight - 2, width, 2);
        context.fillStyle = dot;
        for (let dx = 10; dx < width - 8; dx += 16) context.fillRect(x + dx, y + 4, 4, 4);
      }
      context.fillStyle = body;
      context.beginPath();
      context.ellipse(x + width / 2, top, width / 2, 5, 0, 0, Math.PI * 2);
      context.fill();
    };
    drawStack(40, 10, '#c0392b', '#f6f3e8');
    drawStack(200, 4, '#1e8449', '#f6f3e8');
    const blob: Blob = await new Promise(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'chips.png', { type: 'image/png' }));
    const fileInput = element as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
}


async function attachPortraitPhoto(page: Page) {
  const input = page.getByTestId('photo-input-upload');
  await expect(input).toBeEnabled();
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 600;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#171b1a';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const drawStack = (x: number, chips: number, body: string) => {
      const width = 70;
      const chipHeight = 12;
      const top = 520 - chips * chipHeight;
      for (let chip = 0; chip < chips; chip++) {
        const y = top + chip * chipHeight;
        context.fillStyle = body;
        context.fillRect(x, y, width, chipHeight - 2);
        context.fillStyle = 'rgba(0,0,0,.45)';
        context.fillRect(x, y + chipHeight - 2, width, 2);
        context.fillStyle = '#f6f3e8';
        for (let dx = 9; dx < width - 7; dx += 14) context.fillRect(x + dx, y + 4, 4, 4);
      }
      context.fillStyle = body;
      context.beginPath();
      context.ellipse(x + width / 2, top, width / 2, 5, 0, 0, Math.PI * 2);
      context.fill();
    };
    drawStack(50, 8, '#c0392b');
    drawStack(170, 12, '#1e8449');
    const blob: Blob = await new Promise(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'portrait.png', { type: 'image/png' }));
    const fileInput = element as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function holdNextDecode(page: Page) {
  await page.evaluate(() => {
    const scope = window as unknown as { __releaseDecode?: () => Promise<unknown>; __holdNextDecode?: boolean; __decodeWrapped?: boolean };
    const original = window.createImageBitmap;
    if (typeof original !== 'function') throw new Error('createImageBitmap is unavailable');
    if (!scope.__decodeWrapped) {
      scope.__decodeWrapped = true;
      window.createImageBitmap = ((...args: Parameters<typeof createImageBitmap>) => {
        if (scope.__holdNextDecode) {
          scope.__holdNextDecode = false;
          return new Promise<ImageBitmap>((resolve, reject) => { scope.__releaseDecode = () => Promise.resolve(original(...args)).then(resolve, reject); });
        }
        return original(...args);
      }) as typeof createImageBitmap;
    }
    scope.__holdNextDecode = true;
  });
}

async function releaseHeldDecode(page: Page) {
  await page.evaluate(async () => {
    const scope = window as unknown as { __releaseDecode?: () => Promise<unknown> };
    const release = scope.__releaseDecode;
    scope.__releaseDecode = undefined;
    if (release) await release();
  });
}

async function attachNonImageFile(page: Page) {
  await page.getByTestId('photo-input-upload').evaluate(element => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['not an image'], 'notes.txt', { type: 'text/plain' }));
    const input = element as HTMLInputElement;
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function suggestedCount(page: Page, index: number) {
  const text = await page.getByTestId(`photo-line-verification-${index}`).textContent() ?? '';
  return /Photo suggestion: (\d+) chips/.exec(text)?.[1] ?? null;
}

async function verifyEveryStack(page: Page, value = '5') {
  await expect(page.locator('.chip-line').first()).toBeVisible();
  await expect(page.locator('[data-testid^="photo-line-confirm-count-"]')).toHaveCount(0);
  const lines = await page.locator('.chip-line').count();
  for (let index = 1; index <= lines; index++) {
    const count = page.getByTestId(`photo-line-count-${index}`);
    if ((await count.inputValue()) === '') await count.fill('6');
    await expect(page.getByTestId(`photo-line-count-state-${index}`)).toHaveText('Count entered');
    const denomination = page.getByTestId(`photo-line-denomination-${index}`);
    await denomination.fill(value);
    await expect(denomination).toHaveValue(value);
    await expect(page.getByTestId(`photo-line-value-state-${index}`)).toHaveText('Value verified');
    await expect(page.getByTestId(`photo-line-count-state-${index}`)).toHaveText('Count entered');
  }
  await page.getByTestId('photo-completeness').check();
  await expect(page.getByTestId('photo-completeness')).toBeChecked();
  await expect(page.getByTestId('photo-review')).toBeEnabled();
}

async function attachUncertainStackPhoto(page: Page) {
  const input = page.getByTestId('photo-input-upload');
  await expect(input).toBeEnabled();
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#171b1a';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const drawStack = (x: number, chips: number, body: string, dot: string) => {
      const width = 84;
      const chipHeight = 12;
      const top = 250 - chips * chipHeight;
      for (let chip = 0; chip < chips; chip++) {
        const y = top + chip * chipHeight;
        context.fillStyle = body;
        context.fillRect(x, y, width, chipHeight - 2);
        context.fillStyle = 'rgba(0,0,0,.45)';
        context.fillRect(x, y + chipHeight - 2, width, 2);
        context.fillStyle = dot;
        for (let dx = 10; dx < width - 8; dx += 16) context.fillRect(x + dx, y + 4, 4, 4);
      }
      context.fillStyle = body;
      context.beginPath();
      context.ellipse(x + width / 2, top, width / 2, 5, 0, 0, Math.PI * 2);
      context.fill();
    };
    drawStack(-42, 4, '#1e8449', '#f6f3e8');
    drawStack(90, 10, '#c0392b', '#f6f3e8');
    drawStack(276, 6, '#1e8449', '#f6f3e8');
    const blob: Blob = await new Promise(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'uncertain-chips.png', { type: 'image/png' }));
    const fileInput = element as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function attachMixedStackPhoto(page: Page) {
  const input = page.getByTestId('photo-input-upload');
  await expect(input).toBeEnabled();
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#171b1a';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const drawStack = (x: number, chips: number, body: string, dot: string) => {
      const width = 84;
      const chipHeight = 12;
      const top = 250 - chips * chipHeight;
      for (let chip = 0; chip < chips; chip++) {
        const y = top + chip * chipHeight;
        context.fillStyle = body;
        context.fillRect(x, y, width, chipHeight - 2);
        context.fillStyle = 'rgba(0,0,0,.45)';
        context.fillRect(x, y + chipHeight - 2, width, 2);
        context.fillStyle = dot;
        for (let dx = 10; dx < width - 8; dx += 16) context.fillRect(x + dx, y + 4, 4, 4);
      }
      context.fillStyle = body;
      context.beginPath();
      context.ellipse(x + width / 2, top, width / 2, 5, 0, 0, Math.PI * 2);
      context.fill();
    };
    drawStack(40, 10, '#c0392b', '#f6f3e8');
    drawStack(300, 4, '#1e8449', '#f6f3e8');
    const blob: Blob = await new Promise(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'mixed-chips.png', { type: 'image/png' }));
    const fileInput = element as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function rowsAboveFooter(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const fields = box('.photo-fields');
    const footer = box('.photo-actions-footer');
    const stage = box('.photo-stage');
    const rows = [...document.querySelectorAll('.chip-line')].map(row => row.getBoundingClientRect());
    const unclear = [...document.querySelectorAll('[data-testid="photo-line-2"] .line-source')].map(element => element.getBoundingClientRect());
    return { fieldsTop: fields.top, footerTop: footer.top, stageTop: stage.top, stageBottom: stage.bottom, rows: rows.map(row => ({ top: row.top, bottom: row.bottom })), unclearBottom: unclear[0]?.bottom ?? Infinity, scrollTop: document.querySelector('.photo-fields')!.scrollTop };
  });
}

async function attachAmbiguousStackPhoto(page: Page) {
  const input = page.getByTestId('photo-input-upload');
  await expect(input).toBeEnabled();
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas');
    canvas.width = 1100;
    canvas.height = 760;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'rgb(24, 32, 28)';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const left = 260, top = 152, width = 200, pitch = 10;
    for (let chip = 0; chip < 10; chip++) {
      const y0 = top + chip * pitch;
      context.fillStyle = 'rgb(196, 46, 58)';
      context.fillRect(left, y0, width, pitch - 2);
      context.fillStyle = 'rgb(246, 244, 236)';
      for (let x = left + 8; x <= left + width - 8; x += 14) context.fillRect(x, y0 + Math.round(pitch / 2) - 2, 3, 5);
      context.fillStyle = 'rgb(69, 16, 20)';
      context.fillRect(left, y0 + pitch - 2, width, 2);
      context.fillStyle = 'rgb(241, 239, 233)';
      context.fillRect(left + 90, y0, 12, pitch - 2);
      context.fillRect(left + 110, y0, 12, pitch - 2);
    }
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'ambiguous.png', { type: 'image/png' }));
    const upload = element as HTMLInputElement;
    upload.files = transfer.files;
    upload.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function attachEmptyPhoto(page: Page) {
  const input = page.getByTestId('photo-input-upload');
  await expect(input).toBeEnabled();
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#171b1a';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const blob: Blob = await new Promise(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'empty-table.png', { type: 'image/png' }));
    const fileInput = element as HTMLInputElement;
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function attachPaintedStackPhoto(page: Page, variant: 'alternating' | 'subtle-seam') {
  const input = page.getByTestId('photo-input-upload');
  await expect(input).toBeEnabled();
  await input.evaluate(async (element, kind) => {
    const canvas = document.createElement('canvas');
    canvas.width = kind === 'subtle-seam' ? 420 : 400;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'rgb(24,32,28)';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const body = 'rgb(196,46,58)', seam = 'rgb(70,20,26)', dot = 'rgb(246,244,236)';
    const stack = (left: number, right: number, dotEvery: number) => {
      for (let chip = 0; chip < (kind === 'subtle-seam' ? 10 : 12); chip++) {
        const y = 60 + chip * 10;
        context.fillStyle = body;
        context.fillRect(left, y, right - left + 1, 9);
        context.fillStyle = seam;
        context.fillRect(left, y + 9, right - left + 1, 1);
        if (chip % dotEvery === 0) {
          context.fillStyle = dot;
          for (let x = left + 8; x <= right - 8; x += 14) context.fillRect(x, y + 3, 3, 5);
        }
      }
    };
    if (kind === 'subtle-seam') {
      stack(60, 179, 1);
      stack(180, 299, 1);
      context.fillStyle = 'rgb(170,40,50)';
      context.fillRect(178, 60, 4, 100);
    } else {
      stack(80, 320, 2);
    }
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], `${kind}.png`, { type: 'image/png' }));
    (element as HTMLInputElement).files = transfer.files;
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, variant);
}

async function thumbScrollToEnd(page: Page, selector: string) {
  const scroller = page.locator(selector);
  const atEnd = () => scroller.evaluate(element => element.scrollTop + element.clientHeight >= element.scrollHeight - 2);
  if (test.info().project.use.isMobile) {
    await scroller.evaluate(async element => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const viewport = window.visualViewport;
      element.dispatchEvent(new Event('touchstart', { bubbles: true }));
      let velocity = 18;
      for (let step = 0; step < 240 && element.scrollTop + element.clientHeight < element.scrollHeight - 1; step++) {
        element.dispatchEvent(new Event('touchmove', { bubbles: true, cancelable: true }));
        element.scrollTop += velocity;
        velocity = Math.min(36, velocity + 3);
        if (step % 4 === 0) {
          viewport?.dispatchEvent(new Event('scroll'));
          viewport?.dispatchEvent(new Event('resize'));
        }
        await frame();
      }
      element.dispatchEvent(new Event('touchend', { bubbles: true }));
      for (let settle = 0; settle < 4; settle++) {
        viewport?.dispatchEvent(new Event('resize'));
        viewport?.dispatchEvent(new Event('scroll'));
        window.dispatchEvent(new Event('resize'));
        await frame();
      }
    });
  } else {
    const box = (await scroller.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let step = 0; step < 60 && !await atEnd(); step++) await page.mouse.wheel(0, 90);
  }
  let last = -1;
  await expect.poll(async () => {
    const top = await scroller.evaluate(element => element.scrollTop);
    const settled = top === last;
    last = top;
    return settled;
  }).toBe(true);
  expect(await atEnd(), `${selector} reached its end`).toBe(true);
}

async function startTable(page: Page, name: string) {
  await createAccount(page);
  const session = await newSession(page, name);
  const player = await addPlayer(page, 'Photo Player');
  const other = await addPlayer(page, 'Other Player');
  return { session, player, other };
}

async function seatOverflowingTable(page: Page) {
  for (let index = 1; index <= 12; index++) {
    const overflowing = await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight + 240);
    if (overflowing) return;
    await addPlayer(page, `Seated Player ${index}`);
  }
}

// Start phone contexts at 393×852 instead of resizing after creation; WebKit keeps the initial IntersectionObserver root height across setViewportSize.
const phoneViewportTest = test.extend({
  viewport: async ({ viewport }, use, info) => {
    await use(info.project.name.includes('desktop') ? viewport : { width: 393, height: 852 });
  },
});

test.describe('Photo cash out', () => {
  test('opens from the cash out sheet, annotates stacks and cancelling writes nothing', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo cancel');
    await openMoney(page, player.id, 'Cash out');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await page.getByTestId('photo-cashout-open').click();
    await expect(page.getByTestId('photo-player')).toHaveText('Photo Player');
    await expect(page.getByTestId('photo-input-camera')).toHaveAttribute('capture', 'environment');
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-1')).toBeVisible();
    await expect(page.getByTestId('photo-line-1')).toBeVisible();
    await expect(page.getByTestId('photo-line-2')).toBeVisible();
    const annotations = await page.locator('.stack-boxes .stack-box').first().evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    });
    expect(annotations.width).toBeGreaterThan(4);
    expect(annotations.height).toBeGreaterThan(4);
    const badge = await page.getByTestId('stack-badge-1').boundingBox();
    expect(badge!.width).toBeGreaterThanOrEqual(44);
    expect(badge!.height).toBeGreaterThanOrEqual(44);
    const badges = await page.locator('[data-testid^="stack-badge-"]').count();
    const lines = await page.locator('.chip-line').count();
    expect(badges).toBeGreaterThan(0);
    expect(lines).toBeGreaterThan(0);
    await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const state = await current(page);
    expect(state.entries.filter(entry => entry.kind === 'cash_out')).toEqual([]);
    expect(state.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('money-amount').fill('20');
    const record = page.getByRole('button', { name: /Record \$20\.00 cash-out · Photo Player/ });
    await expect(record).toBeVisible();
    await record.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).players.find(candidate => candidate.id === player.id)!.cashed_out_minor).toBe('2000');
    const saved = await current(page);
    const cashOuts = saved.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.player_id).toBe(player.id);
    expect(cashOuts[0]!.amount_minor).toBe('2000');
    expect(saved.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
  });

  test('edits counts and denominations, adds a missed stack, confirms once and corrects afterwards', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo confirm');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-1')).toBeFocused();
    await expect(page.getByTestId('stack-badge-1')).toBeVisible();
    await page.getByTestId('stack-badge-1').click();
    await expect(page.getByTestId('photo-line-count-1')).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    while (await page.locator('.chip-line').count() > 1) {
      await page.locator('.chip-line').last().getByRole('button', { name: /^Remove Stack/ }).click();
    }
    await expect(page.locator('.chip-line')).toHaveCount(1);
    const firstCount = page.getByTestId('photo-line-count-1');
    await firstCount.fill('7');
    await page.getByTestId('photo-line-1').getByRole('button', { name: '$5.00', exact: true }).click();
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('$35.00');
    await page.getByTestId('photo-add-missed').click();
    await expect(page.getByTestId('photo-line-2')).toBeVisible();
    await page.getByTestId('photo-line-count-2').fill('3');
    await page.getByTestId('photo-line-2').getByRole('button', { name: '$25.00', exact: true }).click();
    await expect(page.getByTestId('photo-line-total-2')).toHaveText('$75.00');
    await expect(page.getByTestId('photo-total')).toContainText('$110.00');
    await page.getByTestId('photo-mode-color').click();
    await expect(page.getByTestId('photo-mode-color')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('photo-mode-stack').click();
    await page.getByTestId('photo-completeness').check();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.getByTestId('photo-player')).toHaveText('Photo Player');
    await expect(page.getByTestId('photo-confirm-step')).toContainText('7 × $5.00');
    await expect(page.getByTestId('photo-total')).toContainText('$110.00');
    const confirmHint = page.getByTestId('photo-confirm-step').locator('.hint').first();
    await expect(confirmHint).toContainText('Review the chips counted for Photo Player and confirm the $110.00 cash-out payout. Nothing has been saved yet.');
    await expect(confirmHint).not.toContainText('chips returned to');
    await page.getByRole('dialog').getByRole('button', { name: 'Venmo', exact: true }).click();
    await page.getByTestId('photo-note').fill('counted at the table');
    const confirm = page.getByTestId('photo-confirm');
    await confirm.evaluate(element => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$110.00');
    let state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.player_id).toBe(player.id);
    expect(cashOuts[0]!.amount_minor).toBe('11000');
    expect(cashOuts[0]!.note).toBe('counted at the table');
    const payments = state.entries.filter(entry => entry.kind === 'payment_out' && !entry.voids_entry_id);
    expect(payments).toHaveLength(1);
    expect(payments[0]!.amount_minor).toBe('11000');
    expect(payments[0]!.method).toBe('venmo');
    expect(state.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
    expect(state.players.find(candidate => candidate.id === other.id)!.balance_minor).toBe('0');
    const entryId = cashOuts[0]!.id;
    await page.getByTestId(`entry-${entryId}`).getByRole('button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').locator('input.amount-input').fill('120');
    await page.getByRole('button', { name: 'Save correction', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).players.find(candidate => candidate.id === player.id)!.cashed_out_minor).toBe('12000');
    state = await current(page);
    expect(state.entries.some(entry => entry.voids_entry_id === entryId)).toBe(true);
    expect(state.entries.filter(entry => entry.kind === 'cash_out' && entry.voids_entry_id === null && entry.amount_minor === '12000')).toHaveLength(1);
    expect(state.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
  });

  test('keeps the manual cash out flow available beside the photo entry', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo beside manual');
    await openMoney(page, player.id, 'Cash out');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await expect(page.getByTestId('photo-cashout-open')).toBeVisible();
    await page.getByTestId('money-amount').fill('12.50');
    const record = page.getByRole('button', { name: /Record \$12\.50 cash-out · Photo Player/ });
    await expect(record).toBeVisible();
    await record.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$12.50');
    const state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.player_id).toBe(player.id);
    expect(cashOuts[0]!.amount_minor).toBe('1250');
    expect(state.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
  });

  test('syncs detected colors while leaving hand-added stacks independent', async ({ page }) => {
    const { player } = await startTable(page, 'Photo color sync');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-manual-back').click();
    await expect(page.getByTestId('money-amount')).toBeVisible();
    expect((await current(page)).entries).toEqual([]);
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-1')).toBeVisible();
    await page.getByTestId('photo-add-missed').click();
    await page.getByTestId('photo-add-missed').click();
    await page.getByTestId('photo-mode-color').click();
    await expect(page.getByTestId('photo-line-1')).toContainText('by color');
    await expect(page.getByTestId('photo-line-3')).not.toContainText('by color');
    await expect(page.getByTestId('photo-line-4')).not.toContainText('by color');
    await page.getByTestId('photo-line-denomination-3').fill('5');
    await expect(page.getByTestId('photo-line-denomination-4')).toHaveValue('');
    await expect(page.getByTestId('photo-line-denomination-3')).toHaveValue('5');
    await expect(page.getByTestId('photo-line-4').locator('.quick-amounts')).toHaveCount(0);
    await page.getByTestId('photo-line-denomination-4').focus();
    await expect(page.locator('.chip-line .quick-amounts')).toHaveCount(1);
    await page.getByTestId('photo-line-4').getByRole('button', { name: '$5.00', exact: true }).click();
    await expect(page.getByTestId('photo-line-denomination-3')).toHaveValue('5');
    await expect(page.getByTestId('photo-line-denomination-4')).toHaveValue('5.00');
  });

  test('keeps badge and row identity after the first stack is removed', async ({ page }) => {
    const { player } = await startTable(page, 'Photo badge identity');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-2')).toBeVisible();
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await page.getByTestId('photo-line-remove-1').click();
    await expect(page.locator('.chip-line')).toHaveCount(1);
    const stackTwoCount = page.getByTestId('photo-line-count-1');
    await expect(stackTwoCount).toHaveAttribute('aria-label', 'Stack 2 chip count');
    await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('tabindex', '-1');
    await page.getByTestId('stack-badge-2').click();
    await expect(stackTwoCount).toBeFocused();
    await stackTwoCount.evaluate(element => (element as HTMLInputElement).blur());
    await page.getByTestId('stack-badge-2').focus();
    await page.keyboard.press('Enter');
    await expect(stackTwoCount).toBeFocused();
    await stackTwoCount.evaluate(element => (element as HTMLInputElement).blur());
    await page.getByTestId('stack-badge-2').focus();
    await page.keyboard.press(' ');
    await expect(stackTwoCount).toBeFocused();
  });

  test('keeps distinct manual stacks and the exact total after removing an earlier missed stack', async ({ page }) => {
    const { player } = await startTable(page, 'Photo manual identity');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-1')).toBeVisible();
    while (await page.locator('.chip-line').count() > 0) {
      await page.locator('.chip-line').first().getByRole('button', { name: /^Remove Stack/ }).click();
    }
    await page.getByTestId('photo-add-missed').click();
    await page.getByTestId('photo-add-missed').click();
    await expect(page.getByTestId('photo-line-1')).toContainText('Missed stack 1');
    await expect(page.getByTestId('photo-line-2')).toContainText('Missed stack 2');
    await page.getByTestId('photo-line-remove-1').click();
    await page.getByTestId('photo-add-missed').click();
    await expect(page.getByTestId('photo-line-1')).toContainText('Missed stack 2');
    await expect(page.getByTestId('photo-line-2')).toContainText('Missed stack 3');
    await page.getByTestId('photo-line-count-1').fill('2');
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-line-count-2').fill('3');
    await page.getByTestId('photo-line-denomination-2').fill('25');
    await expect(page.getByTestId('photo-total')).toContainText('$85.00');
    await page.getByTestId('photo-completeness').check();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('Missed stack 2');
    await expect(page.getByTestId('photo-confirm-step')).toContainText('Missed stack 3');
    await expect(page.getByTestId('photo-confirm-step')).toContainText('2 × $5.00');
    await expect(page.getByTestId('photo-confirm-step')).toContainText('3 × $25.00');
    await expect(page.getByTestId('photo-total')).toContainText('$85.00');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$85.00');
    const state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe('8500');
  });

  test('blocks unverified flagged stacks, keeps uncertainty across modes, and confirms only verified values', async ({ page }) => {
    const { player } = await startTable(page, 'Photo verification');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachUncertainStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(3);
    const uncertainOutlines = await page.evaluate(() => {
      const stage = document.querySelector('.photo-stage')!;
      const boxes = [...stage.querySelectorAll<SVGRectElement>('.stack-box')];
      const uncertain = boxes.filter(element => element.classList.contains('is-uncertain'));
      const casings = [...stage.querySelectorAll<SVGRectElement>('.stack-box-casing')];
      return {
        boxes: boxes.length,
        uncertain: uncertain.length,
        casings: casings.length,
        dashes: uncertain.map(element => getComputedStyle(element).strokeDasharray),
        casingDashes: casings.map(element => getComputedStyle(element).strokeDasharray),
      };
    });
    expect(uncertainOutlines.uncertain).toBeGreaterThan(0);
    expect(uncertainOutlines.casings).toBe(uncertainOutlines.boxes);
    expect(uncertainOutlines.dashes.every(dash => dash !== 'none')).toBe(true);
    expect(uncertainOutlines.casingDashes.every(dash => dash === 'none')).toBe(true);
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 3 stacks');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect(page.getByTestId('photo-line-verification-1')).toBeVisible();
    await expect(page.getByTestId('photo-line-verification-3')).toBeVisible();
    await expect(page.getByTestId('photo-line-source-2')).toHaveText('Photo estimate');
    await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
    await expect(page.locator('[data-testid^="photo-line-confirm-count-"]')).toHaveCount(0);
    await page.getByTestId('photo-mode-color').click();
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 3 stacks');
    await expect(page.getByTestId('photo-line-verification-1')).toBeVisible();
    await page.getByTestId('photo-mode-stack').click();
    await page.getByTestId('photo-line-remove-1').click();
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 2 stacks');
    await page.getByTestId('photo-line-1').getByRole('button', { name: '$5.00', exact: true }).click();
    await page.getByTestId('photo-line-denomination-2').focus();
    await page.getByTestId('photo-line-2').getByRole('button', { name: '$25.00', exact: true }).click();
    await expect(page.getByTestId('photo-line-value-state-2')).toHaveText('Value verified');
    await expect(page.getByTestId('photo-invalid-count')).toHaveCount(0);
    await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
    await expect(page.getByTestId('photo-line-count-state-2')).toHaveText('Count required');
    await expect(page.getByTestId('photo-line-total-2')).toHaveText('—');
    await page.getByTestId('photo-line-count-1').fill('10');
    await expect(page.getByTestId('photo-count-error')).toContainText('cut off by the frame');
    await page.getByTestId('photo-line-count-2').fill('6');
    await expect(page.getByTestId('photo-line-count-state-1')).toHaveText('Count entered');
    await expect(page.getByTestId('photo-line-count-state-2')).toHaveText('Count entered');
    await expect(page.getByTestId('photo-unverified-count')).toHaveCount(0);
    await expect(page.locator('.line-reason')).toHaveCount(0);
    const redCount = Number(await page.getByTestId('photo-line-count-1').inputValue());
    const greenCount = Number(await page.getByTestId('photo-line-count-2').inputValue());
    const expected = redCount * 5 + greenCount * 25;
    await expect(page.getByTestId('photo-total')).toContainText(`$${expected.toFixed(2)}`);
    await page.getByTestId('photo-completeness').check();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.locator('[data-testid^="confirm-source-"]').filter({ hasText: 'Verified' })).toHaveCount(1);
    await expect(page.locator('[data-testid^="confirm-source-"]').filter({ hasText: 'Edited' })).toHaveCount(1);
    await expect(page.getByTestId('photo-confirm-step')).toContainText('flagged stack checked');
    await page.getByTestId('photo-back').click();
    await expect(page.getByTestId('photo-line-count-state-2')).toHaveText('Count entered');
    await expect(page.getByTestId('photo-line-value-state-2')).toHaveText('Value verified');
    await expect(page.getByTestId('photo-completeness')).toBeChecked();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText(`$${expected.toFixed(2)}`);
    const state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe(String(expected * 100));
  });

  test('keeps an unsupported flagged stack out of the payout across color mode and completeness', async ({ page }) => {
    const { player } = await startTable(page, 'Photo unsupported count');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachUncertainStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(3);
    for (const index of [1, 3]) {
      await expect(page.getByTestId(`photo-line-count-${index}`)).toHaveValue('');
      await expect(page.getByTestId(`photo-line-count-state-${index}`)).toHaveText('Count required');
      await expect(page.getByTestId(`photo-line-total-${index}`)).toHaveText('—');
    }
    await expect(page.getByTestId('photo-line-verification-1')).toContainText(/cut off by the frame/i);
    await expect(page.getByTestId('photo-line-verification-1')).not.toContainText(/suggestion/i);
    await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-label', /cut off by the frame, enter the chip count/);
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 3 stacks');
    await page.getByTestId('photo-line-denomination-1').fill('1');
    await page.getByTestId('photo-mode-color').click();
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    await expect(page.getByTestId('photo-line-count-state-1')).toHaveText('Count required');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-mode-stack').click();
    await page.getByTestId('photo-line-remove-3').click();
    await page.getByTestId('photo-line-remove-2').click();
    await expect(page.locator('.chip-line')).toHaveCount(1);
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-line-count-1').fill('3');
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('3');
    await expect(page.getByTestId('photo-line-total-1')).toContainText('3');
    await expect(page.getByTestId('photo-line-count-state-1')).toHaveText('Count entered');
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.filter(entry => entry.kind === 'cash_out').map(entry => entry.amount_minor)).toEqual(['300']);
  });

  test('keeps every photo suggestion advisory until the banker types a count', async ({ page }) => {
    const { player } = await startTable(page, 'Photo advisory suggestions');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await expect(page.locator('[data-testid^="photo-line-confirm-count-"]')).toHaveCount(0);
    for (const index of [1, 2]) {
      const count = page.getByTestId(`photo-line-count-${index}`);
      await expect(count).toHaveValue('');
      await expect(page.getByTestId(`photo-line-count-label-${index}`)).toHaveText('Count');
      expect(await count.getAttribute('placeholder')).toBeNull();
      await expect(count).toHaveAccessibleName(`Stack ${index} chip count`);
      await expect(count).toHaveAttribute('pattern', '[0-9]*');
      await expect(count).toHaveAttribute('inputmode', 'numeric');
      await expect(page.getByTestId(`photo-line-count-state-${index}`)).toHaveText('Count required');
      await expect(page.getByTestId(`photo-line-total-${index}`)).toHaveText('—');
      const buttons = page.locator('.chip-line').nth(index - 1).locator('.count-stepper button');
      await expect(buttons.first()).toBeDisabled();
      await expect(buttons.nth(1)).toBeDisabled();
    }
    await expect(page.getByTestId('photo-line-verification-1')).toContainText('Photo suggestion: 10 chips');
    await expect(page.getByTestId('photo-line-verification-2')).toContainText('Photo suggestion: 4 chips');
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 2 stacks');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await page.getByTestId('photo-mode-color').click();
    await page.getByTestId('photo-line-denomination-1').fill('1');
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('—');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-mode-stack').click();
    await expect(page.getByTestId('photo-completeness')).toBeChecked();
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-line-count-1').fill('10');
    await expect(page.getByTestId('photo-line-count-state-1')).toHaveText('Count entered');
    await expect(page.getByTestId('photo-line-source-1')).toHaveText('Verified');
    await expect(page.getByTestId('photo-line-verification-1')).toContainText('Count entered: 10 chips (photo suggestion: 10)');
    await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
  });

  test('keeps the count entry label legible and unclipped across phone, landscape, and desktop', async ({ page }) => {
    const { player } = await startTable(page, 'Photo count label');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    const measure = () => page.evaluate(() => {
      const fit = (element: Element | null) => {
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return { left: box.left, right: box.right, height: box.height, scrollWidth: (element as HTMLElement).scrollWidth, clientWidth: (element as HTMLElement).clientWidth };
      };
      return [...document.querySelectorAll('.chip-line')].map(line => {
        const lineBox = line.getBoundingClientRect();
        const input = line.querySelector('.count-stepper input') as HTMLInputElement;
        const label = line.querySelector('.count-label');
        return {
          line: { left: lineBox.left, right: lineBox.right },
          labelText: label?.textContent ?? null,
          label: fit(label),
          countField: fit(line.querySelector('.count-field')),
          valueField: fit(line.querySelector('.value-field')),
          lineTotal: fit(line.querySelector('.line-total')),
          input: { value: input.value, placeholder: input.getAttribute('placeholder') },
          buttons: [...line.querySelectorAll('.count-stepper button')].map(button => { const box = button.getBoundingClientRect(); return { width: box.width, height: box.height }; }),
        };
      });
    });
    const assertRows = (rows: Awaited<ReturnType<typeof measure>>, width: number, blank: boolean) => {
      expect(rows.length, `rows ${width}`).toBe(2);
      for (const row of rows) {
        expect(row.labelText, `label text ${width}`).toBe('Count');
        expect(row.label, `label ${width}`).not.toBeNull();
        expect(row.label!.scrollWidth, `label clipped ${width}`).toBeLessThanOrEqual(row.label!.clientWidth + 1);
        expect(row.label!.height, `label height ${width}`).toBeGreaterThan(0);
        expect(row.label!.left, `label left ${width}`).toBeGreaterThanOrEqual(row.line.left - 1);
        expect(row.label!.right, `label right ${width}`).toBeLessThanOrEqual(row.line.right + 1);
        if (blank) expect(row.input.value, `blank ${width}`).toBe('');
        expect(row.input.placeholder, `placeholder ${width}`).toBeNull();
        for (const key of ['countField', 'valueField', 'lineTotal'] as const) {
          const control = row[key]!;
          expect(control.scrollWidth, `${key} overflow ${width}`).toBeLessThanOrEqual(control.clientWidth + 1);
          expect(control.left, `${key} left ${width}`).toBeGreaterThanOrEqual(row.line.left - 1);
          expect(control.right, `${key} right ${width}`).toBeLessThanOrEqual(Math.min(row.line.right, width) + 1);
        }
        expect(row.buttons.length, `steppers ${width}`).toBe(2);
        for (const button of row.buttons) {
          expect(button.width, `stepper width ${width}`).toBeGreaterThanOrEqual(44);
          expect(button.height, `stepper height ${width}`).toBeGreaterThanOrEqual(44);
        }
      }
    };
    const sizes = [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const;
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await expect(page.getByTestId('photo-line-count-label-1')).toBeVisible();
      await expect(page.getByTestId('photo-line-count-label-2')).toBeVisible();
      await expect(page.getByTestId('photo-line-count-1')).toHaveAccessibleName('Stack 1 chip count');
      await expect(page.getByTestId('photo-line-count-2')).toHaveAccessibleName('Stack 2 chip count');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `document overflow ${width}`).toBe(true);
      assertRows(await measure(), width, true);
    }
    await page.getByTestId('photo-line-count-1').fill('10');
    await page.getByTestId('photo-line-count-2').fill('4');
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `populated document overflow ${width}`).toBe(true);
      await expect(page.getByTestId('photo-line-total-1')).toContainText('50.00');
      await expect(page.getByTestId('photo-line-total-2')).toContainText('20.00');
      await expect(page.getByTestId('photo-total')).toContainText('70.00');
      assertRows(await measure(), width, false);
    }
  });

  test('refuses a non-image file without creating a cash out', async ({ page }) => {
    const { player } = await startTable(page, 'Photo unsupported');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-input-upload').evaluate(async element => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['not an image'], 'notes.txt', { type: 'text/plain' }));
      const input = element as HTMLInputElement;
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.getByRole('alert')).toContainText('not an image');
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    const state = await current(page);
    expect(state.entries).toEqual([]);
  });

  test('rejects a cleared or invalid denomination, keeps it invalid across modes and requires the completeness check', async ({ page }) => {
    const { player } = await startTable(page, 'Photo stale value');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('photo-line-1')).toBeVisible();
    await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('');
    await expect(page.getByTestId('photo-line-denomination-2')).toHaveValue('');
    await page.getByTestId('photo-line-count-1').fill('10');
    await page.getByTestId('photo-line-count-2').fill('4');
    await expect(page.getByTestId('photo-invalid-count')).toHaveText('Enter chip values for 2 stacks.');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    const redCount = Number(await page.getByTestId('photo-line-count-1').inputValue());
    const greenCount = Number(await page.getByTestId('photo-line-count-2').inputValue());
    const redCents = redCount * 1.25;
    const greenCents = greenCount * 5;

    await page.getByTestId('photo-line-denomination-1').fill('1.25');
    await expect(page.getByTestId('photo-line-total-1')).toHaveText(`$${redCents.toFixed(2)}`);
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await expect(page.getByTestId('photo-total')).toContainText(`$${(redCents + greenCents).toFixed(2)}`);

    await page.getByTestId('photo-line-denomination-1').fill('');
    await expect(page.getByTestId('photo-line-value-error-1')).toContainText('Enter the value of one chip');
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('—');
    await expect(page.getByTestId('photo-line-total-1')).toHaveAttribute('aria-label', 'Stack 1 total incomplete');
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (1 of 2 stacks)');
    await expect(page.getByTestId('photo-total')).toContainText(`$${greenCents.toFixed(2)}`);
    await expect(page.getByTestId('photo-invalid-count')).toHaveText('Enter a chip value for 1 stack.');
    await expect(page.getByTestId('photo-review')).toBeDisabled();

    await page.getByTestId('photo-line-denomination-1').fill('1.257');
    await expect(page.getByTestId('photo-line-value-error-1')).toContainText('no more than 2 decimal places');
    await expect(page.getByTestId('photo-total')).toContainText(`$${greenCents.toFixed(2)}`);
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-mode-color').click();
    await page.getByTestId('photo-mode-stack').click();
    await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('1.257');
    await expect(page.getByTestId('photo-line-value-error-1')).toContainText('no more than 2 decimal places');
    await expect(page.getByTestId('photo-total')).toContainText(`$${greenCents.toFixed(2)}`);
    await expect(page.getByTestId('photo-review')).toBeDisabled();

    await page.getByTestId('photo-line-denomination-1').fill('5');
    const completeCents = (redCount + greenCount) * 5;
    await expect(page.getByTestId('photo-total')).toContainText(`$${completeCents.toFixed(2)}`);
    await expect(page.getByTestId('photo-invalid-count')).toHaveCount(0);
    await expect(page.getByTestId('photo-unverified-count')).toHaveCount(0);
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.getByTestId('photo-total')).toContainText(`$${completeCents.toFixed(2)}`);
    await page.getByTestId('photo-back').click();
    await expect(page.getByTestId('photo-completeness')).toBeChecked();
    await expect(page.getByTestId('photo-review')).toBeEnabled();

    await attachStackPhoto(page);
    await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('');
    await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    expect((await current(page)).entries).toEqual([]);
  });

  test('adds stacks by hand after a photo with no detections', async ({ page }) => {
    const { player } = await startTable(page, 'Photo hand entry');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachEmptyPhoto(page);
    await expect(page.getByRole('alert')).toContainText(/could not read clear stacks/i);
    await expect(page.getByTestId('photo-add-by-hand')).toBeVisible();
    await expect(page.locator('.photo-preview')).toBeVisible();
    await page.getByTestId('photo-add-by-hand').click();
    await expect(page.getByTestId('photo-mode-stack')).toBeFocused();
    await expect(page.locator('.photo-frame')).toBeVisible();
    await expect(page.getByTestId('photo-line-1')).toContainText('Missed stack 1');
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('');
    await expect(page.getByTestId('photo-line-value-error-1')).toContainText('Enter the value of one chip');
    await page.getByTestId('photo-line-count-1').fill('2');
    await page.getByTestId('photo-line-1').getByRole('button', { name: '$5.00', exact: true }).click();
    await expect(page.getByTestId('photo-total')).toContainText('$10.00');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-completeness').check();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('2 × $5.00');
    await expect(page.getByTestId('photo-total')).toContainText('$10.00');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$10.00');
    const state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe('1000');
  });

  test('keeps retake camera, photo attachment and manual cash-out at the review decision point', async ({ page }) => {
    const { player } = await startTable(page, 'Photo decision paths');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('photo-add-missed')).toBeVisible();
    const camera = page.getByTestId('photo-input-camera');
    await expect(camera).toHaveAttribute('capture', 'environment');
    await expect(camera).toBeEnabled();
    await expect(page.getByTestId('photo-input-upload')).toBeEnabled();
    await expect(page.getByLabel('Retake photo of the chip stacks')).toHaveAttribute('data-testid', 'photo-input-camera');
    await expect(page.getByLabel('Choose another chip stack photo')).toHaveAttribute('data-testid', 'photo-input-upload');
    await expect(page.locator('.photo-actions label').first()).not.toHaveAttribute('aria-disabled', 'true');
    await expect(page.locator('.photo-actions label').nth(1)).not.toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByText('Retake photo', { exact: true })).toBeVisible();
    await expect(page.getByText('Choose another photo', { exact: true })).toBeVisible();
    await expect(page.getByText('Retake or choose another photo')).toHaveCount(0);
    for (const label of ['Retake photo', 'Choose another photo']) {
      const box = await page.locator('.photo-actions label').filter({ hasText: label }).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    const manual = await page.getByTestId('photo-manual-back').boundingBox();
    expect(manual!.height).toBeGreaterThanOrEqual(44);
    await verifyEveryStack(page);
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await attachStackPhoto(page, 'photo-input-camera');
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect(page.getByTestId('photo-confirm-step')).toHaveCount(0);
    await page.getByTestId('photo-manual-back').click();
    await expect(page.getByTestId('money-amount')).toBeVisible();
    expect((await current(page)).entries).toEqual([]);
  });

  test('moves the denomination radio selection with the keyboard and keeps a visible focus ring', async ({ page }) => {
    const { player } = await startTable(page, 'Photo mode keyboard');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    const stack = page.getByTestId('photo-mode-stack');
    const color = page.getByTestId('photo-mode-color');
    expect(await stack.getAttribute('aria-pressed')).toBeNull();
    expect(await color.getAttribute('aria-pressed')).toBeNull();
    await expect(stack).toHaveAttribute('aria-checked', 'true');
    await expect(stack).toHaveAttribute('tabindex', '0');
    await expect(color).toHaveAttribute('aria-checked', 'false');
    await expect(color).toHaveAttribute('tabindex', '-1');
    await stack.focus();
    await page.keyboard.press('ArrowRight');
    await expect(color).toBeFocused();
    await expect(color).toHaveAttribute('aria-checked', 'true');
    await expect(stack).toHaveAttribute('aria-checked', 'false');
    await expect(color).toHaveAttribute('tabindex', '0');
    const ring = await color.evaluate(element => {
      const style = getComputedStyle(element);
      return { width: parseFloat(style.outlineWidth), style: style.outlineStyle };
    });
    expect(ring.style).not.toBe('none');
    expect(ring.width).toBeGreaterThanOrEqual(2);
    await page.keyboard.press('ArrowLeft');
    await expect(stack).toBeFocused();
    await expect(stack).toHaveAttribute('aria-checked', 'true');
    await expect(color).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('End');
    await expect(color).toBeFocused();
    await expect(color).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Home');
    await expect(stack).toBeFocused();
    await expect(stack).toHaveAttribute('aria-checked', 'true');
  });

  test('keeps keyboard focus inside the sheet through phase changes and row removal', async ({ page }) => {
    const { player } = await startTable(page, 'Photo focus flow');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-denomination-1').focus();
    let reachedCount = false;
    for (let index = 0; index < 4 && !reachedCount; index++) {
      await page.keyboard.press('Tab');
      const active = await page.evaluate(() => ({
        target: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.getAttribute('aria-label') ?? '',
        inSheet: Boolean(document.activeElement?.closest('.sheet')),
      }));
      expect(active.inSheet, `tab stop ${index + 1}`).toBe(true);
      reachedCount = active.target === 'photo-line-count-1';
    }
    expect(reachedCount).toBe(true);
    await verifyEveryStack(page);
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    for (const [width, height] of [[320, 568], [568, 320]] as const) {
      await page.setViewportSize({ width, height });
      const before = await page.evaluate(() => window.scrollY);
      await page.getByTestId('photo-review').focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
      await expect(page.getByTestId('photo-back')).toBeFocused();
      expect(await page.evaluate(() => window.scrollY), `confirm scroll width=${width}`).toBe(before);
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.sheet')))).toBe(true);
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('photo-review')).toBeFocused();
      expect(await page.evaluate(() => window.scrollY), `review scroll width=${width}`).toBe(before);
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.sheet')))).toBe(true);
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId('photo-line-remove-2').click();
    await expect(page.locator('.chip-line')).toHaveCount(1);
    await expect(page.getByTestId('photo-line-count-1')).toBeFocused();
    await page.getByTestId('photo-line-denomination-1').fill('');
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (0 of 1 stack)');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await page.getByTestId('photo-line-remove-1').focus();
    const scrollBeforeRemoval = await page.evaluate(() => window.scrollY);
    await page.keyboard.press('Enter');
    await expect(page.locator('.chip-line')).toHaveCount(0);
    await expect(page.getByTestId('photo-add-missed')).toBeFocused();
    await expect(page.getByTestId('photo-total')).toContainText('No stacks');
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeRemoval);
  });

  test('labels a stack warning with the exact flag wording', async ({ page }) => {
    const { player } = await startTable(page, 'Photo flag wording');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachUncertainStackPhoto(page);
    const uncertain = page.locator('.line-reason').first();
    await expect(uncertain).toBeVisible();
    await expect(uncertain).toContainText(/(partly hidden|mixed colors|low contrast|tilted view|glare or reflection|uneven layer spacing|cut off by the frame|top-down view|touching another stack)/);
  });

  test('shows an overflow total and blocks review instead of clamping it', async ({ page }) => {
    const { player } = await startTable(page, 'Photo overflow total');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-count-1').fill('4');
    await page.getByTestId('photo-line-denomination-1').fill('92233720368547758.07');
    await expect(page.getByTestId('photo-total')).toContainText('Total too large');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await expect(page.getByTestId('photo-total')).not.toContainText('Confirmed total');
    await expect(page.getByTestId('photo-total-overflow')).toHaveText('The cash-out total is too large.');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
  });

  test('keeps the flagged stack and the whole completeness card readable above the overflow footer at 393x659', async ({ page }) => {
    const { player } = await startTable(page, 'Photo overflow legibility');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 393, height: 659 });
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    const suggestion = await suggestedCount(page, 1);
    expect(suggestion).toMatch(/^\d+$/);
    await typeInput(page.getByTestId('photo-line-count-1'), suggestion!);
    await expect(page.getByTestId('photo-line-verification-1')).toContainText(`Count entered: ${suggestion} chips (photo suggestion: ${suggestion})`);
    await typeInput(page.getByTestId('photo-line-denomination-1'), '92233720368547758');
    await expect(page.getByTestId('photo-line-denomination-1')).toBeFocused();
    await expect(page.getByTestId('photo-total-overflow')).toHaveText('The cash-out total is too large.');
    await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
    await expect(page.getByTestId('photo-line-2')).toContainText(/Cut off by the frame/i);
    await expect(page.getByTestId('photo-line-2')).not.toContainText(/suggestion/i);
    await expect(page.getByTestId('photo-completeness-help')).toContainText('Check the photo for hidden or missed stacks.');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect.poll(() => page.evaluate(() => document.querySelector('.sheet-backdrop')!.getBoundingClientRect().height)).toBe(659);
    await expect(page.locator('.photo-fields.photo-review')).toHaveAttribute('data-at-bottom', 'false');
    await thumbScrollToEnd(page, '.photo-fields.photo-review');
    await expect(page.getByTestId('photo-line-denomination-1')).toBeFocused();
    await expect(page.locator('.photo-fields.photo-review')).toHaveAttribute('data-at-bottom', 'true');
    await expect(page.locator('.photo-fields.photo-review')).toHaveAttribute('data-scrolled', 'true');
    const layout = await page.evaluate(() => {
      const fields = document.querySelector('.photo-fields.photo-review') as HTMLElement;
      const box = (element: Element) => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }; };
      const warning = [...document.querySelectorAll('[data-testid="photo-line-2"] *')].find(element => element.children.length === 0 && /Cut off by the frame/i.test(element.textContent ?? ''))!;
      const style = getComputedStyle(fields);
      return {
        fields: box(fields),
        atEnd: fields.scrollTop + fields.clientHeight >= fields.scrollHeight - 2,
        footer: box(document.querySelector('.photo-actions-footer')!),
        banner: box(document.querySelector('[data-testid="photo-total-overflow"]')!),
        card: box(document.querySelector('.photo-completeness')!),
        help: box(document.querySelector('[data-testid="photo-completeness-help"]')!),
        warning: box(warning),
        mask: style.getPropertyValue('mask-image') || style.getPropertyValue('-webkit-mask-image'),
      };
    });
    expect(layout.atEnd).toBe(true);
    expect(layout.mask).not.toMatch(/transparent\)?\s*$|rgba\(0, 0, 0, 0\)\)?\s*$/);
    expect(layout.banner.top).toBeGreaterThanOrEqual(layout.footer.top - 1);
    for (const [name, rect] of [['card', layout.card], ['help', layout.help], ['warning', layout.warning]] as const) {
      expect(rect.bottom, `${name} above footer`).toBeLessThanOrEqual(layout.footer.top);
      expect(rect.bottom, `${name} inside scroll bottom`).toBeLessThanOrEqual(layout.fields.bottom);
      expect(rect.top, `${name} below top fade`).toBeGreaterThanOrEqual(layout.fields.top + 22);
      expect(rect.left, `${name} left`).toBeGreaterThanOrEqual(layout.fields.left);
      expect(rect.right, `${name} right`).toBeLessThanOrEqual(layout.fields.right);
    }
    for (const [width, height] of [[393, 659], [375, 667], [320, 568], [1440, 900]] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.evaluate(() => document.querySelector('.sheet-backdrop')!.getBoundingClientRect().height)).toBe(height);
      await page.evaluate(() => { (document.querySelector('.photo-fields.photo-review') as HTMLElement).scrollTop = 0; });
      await expect(page.locator('.photo-fields.photo-review')).not.toHaveAttribute('data-scrolled', 'true');
      const opening = await page.evaluate(() => {
        const fields = (document.querySelector('.photo-fields.photo-review') as HTMLElement).getBoundingClientRect();
        const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
        const limit = Math.min(fields.bottom, footer.top) + 1;
        const fits = (selector: string) => { const rect = document.querySelector(selector)!.getBoundingClientRect(); return rect.height > 0 && rect.top >= fields.top - 1 && rect.bottom <= limit; };
        return { stage: fits('.photo-stage'), rail: fits('.stack-tag-rail, .photo-stage-figure'), jump: fits('[data-testid="stack-badge-1"]'), row: fits('[data-testid="photo-line-denomination-1"]') && fits('[data-testid="photo-line-1"] .count-stepper') };
      });
      expect(opening, `opening view ${width}x${height}`).toEqual({ stage: true, rail: true, jump: true, row: true });
    }
  });

  test('keeps the desktop column header crisp above the scrolling stack rows at 1440x900', async ({ page }) => {
    test.skip(Boolean(test.info().project.use.isMobile), 'desktop layout only');
    const { player } = await startTable(page, 'Photo desktop header');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    const lines = page.locator('.photo-review-lines');
    const headerState = () => page.evaluate(() => {
      const scroller = document.querySelector('.photo-review-lines') as HTMLElement;
      const head = scroller.querySelector('.chip-lines-head') as HTMLElement;
      const media = document.querySelector('.photo-review-media') as HTMLElement;
      const pane = scroller.getBoundingClientRect();
      const masked = (element: Element) => {
        const style = getComputedStyle(element);
        const mask = style.getPropertyValue('mask-image') || style.getPropertyValue('-webkit-mask-image') || 'none';
        if (mask === 'none') return false;
        const first = mask.replace(/^linear-gradient\((to bottom|180deg),\s*/, 'linear-gradient(').match(/^linear-gradient\((rgba?\([^)]*\)|transparent|#000|black)/)?.[1] ?? '';
        return !/^(rgb\(0, 0, 0\)|rgba\(0, 0, 0, 1\)|#000|black)$/.test(first);
      };
      const opacity = (element: Element | null) => { let value = 1; for (let node = element; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity); return value; };
      const labels = [...head.children].map(label => {
        const rect = label.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return { text: label.textContent, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, height: rect.height, hit: Boolean(hit && label.contains(hit)), opacity: opacity(label) };
      });
      const mediaRect = media.getBoundingClientRect();
      const stage = media.querySelector('.photo-frame')!.getBoundingClientRect();
      const stageHit = document.elementFromPoint(stage.left + stage.width / 2, stage.top + stage.height / 2);
      return {
        scrollTop: scroller.scrollTop,
        pane: { top: pane.top, bottom: pane.bottom, left: pane.left, right: pane.right },
        labels,
        scrollerMasksHead: masked(scroller),
        mediaMask: getComputedStyle(media).getPropertyValue('mask-image') || getComputedStyle(media).getPropertyValue('-webkit-mask-image') || 'none',
        mediaOpacity: opacity(media),
        mediaRight: mediaRect.right,
        stageUnobstructed: Boolean(stageHit && media.contains(stageHit)),
      };
    });
    const expectCrisp = async (label: string) => {
      const state = await headerState();
      expect(state.labels.map(item => item.text), label).toEqual(['Denomination', 'Count', 'Subtotal']);
      for (const item of state.labels) {
        expect(item.height, `${label} ${item.text} height`).toBeGreaterThan(0);
        expect(item.top, `${label} ${item.text} top`).toBeGreaterThanOrEqual(state.pane.top - 0.5);
        expect(item.bottom, `${label} ${item.text} bottom`).toBeLessThanOrEqual(state.pane.bottom + 0.5);
        expect(item.left, `${label} ${item.text} left`).toBeGreaterThanOrEqual(state.pane.left - 0.5);
        expect(item.right, `${label} ${item.text} right`).toBeLessThanOrEqual(state.pane.right + 0.5);
        expect(item.hit, `${label} ${item.text} unobstructed`).toBe(true);
        expect(item.opacity, `${label} ${item.text} opacity`).toBe(1);
      }
      expect(state.scrollerMasksHead, `${label} header outside the top fade`).toBe(false);
      expect(state.mediaMask, `${label} media mask`).toBe('none');
      expect(state.mediaOpacity, `${label} media opacity`).toBe(1);
      expect(state.mediaRight, `${label} media beside pane`).toBeLessThanOrEqual(state.pane.left + 0.5);
      expect(state.stageUnobstructed, `${label} photo unobstructed`).toBe(true);
      return state;
    };
    await typeInput(page.getByTestId('photo-line-denomination-1'), '5');
    await expect(lines).toHaveJSProperty('scrollTop', 0);
    await expectCrisp('editing at top');
    const suggestion = await suggestedCount(page, 1);
    await typeInput(page.getByTestId('photo-line-count-1'), suggestion ?? '10');
    await typeInput(page.getByTestId('photo-line-denomination-1'), '92233720368547758');
    await expect(page.getByTestId('photo-total-overflow')).toHaveText('The cash-out total is too large.');
    await page.getByTestId('photo-add-missed').click();
    await expect.poll(() => lines.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(18);
    await lines.evaluate(element => { element.scrollTop = 20; });
    await expect(lines).toHaveAttribute('data-scrolled', 'true');
    const overflow = await expectCrisp('overflow offset');
    expect(overflow.scrollTop).toBeGreaterThanOrEqual(18);
    for (let added = 0; added < 2; added++) await page.getByTestId('photo-add-missed').click();
    await expect(page.locator('.photo-review-lines .chip-line')).toHaveCount(5);
    for (const offset of [120, 100000]) {
      await lines.evaluate((element, top) => { element.scrollTop = top; }, offset);
      await expect(lines).toHaveAttribute('data-scrolled', 'true');
      const deep = await expectCrisp(`scrolled to ${offset}`);
      expect(deep.scrollTop).toBeGreaterThan(60);
    }
    await page.getByTestId('photo-line-denomination-3').focus();
    await expect.poll(async () => {
      const [field, head] = await Promise.all([page.getByTestId('photo-line-denomination-3').boundingBox(), page.locator('.photo-review-lines > .chip-lines-head').boundingBox()]);
      return field!.y >= head!.y + head!.height;
    }).toBe(true);
    await expectCrisp('focused row below header');
  });

  test('prevents a duplicate cash-out when another tab edits the same photo draft', async ({ page }) => {
    const { player } = await startTable(page, 'Photo cross tab');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    const second = await page.context().newPage();
    await second.goto('/');
    await workspaceReady(second);
    await openMoney(second, player.id, 'Cash out');
    await second.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(second);
    await verifyEveryStack(second);
    const counts = await Promise.all([1, 2].map(index => second.getByTestId(`photo-line-count-${index}`).inputValue()));
    const total = counts.reduce((sum, value) => sum + Number(value) * 5, 0);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm')).toBeVisible();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    if (!(await second.getByTestId('photo-confirm').count()) && !(await second.getByTestId('photo-draft-conflict').count()) && await second.getByTestId('photo-review').isEnabled()) await second.getByTestId('photo-review').click({ force: true });
    if (await second.getByTestId('photo-confirm').count() && !(await second.getByTestId('photo-draft-conflict').count()) && await second.getByTestId('photo-confirm').isEnabled()) await second.getByTestId('photo-confirm').click({ force: true });
    await expect(second.getByTestId('photo-draft-conflict')).toBeVisible();
    await expect(second.getByTestId('photo-draft-conflict')).toBeInViewport();
    expect(await second.getByTestId('photo-draft-conflict').evaluate(element => Boolean(element.closest('footer')))).toBe(true);
    await expect(second.getByRole('button', { name: 'Continue with this draft' })).toBeInViewport();
    await expect(second.getByRole('dialog').locator('.error')).toHaveCount(0);
    await expect(second.getByRole('dialog').getByText(/edited in another tab/)).toHaveCount(0);
    if (await second.getByTestId('photo-review').count()) {
      await expect(second.getByTestId('photo-total')).not.toContainText('Unconfirmed total');
      await expect(second.getByTestId('photo-total')).toContainText('Cash-out total');
      await expect(second.getByTestId('photo-review')).toBeDisabled();
    } else {
      await expect(second.getByTestId('photo-confirm')).toBeDisabled();
    }
    await expect(second.getByRole('dialog')).toHaveCount(1);
    const cashOuts = (await current(page)).entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe(String(total * 100));
    await second.close();
  });

  test('blocks a second tab that opened before the first payout was recorded', async ({ page }) => {
    const { player } = await startTable(page, 'Photo stale tab');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    const second = await page.context().newPage();
    await second.goto('/');
    await workspaceReady(second);
    await openMoney(second, player.id, 'Cash out');
    await second.getByTestId('photo-cashout-open').click();
    await expect(second.getByTestId('photo-input-camera')).toBeVisible();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-count-1').fill('7');
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-line-count-2').fill('4');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await page.getByTestId('photo-completeness').check();
    const counts = ['7', await page.getByTestId('photo-line-count-2').inputValue()];
    const total = counts.reduce((sum, value) => sum + Number(value) * 5, 0);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm')).toBeVisible();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await attachStackPhoto(second);
    await second.getByTestId('photo-line-count-1').fill('9');
    await second.getByTestId('photo-line-denomination-1').fill('5');
    await second.getByTestId('photo-line-count-2').fill('4');
    await second.getByTestId('photo-line-denomination-2').fill('5');
    await second.getByTestId('photo-completeness').check();
    await expect(second.getByTestId('photo-draft-conflict')).toBeVisible();
    await expect(second.getByTestId('photo-draft-conflict')).toBeInViewport();
    expect(await second.getByTestId('photo-draft-conflict').evaluate(element => Boolean(element.closest('footer')))).toBe(true);
    await expect(second.getByRole('button', { name: 'Continue with this draft' })).toBeInViewport();
    await expect(second.getByTestId('photo-review')).toBeDisabled();
    await second.getByRole('button', { name: 'Continue with this draft' }).click();
    await expect(second.getByTestId('photo-draft-conflict')).toHaveCount(0);
    await expect(second.getByTestId('photo-review')).toBeEnabled();
    await second.getByTestId('photo-review').click();
    await expect(second.getByTestId('photo-confirm')).toBeVisible();
    await expect(second.getByTestId('photo-confirm')).toBeEnabled();
    await second.getByTestId('photo-back').click();
    await expect(second.locator('.photo-stage')).toBeVisible();
    await expect(second.getByTestId('photo-line-count-1')).toHaveValue('9');
    const cashOuts = (await current(page)).entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe(String(total * 100));
    await second.close();
  });

  test('keeps the photo visible and focuses the first badge when review opens', async ({ page }) => {
    const { player } = await startTable(page, 'Photo review focus');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-1')).toBeFocused();
    for (const [width, height] of [[320, 568], [393, 852]] as const) {
      await page.setViewportSize({ width, height });
      const view = await page.evaluate(() => {
        const fields = document.querySelector('.photo-fields') as HTMLElement;
        const stage = document.querySelector('.photo-stage') as HTMLElement;
        const hint = document.querySelector('.photo-badge-hint') as HTMLElement;
        const bounds = fields.getBoundingClientRect();
        const stageBounds = stage.getBoundingClientRect();
        const hintBounds = hint.getBoundingClientRect();
        return { scrollTop: fields.scrollTop, stageTop: stageBounds.top - bounds.top, stageBottom: stageBounds.bottom - bounds.top, hintBottom: hintBounds.bottom - bounds.top, height: bounds.height };
      });
      expect(view.scrollTop, `scrollTop ${width}`).toBe(0);
      expect(view.stageTop, `stage top ${width}`).toBeGreaterThanOrEqual(-1);
      expect(view.stageBottom, `stage bottom ${width}`).toBeLessThanOrEqual(view.height + 1);
      expect(view.hintBottom, `hint bottom ${width}`).toBeLessThanOrEqual(view.height + 1);
      const hit = await page.getByTestId('stack-badge-1').evaluate(element => {
        const rect = element.getBoundingClientRect();
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === element;
      });
      expect(hit, `badge hit ${width}`).toBe(true);
    }
    await page.getByTestId('stack-badge-1').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('photo-line-count-1')).toBeFocused();
    for (let index = 0; index < 3; index++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.sheet')))).toBe(true);
    }
  });

  test('keeps the paid-to-player choice visible above the pinned confirm footer', async ({ page }) => {
    const { player } = await startTable(page, 'Photo confirm payment');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm')).toBeVisible();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('Paid to player');
    await expect(page.locator('.payment-choice').getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'true');
    for (const [width, height] of [[320, 568], [393, 659], [667, 375], [568, 320], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.evaluate(() => document.querySelector('.sheet-backdrop')!.getBoundingClientRect().height)).toBe(height);
      await page.evaluate(() => { (document.querySelector('.photo-confirm') as HTMLElement).scrollTop = 0; });
      const layout = await page.evaluate(() => ({
        footerTop: document.querySelector('.photo-confirm-actions')!.getBoundingClientRect().top,
        paymentBottom: document.querySelector('.payment-choice')!.getBoundingClientRect().bottom,
        scrollTop: (document.querySelector('.photo-confirm') as HTMLElement).scrollTop,
      }));
      expect(layout.scrollTop, `confirm scrollTop ${width}x${height}`).toBe(0);
      expect(layout.paymentBottom, `payment bottom ${width}x${height}`).toBeLessThanOrEqual(layout.footerTop + 1);
      for (const name of ['Unpaid', 'Cash', 'Venmo', 'Zelle']) {
        const button = page.locator('.payment-choice').getByRole('button', { name, exact: true });
        await expect(button, `${name} ${width}x${height}`).toBeVisible();
        await button.click({ trial: true, timeout: 5000 });
      }
    }
  });

  test('places count errors under the stepper, marks out-of-range totals and keeps canonical sizing', async ({ page }) => {
    const { player } = await startTable(page, 'Photo row error layout');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-count-2').fill('4');
    await page.getByTestId('photo-line-count-1').fill('1.5');
    await expect(page.getByTestId('photo-line-count-1')).toHaveAttribute('aria-describedby', 'photo-line-count-error-1');
    const gap = await page.evaluate(() => {
      const stepper = document.querySelector('.count-stepper')!.getBoundingClientRect();
      const error = document.querySelector('[data-testid="photo-line-count-error-1"]')!.getBoundingClientRect();
      return error.top - stepper.bottom;
    });
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(12);
    const countError = await page.getByTestId('photo-line-count-error-1').textContent();
    await expect(page.getByTestId('photo-count-error')).toHaveText(`Stack 1: ${countError}`);
    for (const [width, height] of [[393, 852], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      const alignment = await page.locator('.chip-line').first().evaluate(element => {
        const stepper = element.querySelector('.count-stepper')!.getBoundingClientRect();
        const each = document.querySelector('.chip-lines-head-value')!.getBoundingClientRect();
        const denomination = element.querySelector('.denomination-field input')!.getBoundingClientRect();
        const total = element.querySelector('.line-total')!.getBoundingClientRect();
        return { stepperWidth: stepper.width, stepperTop: stepper.top, eachTop: each.top, eachWidth: each.width, denominationTop: denomination.top, totalTop: total.top };
      });
      expect(alignment.stepperWidth, `stepper width ${width}`).toBeLessThanOrEqual(156);
      expect(Math.abs(alignment.stepperTop - alignment.denominationTop), `stepper alignment ${width}`).toBeLessThanOrEqual(1.5);
      expect(Math.abs(alignment.totalTop - alignment.denominationTop), `total alignment ${width}`).toBeLessThanOrEqual(1.5);
      expect(alignment.eachWidth, `each width ${width}`).toBeGreaterThan(20);
    }
    const sizes = await page.evaluate(() => ({
      like: getComputedStyle(document.querySelector('.photo-actions .button-like')!).fontSize,
      wide: getComputedStyle(document.querySelector('[data-testid="photo-add-missed"]')!).fontSize,
    }));
    expect(sizes.like).toBe(sizes.wide);
    await page.getByTestId('photo-line-count-1').fill('4');
    await page.getByTestId('photo-line-denomination-1').fill('92233720368547758.07');
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('Too large');
    await expect(page.getByTestId('photo-line-total-1')).toHaveAttribute('aria-label', 'Stack 1 total too large');
    const totalLine = await page.getByTestId('photo-line-total-1').evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return { rects: range.getClientRects().length, whiteSpace: getComputedStyle(element).whiteSpace };
    });
    expect(totalLine.rects).toBe(1);
    expect(totalLine.whiteSpace).toBe('nowrap');
    await expect(page.getByTestId('photo-total')).toContainText('Total too large');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-line-count-2').fill('4');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await page.getByTestId('photo-review').click();
    const noteSizes = await page.evaluate(() => ({
      note: document.querySelector('[data-testid="photo-note"]')!.getBoundingClientRect().height,
      time: document.querySelector('[data-testid="photo-time"]')!.getBoundingClientRect().height,
    }));
    expect(noteSizes.note).toBeGreaterThanOrEqual(48);
    expect(noteSizes.time).toBeGreaterThanOrEqual(48);
  });

  test('keeps the first stack header and controls reachable on narrow phones', async ({ page }) => {
    const { player } = await startTable(page, 'Photo first stack reach');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    for (const [width, height] of [[375, 812], [393, 852]] as const) {
      await page.setViewportSize({ width, height });
      await attachStackPhoto(page);
      await page.waitForTimeout(150);
      await page.evaluate(() => { document.querySelector('.chip-line')!.scrollIntoView({ block: 'center' }); });
      const layout = await page.evaluate(() => {
        const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
        const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
        const first = document.querySelector('.chip-line')!.getBoundingClientRect();
        const count = document.querySelector('[data-testid="photo-line-count-1"]')!.getBoundingClientRect();
        const head = document.querySelector('.chip-line-main')!.getBoundingClientRect();
        return { fieldsTop: fields.top, footerTop: footer.top, firstTop: first.top, countBottom: count.bottom, headTop: head.top, headBottom: head.bottom };
      });
      expect(layout.firstTop, `first stack top width=${width}`).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
      expect(layout.headTop, `first stack header top width=${width}`).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
      expect(layout.headBottom, `first stack header bottom width=${width}`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      expect(layout.countBottom, `first stack count width=${width}`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      await expect(page.getByTestId('photo-line-count-1')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `document width=${width}`).toBe(true);
      await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
      await openMoney(page, player.id, 'Cash out');
      await page.getByTestId('photo-cashout-open').click();
    }
  });

  test('rejects malformed chip counts, resets completeness when rows change, and saves the exact corrected total', async ({ page }) => {
    const { player } = await startTable(page, 'Photo count validation');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-remove-2').click();
    await expect(page.locator('.chip-line')).toHaveCount(1);
    await page.getByTestId('photo-line-denomination-1').fill('1.25');
    await expect(page.getByTestId('photo-line-count-1')).toHaveAttribute('aria-invalid', 'true');

    for (const value of ['1.5', '-5', '1e2', '', '0', '1000']) {
      await page.getByTestId('photo-line-count-1').fill(value);
      await expect(page.getByTestId('photo-line-count-1')).toHaveValue(value);
      await expect(page.getByTestId('photo-line-count-1')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByTestId('photo-line-count-error-1')).toBeVisible();
      await expect(page.getByTestId('photo-line-total-1')).toHaveText('—');
      await expect(page.getByTestId('photo-line-total-1')).toHaveAttribute('aria-label', 'Stack 1 total incomplete');
      await expect(page.getByTestId('photo-total')).toContainText('Subtotal (0 of 1 stack)');
      await expect(page.getByTestId('photo-total')).toContainText('—');
      await expect(page.getByTestId('photo-total')).not.toContainText('$0.00');
      await expect(page.getByTestId('photo-count-error')).toBeVisible();
      const countError = await page.getByTestId('photo-line-count-error-1').textContent();
      await expect(page.getByTestId('photo-count-error')).toHaveText(`Stack 1: ${countError}`);
      await expect(page.getByTestId('photo-review')).toBeDisabled();
    }

    await page.getByTestId('photo-line-count-1').fill('7');
    await expect(page.getByTestId('photo-line-count-1')).toHaveAttribute('aria-invalid', 'false');
    await expect(page.getByTestId('photo-line-count-error-1')).toHaveCount(0);
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('$8.75');
    await expect(page.getByTestId('photo-total')).toContainText('$8.75');
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeEnabled();

    await page.getByTestId('photo-add-missed').click();
    await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-line-remove-2').click();
    await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeEnabled();

    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('7 × $1.25');
    await expect(page.getByTestId('photo-total')).toContainText('$8.75');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$8.75');
    const cashOuts = (await current(page)).entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe('875');
  });

  test('labels a partial subtotal, hides incomplete row totals and previews the exact confirmed payout', async ({ page }) => {
    const { player } = await startTable(page, 'Photo partial total');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-add-missed').click();
    await expect(page.locator('.chip-line')).toHaveCount(3);
    for (const index of [1, 2, 3]) {
      await page.getByTestId(`photo-line-count-${index}`).fill('6');
      await expect(page.getByTestId(`photo-line-count-${index}`)).toHaveValue('6');
    }
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('—');
    await expect(page.getByTestId('photo-line-total-1')).toHaveAttribute('aria-label', 'Stack 1 total incomplete');
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (0 of 3 stacks)');
    await expect(page.getByTestId('photo-total')).not.toContainText('$0.00');
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (2 of 3 stacks)');
    await expect(page.getByTestId('photo-total')).toContainText('$60.00');
    await expect(page.getByTestId('photo-total')).not.toContainText('Photo estimate');
    await expect(page.getByTestId('photo-line-total-3')).toHaveText('—');
    await expect(page.getByTestId('photo-line-total-3')).toHaveAttribute('aria-label', 'Missed stack 1 total incomplete');
    await expect(page.getByTestId('photo-line-verification-3')).toContainText('Added by hand');
    await expect(page.getByTestId('photo-invalid-count')).toHaveText('Enter a chip value for 1 stack.');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-line-denomination-3').fill('5');
    await expect(page.getByTestId('photo-total')).toContainText('Unconfirmed total');
    await expect(page.getByTestId('photo-total')).toContainText('$90.00');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-total')).toContainText('Confirmed total');
    await expect(page.getByTestId('photo-total')).toContainText('$90.00');
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('6 × $5.00');
    await expect(page.getByTestId('photo-total')).toContainText('$90.00');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$90.00');
    const cashOuts = (await current(page)).entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.amount_minor).toBe('9000');
  });

  test('announces current badge provenance in the overlay and compact jump bar', async ({ page }) => {
    const { player } = await startTable(page, 'Photo badge provenance');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 320, height: 250 });
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('.stack-jump-bar')).toBeVisible();
    const badge = (index: number) => page.locator('.stack-jump-bar').getByTestId(`stack-badge-${index}`);
    await expect(badge(1)).toHaveAttribute('aria-label', /^Jump to Stack 1, [a-z ]+, photo suggestion \d+ chips, enter the chip count(, needs review)?$/);
    await expect(badge(2)).toHaveAttribute('aria-label', /^Jump to Stack 2, [a-z ]+, photo suggestion \d+ chips, enter the chip count(, needs review)?$/);
    await page.getByTestId('photo-line-count-2').fill('4');
    await expect(badge(2)).toHaveAttribute('aria-label', /^Jump to Stack 2, [a-z ]+, entered 4 chips \(photo suggestion \d+\)(, needs review)?$/);
    await page.getByTestId('photo-line-count-1').fill('6');
    await expect(badge(1)).toHaveAttribute('aria-label', /^Jump to Stack 1, [a-z ]+, edited to 6 chips \(photo suggestion \d+\)(, needs review)?$/);
    await page.getByTestId('photo-line-count-1').fill('0');
    await expect(badge(1)).toHaveAttribute('aria-label', /^Jump to Stack 1, [a-z ]+, count needs fix \(photo suggestion \d+ chips\)(, needs review)?$/);
    await page.getByTestId('photo-line-remove-2').click();
    await expect(badge(2)).toHaveAttribute('aria-label', /^Stack 2, [a-z ]+, photo suggestion \d+ chips(, needs review)?, removed from this cash-out$/);
    await expect(badge(2)).toHaveAttribute('aria-disabled', 'true');
    await expect(badge(2)).toHaveAttribute('tabindex', '-1');
    await page.setViewportSize({ width: 393, height: 852 });
    await page.waitForTimeout(150);
    await expect(page.locator('.photo-stage .stack-badge')).toHaveCount(0);
    await expect(badge(1)).toHaveAttribute('aria-label', /^Jump to Stack 1, [a-z ]+, count needs fix \(photo suggestion \d+ chips\)(, needs review)?$/);
    await expect(badge(2)).toHaveAttribute('aria-label', /^Stack 2, [a-z ]+, photo suggestion \d+ chips(, needs review)?, removed from this cash-out$/);
    await expect(badge(2)).toHaveAttribute('aria-disabled', 'true');
  });

  test('keeps badges, controls and contrast usable at narrow widths and in dark mode', async ({ page }) => {
    const { player } = await startTable(page, 'Photo responsive');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    for (const width of [320, 374, 393]) {
      await page.setViewportSize({ width, height: 760 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `width=${width}`).toBe(true);
      const badge = await page.getByTestId('stack-badge-1').boundingBox();
      expect(badge!.width, `badge width=${width}`).toBeGreaterThanOrEqual(44);
      expect(badge!.height, `badge height=${width}`).toBeGreaterThanOrEqual(44);
      const chip = await page.getByTestId('photo-line-1').locator('.quick-amounts button').first().boundingBox();
      expect(chip!.height, `quick chip height=${width}`).toBeGreaterThanOrEqual(44);
      const denomination = await page.getByTestId('photo-line-denomination-1').boundingBox();
      expect(denomination!.height, `denomination height=${width}`).toBeGreaterThanOrEqual(44);
      const count = await page.getByTestId('photo-line-count-1').boundingBox();
      expect(Math.min(count!.width, count!.height), `count input width=${width}`).toBeGreaterThanOrEqual(44);
      for (const name of [/^Remove one chip/, /^Add one chip/]) {
        const step = await page.getByTestId('photo-line-1').getByRole('button', { name }).boundingBox();
        expect(Math.min(step!.width, step!.height), `stepper width=${width}`).toBeGreaterThanOrEqual(44);
      }
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    const contrast = await page.getByTestId('stack-badge-1').evaluate(element => {
      const parse = (value: string) => (value.match(/\d+/g) ?? []).slice(0, 3).map(Number);
      const luminance = (value: string) => {
        const [r = 0, g = 0, b = 0] = parse(value).map(channel => {
          const unit = channel / 255;
          return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const style = getComputedStyle(element);
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  });
  test('wraps the review blocker at narrow widths and names value versus count confirmation', async ({ page }) => {
    const { player } = await startTable(page, 'Photo blocker copy');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-count-1').fill('10');
    await page.getByTestId('photo-line-count-2').fill('4');
    await expect(page.getByTestId('photo-invalid-count')).toHaveText('Enter chip values for 2 stacks.');
    await page.getByTestId('photo-line-denomination-1').fill('1.25');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await expect(page.getByTestId('photo-unverified-count')).toHaveCount(0);
    await expect(page.getByTestId('photo-completeness-hint')).toHaveText('Check “Every stack is accounted for”.');
    await page.getByTestId('photo-line-count-1').fill('1.5');
    await expect(page.getByTestId('photo-count-error')).toHaveText('Stack 1: Enter a whole number of chips from 1 to 999.');
    for (const width of [320, 393]) {
      await page.setViewportSize({ width, height: 568 });
      const fits = await page.getByTestId('photo-count-error').evaluate(element => element.scrollWidth <= element.clientWidth);
      expect(fits, `blocker width=${width}`).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `document width=${width}`).toBe(true);
    }
    await page.getByTestId('photo-line-count-1').fill('7');
    await expect(page.getByTestId('photo-unverified-count')).toHaveCount(0);
    await expect(page.getByTestId('photo-completeness-hint')).toBeVisible();
    for (const width of [320, 393]) {
      await page.setViewportSize({ width, height: 568 });
      const fits = await page.getByTestId('photo-completeness-hint').evaluate(element => element.scrollWidth <= element.clientWidth);
      expect(fits, `completeness blocker width=${width}`).toBe(true);
    }
  });

  test('keeps interactive stack buttons outside the photo and explains the markers', async ({ page }) => {
    const { player } = await startTable(page, 'Photo badge layout');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByText('Tags match the outlines. Tap a number to open its row.')).toBeVisible();
    await expect(page.locator('.stack-jump-label')).toHaveText('Jump to stack');
    await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-label', /^Jump to Stack 1/);
    await expect(page.locator('[data-testid^="stack-tag-"]')).toHaveCount(2);
    await expect(page.locator('.photo-stage .stack-tag')).toHaveCount(0);
    await expect(page.locator('.photo-stage .stack-box')).toHaveCount(2);
    for (const [width, height] of [[320, 568], [393, 852], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      await expect(page.locator('.photo-stage .stack-badge'), `stage badges width=${width}`).toHaveCount(0);
      await expect(page.locator('.photo-stage .stack-tag'), `stage tags width=${width}`).toHaveCount(0);
      await expect(page.locator('.stack-jump-bar'), `jump bar width=${width}`).toBeVisible();
      const layout = await page.evaluate(() => {
        const stage = document.querySelector('.photo-stage')!.getBoundingClientRect();
        const jump = document.querySelector('.stack-jump-bar')!;
        const jumpBounds = jump.getBoundingClientRect();
        const buttons = [...document.querySelectorAll('.stack-jump-bar .stack-badge')].map(element => element.getBoundingClientRect());
        return { count: buttons.length, outside: jumpBounds.top >= stage.bottom - 0.5 || jumpBounds.bottom <= stage.top + 0.5, sizes: buttons.map(button => [button.width, button.height]) };
      });
      expect(layout.count, `jump count width=${width}`).toBe(2);
      expect(layout.outside, `jump outside width=${width}`).toBe(true);
      for (const [badgeWidth = 0, badgeHeight = 0] of layout.sizes) expect(Math.min(badgeWidth, badgeHeight), `badge size width=${width}`).toBeGreaterThanOrEqual(44);
    }
    await page.getByTestId('stack-badge-2').click();
    await expect(page.getByTestId('photo-line-count-2')).toBeFocused();
  });

  test('inspects the photo full size with toggleable markers and returns focus on Escape or Close', async ({ page }) => {
    const { player } = await startTable(page, 'Photo inspect');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.getByTestId('stack-badge-1')).toBeVisible();
    const trigger = page.getByTestId('photo-inspect-open');
    for (const [width, height] of [[320, 568], [393, 852], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      const geometry = await page.evaluate(() => {
        const stage = document.querySelector('.photo-stage')!.getBoundingClientRect();
        const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
        const stacks = [...document.querySelectorAll('.stack-boxes rect')].map(element => element.getBoundingClientRect());
        const badges = [...document.querySelectorAll('.photo-stage .stack-badge')].map(element => element.getBoundingClientRect());
        let covered = 0;
        for (const badge of badges) for (const box of stacks) {
          const x = Math.min(badge.right, box.right) - Math.max(badge.left, box.left);
          const y = Math.min(badge.bottom, box.bottom) - Math.max(badge.top, box.top);
          if (x > 0.5 && y > 0.5) covered += x * y;
        }
        return { stageWidth: stage.width, fieldsWidth: fields.width, covered };
      });
      expect(geometry.covered, `badges over chips width=${width}`).toBe(0);
      if (width < 700) expect(geometry.stageWidth, `stage width=${width}`).toBeGreaterThan(geometry.fieldsWidth * (width <= 360 ? 0.5 : 0.7));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `document width=${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 393, height: 852 });
    await trigger.click();
    const viewer = page.getByRole('dialog', { name: 'Inspect photo' });
    await expect(viewer).toBeVisible();
    await expect(page.getByTestId('photo-inspect-close')).toBeFocused();
    const markers = page.getByTestId('photo-inspect-markers');
    await expect(markers).toHaveText('Hide markers');
    await expect(viewer.locator('.photo-inspect-tag')).toHaveCount(2);
    await markers.click();
    await expect(markers).toHaveText('Show markers');
    await expect(markers).toHaveAttribute('aria-pressed', 'false');
    await expect(viewer.locator('.photo-inspect-tag')).toHaveCount(0);
    await expect(viewer.locator('.stack-box')).toHaveCount(0);
    await page.getByTestId('photo-inspect-zoom').click();
    const zoomed = await viewer.locator('.photo-inspect-scroll').evaluate(element => element.scrollWidth > element.clientWidth);
    expect(zoomed).toBe(true);
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.photo-inspect')))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(page.getByTestId('photo-inspect-markers')).toHaveText('Hide markers');
    await page.getByTestId('photo-inspect-close').click();
    await expect(page.getByTestId('photo-inspect')).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page.getByTestId('photo-line-1')).toBeVisible();
    expect((await current(page)).entries).toEqual([]);
  });

  test('keeps the whole photo and both controls visible at 568x320', async ({ page }) => {
    const { player } = await startTable(page, 'Photo short landscape');
    await openMoney(page, player.id, 'Cash out');
    await page.setViewportSize({ width: 568, height: 320 });
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.evaluate(() => { const fields = document.querySelector('.photo-fields') as HTMLElement | null; if (fields) fields.scrollTop = 0; });
    await page.waitForTimeout(150);
    const layout = await page.evaluate(() => {
      const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
      const stage = document.querySelector('.photo-stage')!.getBoundingClientRect();
      const frame = document.querySelector('.photo-stage .photo-frame')!.getBoundingClientRect();
      const inspect = document.querySelector('[data-testid="photo-inspect-open"]')!.getBoundingClientRect();
      const jump = document.querySelector('.stack-jump-bar')!.getBoundingClientRect();
      const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
      return { fieldsTop: fields.top, fieldsBottom: fields.bottom, stage, frame, inspectBottom: inspect.bottom, jumpBottom: jump.bottom, footerTop: footer.top, height: window.innerHeight };
    });
    expect(layout.stage.top).toBeGreaterThanOrEqual(layout.fieldsTop - 1);
    expect(layout.stage.bottom).toBeLessThanOrEqual(layout.fieldsBottom + 1);
    expect(layout.frame.top).toBeGreaterThanOrEqual(layout.fieldsTop - 1);
    expect(layout.frame.bottom).toBeLessThanOrEqual(layout.fieldsBottom + 1);
    expect(layout.stage.bottom).toBeLessThanOrEqual(layout.height);
    await expect(page.getByTestId('photo-inspect-open')).toBeInViewport();
    await expect(page.locator('.stack-jump-bar')).toBeInViewport();
    expect(layout.inspectBottom).toBeLessThanOrEqual(layout.footerTop + 1);
    expect(layout.jumpBottom).toBeLessThanOrEqual(layout.footerTop + 1);
  });

  test('keeps the photo entry actions reachable at 568x320', async ({ page }) => {
    const { player } = await startTable(page, 'Photo entry landscape');
    await page.setViewportSize({ width: 568, height: 320 });
    await openMoney(page, player.id, 'Cash out');
    const baseline = await page.evaluate(() => ({ scrollY: window.scrollY, tableTop: document.querySelector('main')!.getBoundingClientRect().top }));
    await page.getByTestId('photo-cashout-open').click();
    await expect(page.getByTestId('photo-input-camera')).toBeVisible();
    const layout = await page.evaluate(() => {
      const sheet = document.querySelector('.sheet')!.getBoundingClientRect();
      const fields = document.querySelector('.photo-fields') as HTMLElement;
      const fieldsRect = fields.getBoundingClientRect();
      const actions = document.querySelector('.photo-actions')!.getBoundingClientRect();
      const manual = document.querySelector('[data-testid="photo-manual-back"]')!.getBoundingClientRect();
      return {
        sheetBottom: sheet.bottom,
        fieldsTop: fieldsRect.top,
        fieldsBottom: fieldsRect.bottom,
        fieldsClient: fields.clientHeight,
        fieldsScroll: fields.scrollHeight,
        fieldsOverflowY: getComputedStyle(fields).overflowY,
        actionsTop: actions.top,
        actionsBottom: actions.bottom,
        manualTop: manual.top,
        manualBottom: manual.bottom,
      };
    });
    expect(layout.fieldsBottom).toBeLessThanOrEqual(layout.sheetBottom + 1);
    expect(layout.fieldsClient).toBeGreaterThan(0);
    expect(layout.fieldsOverflowY).toBe('auto');
    expect(layout.actionsTop).toBeGreaterThanOrEqual(layout.fieldsTop - 1);
    expect(layout.actionsBottom).toBeLessThanOrEqual(layout.fieldsBottom + 1);
    const manual = page.getByTestId('photo-manual-back');
    if (layout.manualBottom > layout.fieldsBottom) {
      expect(layout.fieldsScroll).toBeGreaterThan(layout.fieldsClient);
      await manual.scrollIntoViewIfNeeded();
    }
    await expect(manual).toBeInViewport();
    expect(await page.evaluate(() => {
      const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
      const button = document.querySelector('[data-testid="photo-manual-back"]')!.getBoundingClientRect();
      return button.top >= fields.top - 1 && button.bottom <= fields.bottom + 1;
    })).toBe(true);
    await manual.click();
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await expect(page.getByTestId('photo-input-camera')).toHaveCount(0);
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.sheet')))).toBe(true);
    const returned = await page.evaluate(() => ({ scrollY: window.scrollY, tableTop: document.querySelector('main')!.getBoundingClientRect().top }));
    expect(Math.abs(returned.scrollY - baseline.scrollY)).toBeLessThanOrEqual(1);
    expect(Math.abs(returned.tableTop - baseline.tableTop)).toBeLessThanOrEqual(1);
    expect((await current(page)).entries).toEqual([]);
  });

  test('keeps unselected stack outlines legible with a casing and distinct selection', async ({ page }) => {
    const { player } = await startTable(page, 'Photo outline legibility');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('.photo-stage .stack-box')).toHaveCount(2);
    await expect(page.locator('.photo-stage .stack-box-casing')).toHaveCount(2);
    const readOutlines = () => page.evaluate(() => {
      const stage = document.querySelector('.photo-stage')!;
      const boxes = [...stage.querySelectorAll<SVGRectElement>('.stack-box')];
      const casings = [...stage.querySelectorAll<SVGRectElement>('.stack-box-casing')];
      const read = (element: Element) => {
        const style = getComputedStyle(element);
        return {
          opacity: Number(style.opacity),
          stroke: style.stroke,
          strokeWidth: Number.parseFloat(style.strokeWidth),
          fill: style.fill,
          vectorEffect: style.vectorEffect,
          selected: element.classList.contains('is-selected'),
          dimmed: element.classList.contains('is-dimmed'),
        };
      };
      return { boxes: boxes.map(read), casings: casings.map(read), selectedLast: boxes.length > 0 && boxes[boxes.length - 1]!.classList.contains('is-selected') };
    });
    const initial = await readOutlines();
    expect(initial.selectedLast).toBe(true);
    expect(initial.boxes.filter(box => box.dimmed)).toHaveLength(1);
    expect(initial.boxes.filter(box => box.selected)).toHaveLength(1);
    expect(initial.boxes.every(box => box.fill === 'none' && box.vectorEffect === 'non-scaling-stroke')).toBe(true);
    expect(initial.boxes.filter(box => box.dimmed).every(box => box.opacity >= 0.85)).toBe(true);
    expect(initial.casings).toHaveLength(2);
    expect(initial.casings.every(casing => casing.stroke.includes('255, 255, 255') && casing.strokeWidth >= 4 && casing.fill === 'none' && casing.vectorEffect === 'non-scaling-stroke')).toBe(true);
    const selectedBox = initial.boxes.find(box => box.selected)!;
    const selectedCasing = initial.casings.find(casing => casing.selected)!;
    for (const box of initial.boxes.filter(box => box.dimmed)) expect(selectedBox.strokeWidth).toBeGreaterThan(box.strokeWidth);
    for (const casing of initial.casings.filter(casing => casing.dimmed)) expect(selectedCasing.strokeWidth).toBeGreaterThan(casing.strokeWidth);
    await page.getByTestId('stack-badge-2').click();
    const tapped = await readOutlines();
    expect(tapped.selectedLast).toBe(true);
    expect(tapped.boxes[1]!.selected).toBe(true);
    await page.getByTestId('photo-line-count-1').focus();
    await expect(page.getByTestId('stack-tag-1')).toHaveClass(/is-selected/);
    const focused = await readOutlines();
    expect(focused.selectedLast).toBe(true);
    expect(focused.boxes[1]!.selected).toBe(true);
    await page.getByTestId('photo-inspect-open').click();
    const dialog = page.getByTestId('photo-inspect');
    await expect(dialog.locator('.stack-box')).toHaveCount(2);
    await expect(dialog.locator('.stack-box-casing')).toHaveCount(2);
    expect(await dialog.evaluate(element => {
      const boxes = [...element.querySelectorAll('.stack-box')];
      return boxes.length > 0 && boxes[boxes.length - 1]!.classList.contains('is-selected');
    })).toBe(true);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(dialog.locator('.stack-box')).toHaveCount(0);
    await expect(dialog.locator('.stack-box-casing')).toHaveCount(0);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(dialog.locator('.stack-box')).toHaveCount(2);
    await expect(dialog.locator('.stack-box-casing')).toHaveCount(2);
  });

  test('warns on harmonic dots and subtle joined seams and lets the banker correct them', async ({ page }) => {
    const { player } = await startTable(page, 'Photo ambiguous counts');
    for (const [variant, label, count] of [['alternating', 'uneven layer spacing', '12'], ['subtle-seam', 'touching another stack', '20']] as const) {
      await openMoney(page, player.id, 'Cash out');
      await page.getByTestId('photo-cashout-open').click();
      await attachPaintedStackPhoto(page, variant);
      await expect(page.getByTestId('photo-line-1')).toBeVisible();
      await expect(page.getByTestId('photo-line-reason-1')).toContainText(new RegExp(label, 'i'));
      await page.getByTestId('photo-line-count-1').fill('');
      await page.getByTestId('photo-line-count-1').fill(count);
      await page.getByTestId('photo-line-denomination-1').fill('5');
      await page.getByTestId('photo-completeness').check();
      await expect(page.getByTestId('photo-review')).toBeEnabled();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  });

  test('keeps every rail tag and jump badge clear of the photograph', async ({ page }) => {
    test.skip(!existsSync(SIDE_PHOTO), `Missing side-view photo: ${SIDE_PHOTO}`);
    const { player } = await startTable(page, 'Photo rail clearance');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-input-upload').setInputFiles(SIDE_PHOTO);
    await expect(page.getByTestId('photo-line-3')).toBeVisible();
    await expect(page.locator('[data-testid^="stack-tag-"]')).toHaveCount(3);
    await expect(page.locator('.photo-stage .stack-box')).toHaveCount(3);
    await expect(page.locator('.photo-stage .stack-tag')).toHaveCount(0);
    await expect(page.locator('.photo-stage .stack-badge')).toHaveCount(0);
    for (const [width, height] of [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(200);
      const layout = await page.evaluate(() => {
        const image = document.querySelector('.photo-stage img.photo-frame')!.getBoundingClientRect();
        const tags = [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(element => element.getBoundingClientRect());
        const badges = [...document.querySelectorAll('.stack-jump-bar .stack-badge')].map(element => element.getBoundingClientRect());
        const rail = document.querySelector('[data-testid="stack-rail"]');
        return {
          tags: tags.length,
          badges: badges.length,
          tagOverlap: tags.reduce((total, tag) => total + Math.max(0, Math.min(tag.right, image.right) - Math.max(tag.left, image.left)) * Math.max(0, Math.min(tag.bottom, image.bottom) - Math.max(tag.top, image.top)), 0),
          badgeOverlap: badges.reduce((total, badge) => total + Math.max(0, Math.min(badge.right, image.right) - Math.max(badge.left, image.left)) * Math.max(0, Math.min(badge.bottom, image.bottom) - Math.max(badge.top, image.top)), 0),
          railAbove: Boolean(rail) && rail!.getBoundingClientRect().bottom <= image.top + 0.5,
        };
      });
      expect(layout.tags, `tag count ${width}x${height}`).toBe(3);
      expect(layout.badges, `badge count ${width}x${height}`).toBe(3);
      expect(layout.tagOverlap, `tag overlap ${width}x${height}`).toBe(0);
      expect(layout.badgeOverlap, `badge overlap ${width}x${height}`).toBe(0);
      expect(layout.railAbove, `rail above photo ${width}x${height}`).toBe(true);
      const railFit = await page.evaluate(() => {
        const rail = document.querySelector('[data-testid="stack-rail"]')!.getBoundingClientRect();
        const tags = [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(element => element.getBoundingClientRect());
        let overlap = 0;
        for (let first = 0; first < tags.length; first++) {
          for (let second = first + 1; second < tags.length; second++) {
            overlap += Math.max(0, Math.min(tags[first]!.right, tags[second]!.right) - Math.max(tags[first]!.left, tags[second]!.left)) * Math.max(0, Math.min(tags[first]!.bottom, tags[second]!.bottom) - Math.max(tags[first]!.top, tags[second]!.top));
          }
        }
        return { overlap, clipped: tags.filter(tag => tag.left < rail.left - 0.5 || tag.right > rail.right + 0.5).length };
      });
      expect(railFit.overlap, `tag overlap ${width}x${height}`).toBe(0);
      expect(railFit.clipped, `tag clipping ${width}x${height}`).toBe(0);
    }
    await page.getByTestId('photo-inspect-open').click();
    await expect(page.getByTestId('photo-inspect')).toBeVisible();
    const inspectFit = await page.evaluate(() => {
      const scroll = document.querySelector('.photo-inspect-scroll') as HTMLElement;
      return { scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth };
    });
    expect(inspectFit.scrollWidth).toBeLessThanOrEqual(inspectFit.clientWidth + 1);
    await page.keyboard.press('Escape');
  });

  test('keeps portrait and unclear photos free of opaque tags over the image', async ({ page }) => {
    const { player } = await startTable(page, 'Photo rail portrait');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachPortraitPhoto(page);
    await expect(page.getByTestId('photo-line-1')).toBeVisible();
    const tagCount = await page.locator('[data-testid^="stack-tag-"]').count();
    expect(tagCount).toBeGreaterThan(0);
    await expect(page.locator('.photo-stage .stack-tag')).toHaveCount(0);
    await expect(page.locator('.photo-stage .stack-badge')).toHaveCount(0);
    for (const [width, height] of [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(200);
      const overlap = await page.evaluate(() => {
        const image = document.querySelector('.photo-stage img.photo-frame')!.getBoundingClientRect();
        return [...document.querySelectorAll('[data-testid^="stack-tag-"]')].reduce((total, element) => {
          const rect = element.getBoundingClientRect();
          return total + Math.max(0, Math.min(rect.right, image.right) - Math.max(rect.left, image.left)) * Math.max(0, Math.min(rect.bottom, image.bottom) - Math.max(rect.top, image.top));
        }, 0);
      });
      expect(overlap, `portrait tag overlap ${width}x${height}`).toBe(0);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    if (existsSync(HARD_PHOTO)) {
      await openMoney(page, player.id, 'Cash out');
      await page.getByTestId('photo-cashout-open').click();
      await page.getByTestId('photo-input-upload').setInputFiles(HARD_PHOTO);
      await expect(page.getByTestId('photo-add-by-hand')).toBeVisible();
      for (const [width, height] of [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(150);
        await expect(page.locator('[data-testid^="stack-tag-"]'), `unclear tags ${width}x${height}`).toHaveCount(0);
        await expect(page.locator('.stack-tag'), `unclear opaque tags ${width}x${height}`).toHaveCount(0);
      }
    }
  });

  test('inspects the raw photo, hides markers, zooms, and escapes without losing edits', async ({ page }) => {
    const { player } = await startTable(page, 'Photo inspector');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-count-1').fill('7');
    const open = page.getByTestId('photo-inspect-open');
    await expect(open).toBeVisible();
    await expect(open).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(open).toHaveAttribute('aria-expanded', 'false');
    const openBox = await open.boundingBox();
    expect(openBox!.height).toBeGreaterThanOrEqual(44);
    await open.click();
    const dialog = page.getByTestId('photo-inspect');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('role', 'dialog');
    expect(await page.evaluate(() => Boolean((document.querySelector('.app-background') as HTMLElement | null)?.inert))).toBe(true);
    expect(await page.evaluate(() => Boolean(document.querySelector('.sheet-controls')?.querySelector(':scope > :not(.photo-inspect)[inert]')))).toBe(true);
    await expect(page.getByTestId('photo-inspect-close')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="photo-inspect"]')))).toBe(true);
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('photo-inspect-close')).toBeFocused();
    await expect(dialog.locator('.stack-box').first()).toBeVisible();
    await expect(dialog.locator('[data-testid^="inspect-tag-"]')).toHaveCount(2);
    await expect(dialog.locator('.stack-box')).toHaveCount(2);
    await expect(dialog.locator('.stack-box-casing')).toHaveCount(2);
    await expect(dialog.locator('.photo-inspect-stage .stack-tag')).toHaveCount(0);
    const inspectOverlap = () => dialog.evaluate(element => {
      const image = element.querySelector('img.photo-frame')!.getBoundingClientRect();
      return [...element.querySelectorAll('[data-testid^="inspect-tag-"]')].reduce((total, tag) => {
        const rect = tag.getBoundingClientRect();
        return total + Math.max(0, Math.min(rect.right, image.right) - Math.max(rect.left, image.left)) * Math.max(0, Math.min(rect.bottom, image.bottom) - Math.max(rect.top, image.top));
      }, 0);
    });
    expect(await inspectOverlap()).toBe(0);
    const fitScroll = await dialog.evaluate(element => {
      const scroll = element.querySelector('.photo-inspect-scroll') as HTMLElement;
      return { scrollWidth: scroll.scrollWidth, clientWidth: scroll.clientWidth };
    });
    expect(fitScroll.scrollWidth).toBeLessThanOrEqual(fitScroll.clientWidth + 1);
    await expect(page.getByTestId('photo-inspect-markers')).toHaveText('Hide markers');
    await page.getByTestId('photo-inspect-markers').click();
    await expect(page.getByTestId('photo-inspect-markers')).toHaveText('Show markers');
    await expect(dialog.locator('.stack-box')).toHaveCount(0);
    await expect(dialog.locator('.stack-box-casing')).toHaveCount(0);
    await expect(dialog.locator('.stack-tag')).toHaveCount(0);
    await expect(dialog.locator('[data-testid^="inspect-tag-"]')).toHaveCount(0);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(dialog.locator('.stack-box').first()).toBeVisible();
    await expect(dialog.locator('.stack-box-casing')).toHaveCount(2);
    await expect(dialog.locator('[data-testid^="inspect-tag-"]')).toHaveCount(2);
    const fit = await dialog.locator('img').boundingBox();
    await page.getByTestId('photo-inspect-zoom').click();
    await expect(page.getByTestId('photo-inspect-zoom')).toHaveText('Fit to screen');
    const zoomed = await dialog.locator('img').boundingBox();
    expect(zoomed!.width).toBeGreaterThan(fit!.width * 1.5);
    expect(await inspectOverlap()).toBe(0);
    await page.getByTestId('photo-inspect-zoom').click();
    await page.getByTestId('photo-inspect-close').click();
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(await page.evaluate(() => Boolean(document.querySelector('.sheet-controls')?.querySelector(':scope > [inert]')))).toBe(false);
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('7');
    await expect(page.locator('.sheet')).toBeVisible();
    await expect(open).toHaveAttribute('aria-expanded', 'false');
    await open.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    await expect(page.locator('.sheet')).toBeVisible();
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('7');
  });

  test('opens the raw photo inspector for missed and hand-added stacks', async ({ page }) => {
    test.skip(!existsSync(HARD_PHOTO), `Missing hard photo: ${HARD_PHOTO}`);
    const { player } = await startTable(page, 'Photo inspector fallback');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-input-upload').setInputFiles(HARD_PHOTO);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByTestId('photo-add-by-hand')).toBeVisible();
    await expect(page.getByTestId('photo-no-detection-hint')).toContainText('Inspect the photo');
    const open = page.getByTestId('photo-inspect-open');
    await expect(open).toBeVisible();
    await expect(open).toBeInViewport();
    expect(await page.evaluate(() => {
      const inspect = document.querySelector('[data-testid="photo-inspect-open"]');
      const preview = document.querySelector('.photo-preview');
      return Boolean(inspect && preview && (inspect.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING));
    })).toBe(true);
    await open.click();
    await expect(page.getByTestId('photo-inspect')).toBeVisible();
    await expect(page.getByTestId('photo-inspect-close')).toBeFocused();
    await expect(page.getByTestId('photo-inspect-markers')).toHaveCount(0);
    await page.getByTestId('photo-inspect-close').click();
    await expect(open).toBeFocused();
    await page.getByTestId('photo-add-by-hand').click();
    await expect(page.getByTestId('photo-line-1')).toBeVisible();
    await expect(open).toBeVisible();
    await open.click();
    await expect(page.getByTestId('photo-inspect')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('photo-inspect')).toHaveCount(0);
    await expect(open).toBeFocused();
  });


  test('scrolls the last stack row and completeness check clear of the action footer', async ({ page }) => {
    const { player } = await startTable(page, 'Photo scroll clearance');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const fields = page.locator('.photo-fields');
    await expect.poll(() => fields.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
    await expect.poll(() => fields.evaluate(element => { element.scrollTop = element.scrollHeight; return element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 1 && element.clientHeight < innerHeight; })).toBe(true);
    await page.waitForTimeout(150);
    const clearance = await page.evaluate(() => {
      const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
      const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
      const completeness = document.querySelector('.photo-completeness')!.getBoundingClientRect();
      const rows = [...document.querySelectorAll('.chip-line')].map(row => row.getBoundingClientRect());
      const last = rows[rows.length - 1]!;
      return { footerTop: footer.top, fieldsTop: fields.top, lastBottom: last.bottom, completenessBottom: completeness.bottom, completenessTop: completeness.top };
    });
    expect(clearance.lastBottom).toBeLessThanOrEqual(clearance.footerTop + 0.5);
    expect(clearance.completenessBottom).toBeLessThanOrEqual(clearance.footerTop + 0.5);
    expect(clearance.completenessTop).toBeGreaterThanOrEqual(clearance.fieldsTop - 0.5);
  });

  test('fits and scrolls the confirm step without clipping at narrow and desktop sizes', async ({ page }) => {
    const { player } = await startTable(page, 'Photo confirm layout');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-line-remove-2').click();
    await page.getByTestId('photo-line-count-1').fill('10');
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-completeness').check();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.locator('footer.photo-confirm-actions')).toBeVisible();
    await expect(page.getByTestId('photo-confirm-step').locator('.photo-confirm-actions')).toHaveCount(0);
    for (const [width, height] of [[320, 568], [393, 852], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `document width=${width}`).toBe(true);
      await page.getByTestId('photo-confirm-step').evaluate(element => { element.scrollTop = element.scrollHeight; });
      const geometry = await page.evaluate(() => {
        const fields = document.querySelector('.photo-confirm')!.getBoundingClientRect();
        const footer = document.querySelector('footer.photo-confirm-actions')!.getBoundingClientRect();
        return { fieldsBottom: fields.bottom, footerTop: footer.top };
      });
      expect(geometry.footerTop, `confirm footer width=${width}`).toBeGreaterThanOrEqual(geometry.fieldsBottom - 0.5);
      await expect(page.getByTestId('photo-back')).toBeInViewport();
      await expect(page.getByTestId('photo-confirm')).toBeInViewport();
      await expect(page.getByTestId('photo-note')).toBeAttached();
      await expect(page.getByTestId('photo-time')).toBeAttached();
      await expect(page.getByRole('group', { name: 'Payment method' })).toBeAttached();
      await expect(page.getByText('Cash-out total')).toBeAttached();
    }
  });

  test('shows retake guidance and keeps hand entry when a frame has no reliable stacks', async ({ page }) => {
    test.skip(!existsSync(HARD_PHOTO) && !STRICT_PHOTOS, 'Holdout photo fixture is not available');
    if (!existsSync(HARD_PHOTO)) throw new Error(`Missing holdout photo: ${HARD_PHOTO}`);
    const { player } = await startTable(page, 'Photo abstention');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-input-upload').setInputFiles(HARD_PHOTO);
    await expect(page.getByRole('alert')).toContainText('Could not read clear stacks from this photo.');
    await expect(page.getByTestId('photo-add-by-hand')).toBeVisible();
    await expect(page.locator('.photo-preview')).toBeVisible();
    await expect(page.locator('.stack-badge')).toHaveCount(0);
    expect((await current(page)).entries).toEqual([]);
  });

  test('clears a verified draft immediately when a replacement photo is still decoding', async ({ page }) => {
    const { player } = await startTable(page, 'Photo pending replacement');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await verifyEveryStack(page);
    const firstCounts = await Promise.all([1, 2].map(index => page.getByTestId(`photo-line-count-${index}`).inputValue()));
    const firstTotal = (firstCounts.reduce((sum, value) => sum + Number(value) * 5, 0)).toFixed(2);
    await expect(page.getByTestId('photo-total')).toContainText(`$${firstTotal}`);
    await holdNextDecode(page);
    await attachStackPhoto(page);
    await expect(page.getByTestId('photo-loading')).toBeVisible();
    await expect(page.locator('.chip-line')).toHaveCount(0);
    await expect(page.locator('[data-testid^="stack-badge-"]')).toHaveCount(0);
    await expect(page.getByTestId('photo-review')).toHaveCount(0);
    await expect(page.getByTestId('photo-confirm-step')).toHaveCount(0);
    await expect(page.getByTestId('photo-total')).toHaveCount(0);
    await expect(page.locator('.photo-preview')).toHaveCount(0);
    await expect(page.getByTestId('photo-add-by-hand')).toHaveCount(0);
    await page.getByTestId('photo-manual-back').click();
    await expect(page.getByTestId('money-amount')).toBeVisible();
    expect((await current(page)).entries).toEqual([]);
    await page.getByTestId('photo-cashout-open').click();
    await expect(page.getByTestId('photo-input-upload')).toBeEnabled();
    await holdNextDecode(page);
    await attachStackPhoto(page);
    await expect(page.getByTestId('photo-loading')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Close sheet' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await releaseHeldDecode(page);
    await page.waitForTimeout(400);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect((await current(page)).entries).toEqual([]);
  });

  test('clears a verified draft and writes nothing when the replacement cannot be read', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo failed replacement');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await attachNonImageFile(page);
    await expect(page.getByRole('alert')).toContainText('That file is not an image.');
    await expect(page.locator('.chip-line')).toHaveCount(0);
    await expect(page.locator('[data-testid^="stack-badge-"]')).toHaveCount(0);
    await expect(page.getByTestId('photo-review')).toHaveCount(0);
    await expect(page.getByTestId('photo-add-by-hand')).toHaveCount(0);
    await expect(page.locator('.photo-preview')).toHaveCount(0);
    const state = await current(page);
    expect(state.entries).toEqual([]);
    expect(state.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
  });

  test('ignores a late decode from a superseded replacement and saves only the newest photo', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo superseded replacement');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await holdNextDecode(page);
    await attachStackPhoto(page);
    await expect(page.getByTestId('photo-loading')).toBeVisible();
    await attachUncertainStackPhoto(page);
    await expect(page.getByTestId('photo-loading')).toHaveCount(0);
    await expect(page.locator('.chip-line')).toHaveCount(3);
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
    for (const index of [1, 2, 3]) await expect(page.getByTestId(`photo-line-denomination-${index}`)).toHaveValue('');
    const counts = await Promise.all([1, 2, 3].map(index => page.getByTestId(`photo-line-count-${index}`).inputValue()));
    await releaseHeldDecode(page);
    await page.waitForTimeout(400);
    await expect(page.locator('.chip-line')).toHaveCount(3);
    expect(await Promise.all([1, 2, 3].map(index => page.getByTestId(`photo-line-count-${index}`).inputValue()))).toEqual(counts);
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await verifyEveryStack(page);
    const finalCounts = await Promise.all([1, 2, 3].map(index => page.getByTestId(`photo-line-count-${index}`).inputValue()));
    const expectedMinor = finalCounts.reduce((sum, value) => sum + Number(value) * 5, 0) * 100;
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.filter(entry => entry.kind === 'cash_out').length).toBe(1);
    const state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOuts[0]!.amount_minor).toBe(String(expectedMinor));
    expect(cashOuts[0]!.player_id).toBe(player.id);
    expect(state.players.find(candidate => candidate.id === other.id)!.cashed_out_minor).toBe('0');
  });

  test('shows the photo and both rows, including the flagged row, above the footer on phone and desktop', async ({ page }) => {
    const { player } = await startTable(page, 'Photo scan layout');
    for (const [width, height] of [[393, 852], [375, 812], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await openMoney(page, player.id, 'Cash out');
      await page.getByTestId('photo-cashout-open').click();
      await attachMixedStackPhoto(page);
      await expect(page.locator('.chip-line')).toHaveCount(2);
      await expect(page.getByTestId('stack-badge-1')).toBeFocused();
      await expect(page.getByTestId('photo-line-1').locator('.count-stepper.is-unclear')).toHaveCount(0);
      await expect(page.getByTestId('photo-line-2').locator('.count-stepper.is-unclear')).toHaveCount(1);
      await expect(page.getByTestId('photo-line-2')).toContainText(/cut off by the frame/i);
      await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
      await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
      await expect(page.getByTestId('photo-flag-jump')).toHaveText(/^!Check #2/);
      await expect(page.locator('.chip-line .quick-amounts')).toHaveCount(1);
      await expect(page.getByTestId('photo-line-1').locator('.quick-amounts')).toHaveCount(1);
      await page.waitForTimeout(150);
      const layout = await rowsAboveFooter(page);
      expect(layout.scrollTop, `scroll width=${width}`).toBe(0);
      expect(layout.stageTop, `stage top width=${width}`).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
      expect(layout.stageBottom, `stage bottom width=${width}`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      expect(layout.rows).toHaveLength(2);
      for (const [index, row] of layout.rows.entries()) {
        expect(row.top, `row ${index + 1} top width=${width}`).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
        if (width !== 375 || index === 0) expect(row.bottom, `row ${index + 1} bottom width=${width}`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      }
      const secondControls = await page.getByTestId('photo-line-2').locator('.chip-line-main').boundingBox();
      expect(secondControls!.y + secondControls!.height, `row 2 controls width=${width}`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      expect(layout.unclearBottom, `count unclear width=${width}`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      for (const testId of ['photo-line-count-2', 'photo-line-count-1', 'photo-line-remove-2', 'photo-line-denomination-2', 'photo-flag-jump', 'photo-inspect-open']) {
        const target = await page.getByTestId(testId).boundingBox();
        expect(Math.min(target!.width, target!.height), `${testId} target width=${width}`).toBeGreaterThanOrEqual(44);
      }
      const stepper = await page.getByTestId('photo-line-2').getByRole('button', { name: /^Add one chip/ }).boundingBox();
      expect(Math.min(stepper!.width, stepper!.height), `stepper target width=${width}`).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `document width=${width}`).toBe(true);
      await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    }
    expect((await current(page)).entries).toEqual([]);
  });

  test('opens and replaces a phone photo with the photo, tags, flag jump and row 1 visible together', async ({ page }) => {
    const { player } = await startTable(page, 'Photo phone open');
    await page.setViewportSize({ width: 393, height: 852 });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    const opening = async () => {
      await page.waitForTimeout(150);
      return page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const fields = box('.photo-fields');
        const footer = box('.photo-actions-footer');
        const tags = [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(tag => tag.getBoundingClientRect());
        return { scrollTop: document.querySelector('.photo-fields')!.scrollTop, fieldsTop: fields.top, footerTop: footer.top, stage: box('.photo-stage'), tagTop: Math.min(...tags.map(tag => tag.top)), jump: box('[data-testid="photo-flag-jump"]'), row: box('[data-testid="photo-line-1"] .chip-line-main') };
      });
    };
    const expectTogether = (layout: Awaited<ReturnType<typeof opening>>, label: string) => {
      expect(layout.scrollTop, `${label} scrollTop`).toBe(0);
      expect(layout.tagTop, `${label} tags`).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
      expect(layout.stage.top, `${label} stage top`).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
      expect(layout.stage.bottom, `${label} stage bottom`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      expect(layout.jump.bottom, `${label} flag jump`).toBeLessThanOrEqual(layout.footerTop + 0.5);
      expect(layout.row.top, `${label} row 1 top`).toBeGreaterThanOrEqual(layout.stage.bottom);
      expect(layout.row.bottom, `${label} row 1 bottom`).toBeLessThanOrEqual(layout.footerTop + 0.5);
    };
    await attachMixedStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    expectTogether(await opening(), 'open');
    const fields = page.locator('.photo-fields');
    await fields.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await page.waitForTimeout(150);
    const bottom = await page.evaluate(() => {
      const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
      return { footerTop: footer.top, addBottom: document.querySelector('[data-testid="photo-add-missed"]')!.getBoundingClientRect().bottom, completenessBottom: document.querySelector('.photo-completeness')!.getBoundingClientRect().bottom };
    });
    expect(bottom.addBottom).toBeLessThanOrEqual(bottom.footerTop + 0.5);
    expect(bottom.completenessBottom).toBeLessThanOrEqual(bottom.footerTop + 0.5);
    expect(await fields.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await attachMixedStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    expectTogether(await opening(), 'replaced');
    expect((await current(page)).entries).toEqual([]);
  });

  test('jumps straight to the flagged row from the photo caption on a short phone', async ({ page }) => {
    const { player } = await startTable(page, 'Photo flag jump');
    await page.setViewportSize({ width: 320, height: 568 });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    const jump = page.getByTestId('photo-flag-jump');
    await expect(jump).toBeInViewport({ ratio: 1 });
    const opening = await page.evaluate(() => {
      const sheet = document.querySelector('.sheet')!.getBoundingClientRect();
      const fields = document.querySelector('.photo-fields')!;
      const fieldsRect = fields.getBoundingClientRect();
      const player = document.querySelector('[data-testid="photo-player"]')!.getBoundingClientRect();
      const stage = document.querySelector('.photo-stage')!.getBoundingClientRect();
      return { scrollTop: fields.scrollTop, sheetTop: sheet.top, fieldsTop: fieldsRect.top, playerTop: player.top, playerBottom: player.bottom, stageTop: stage.top };
    });
    expect(opening.scrollTop).toBe(0);
    expect(opening.playerTop).toBeGreaterThanOrEqual(opening.sheetTop - 0.5);
    expect(opening.playerBottom).toBeLessThanOrEqual(opening.fieldsTop + 0.5);
    expect(opening.stageTop).toBeGreaterThanOrEqual(opening.fieldsTop - 0.5);
    await expect(jump).toHaveAttribute('aria-label', 'Jump to Stack 2, enter count');
    const footerTop = await page.locator('.photo-actions-footer').evaluate(element => element.getBoundingClientRect().top);
    const jumpBox = await jump.boundingBox();
    expect(jumpBox!.y + jumpBox!.height).toBeLessThanOrEqual(footerTop + 0.5);
    await jump.click();
    await expect(page.getByTestId('photo-line-count-2')).toBeFocused();
    await expect(page.getByTestId('photo-line-2').locator('.quick-amounts')).toHaveCount(1);
    await expect(page.getByTestId('photo-line-1').locator('.quick-amounts')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => {
      const row = document.querySelector('[data-testid="photo-line-2"]')!.getBoundingClientRect();
      const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
      const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
      return row.top >= fields.top - 0.5 && row.bottom <= footer.top + 0.5;
    })).toBe(true);
    await typeInput(page.getByTestId('photo-line-count-2'), '4');
    await expect(jump).toHaveCount(0);
  });

  test('waits for interaction before showing a missing chip value as an error', async ({ page }) => {
    const { player } = await startTable(page, 'Photo calm empty values');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await expect(page.getByTestId('stack-badge-1')).toBeFocused();
    await expect(page.getByTestId('photo-line-value-error-1')).toHaveCount(0);
    await expect(page.getByTestId('photo-line-value-error-2')).toHaveCount(0);
    await expect(page.locator('[data-testid^="photo-line-value-error-"]')).toHaveCount(0);
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('—');
    await expect(page.getByTestId('photo-line-value-state-1')).toHaveCount(0);
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (0 of 2 stacks)');
    await expect(page.getByTestId('photo-count-error')).toHaveText('Fix chip counts on 2 stacks (1–999).');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await expect(page.getByTestId('photo-line-value-error-1')).toHaveCount(0);
    await page.getByTestId('photo-line-denomination-1').fill('');
    await expect(page.getByTestId('photo-line-value-error-1')).toContainText('Enter the value of one chip');
    await expect(page.getByTestId('photo-line-total-1')).toHaveText('—');
    await page.getByTestId('photo-line-denomination-2').focus();
    await expect(page.getByTestId('photo-line-value-error-2')).toHaveCount(0);
    await page.getByTestId('photo-line-count-2').focus();
    await expect(page.getByTestId('photo-line-value-error-2')).toContainText('Enter the value of one chip');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
  });

  test('keeps inspector markers consistent with the sheet and the photo still when markers toggle', async ({ page }) => {
    const { player } = await startTable(page, 'Photo inspector polish');
    await page.setViewportSize({ width: 393, height: 852 });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    await expect(page.getByTestId('stack-tag-2')).toHaveText('#2 !');
    await expect(page.getByTestId('stack-tag-2')).toHaveClass(/is-uncertain/);
    await expect(page.getByTestId('stack-tag-1')).toHaveText('#1');
    await expect(page.getByTestId('stack-badge-2')).toHaveText('#2 !');
    const stageWidth = await page.locator('.photo-stage').evaluate(element => element.getBoundingClientRect().width);
    await page.getByTestId('photo-inspect-open').click();
    await expect(page.getByTestId('inspect-tag-1')).toHaveText('#1');
    await expect(page.getByTestId('inspect-tag-2')).toHaveText('#2 !');
    await expect(page.getByTestId('inspect-tag-2')).toHaveClass(/is-uncertain/);
    const tagLines = await page.getByTestId('inspect-tag-2').evaluate(element => element.getBoundingClientRect().height);
    expect(tagLines).toBeLessThanOrEqual(30);
    const fit = await page.evaluate(() => {
      const figure = document.querySelector('.photo-inspect-figure')!.getBoundingClientRect();
      const frame = document.querySelector('.photo-inspect-frame')!.getBoundingClientRect();
      const scroll = document.querySelector('.photo-inspect-scroll')!.getBoundingClientRect();
      return { top: figure.top, width: figure.width, height: figure.height, frameHeight: frame.height, scrollHeight: scroll.height, scrollWidth: scroll.width };
    });
    expect(fit.width).toBeGreaterThan(stageWidth);
    expect(fit.width).toBeGreaterThanOrEqual(Math.min(page.viewportSize()!.width, stageWidth * 1.3) - 0.5);
    expect(Math.abs(fit.scrollHeight - fit.frameHeight)).toBeLessThanOrEqual(1);
    expect(fit.frameHeight - fit.height).toBeLessThanOrEqual(32);
    expect(Math.abs(fit.scrollWidth - fit.width)).toBeLessThanOrEqual(1);
    const noteHeight = await page.getByTestId('photo-inspect-note').evaluate(element => element.getBoundingClientRect().height);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(page.getByTestId('photo-inspect-markers')).toHaveText('Show markers');
    const hidden = await page.evaluate(() => document.querySelector('.photo-inspect-figure')!.getBoundingClientRect().top);
    expect(hidden).toBeCloseTo(fit.top, 1);
    expect(await page.getByTestId('photo-inspect-note').evaluate(element => element.getBoundingClientRect().height)).toBeCloseTo(noteHeight, 1);
    await page.getByTestId('photo-inspect-markers').click();
    expect(await page.evaluate(() => document.querySelector('.photo-inspect-figure')!.getBoundingClientRect().top)).toBeCloseTo(fit.top, 1);
    await page.getByTestId('photo-inspect-zoom').click();
    const zoomed = await page.getByTestId('photo-inspect-scroll').evaluate(element => {
      const figure = element.querySelector('.photo-inspect-figure')!.getBoundingClientRect();
      return { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, width: figure.width, height: figure.height };
    });
    expect(zoomed.width).toBeCloseTo(fit.width * 2, 0);
    expect(zoomed.height).toBeCloseTo(fit.height * 2, 0);
    expect(zoomed.scrollWidth).toBeGreaterThanOrEqual(Math.floor(fit.width * 2));
    expect(zoomed.scrollWidth).toBeGreaterThan(zoomed.clientWidth);
    const centered = await page.getByTestId('photo-inspect-scroll').evaluate(element => {
      const view = element.getBoundingClientRect();
      const selected = [...element.querySelectorAll('.stack-box.is-selected')];
      const boxes = (selected.length ? selected : [...element.querySelectorAll('.stack-box')]).map(box => box.getBoundingClientRect());
      const left = Math.min(...boxes.map(box => box.left)), right = Math.max(...boxes.map(box => box.right));
      const top = Math.min(...boxes.map(box => box.top)), bottom = Math.max(...boxes.map(box => box.bottom));
      const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));
      const wantLeft = clamp((left + right) / 2 - view.left + element.scrollLeft - element.clientWidth / 2, element.scrollWidth - element.clientWidth);
      const wantTop = clamp((top + bottom) / 2 - view.top + element.scrollTop - element.clientHeight / 2, element.scrollHeight - element.clientHeight);
      return { selected: selected.length, dx: Math.abs(element.scrollLeft - wantLeft), dy: Math.abs(element.scrollTop - wantTop), width: view.width, height: view.height };
    });
    expect(centered.selected).toBe(1);
    expect(centered.dx).toBeLessThanOrEqual(centered.width * 0.1);
    expect(centered.dy).toBeLessThanOrEqual(centered.height * 0.25);
    await page.getByTestId('photo-inspect-close').click();
    await expect(page.getByTestId('photo-inspect')).toHaveCount(0);
    expect((await current(page)).entries).toEqual([]);
  });

  test('shows a readable, contained Entry time on manual and photo cash-outs and saves an edited time exactly', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo entry time');
    const started = (await current(page)).session.started_at;
    let at = Math.floor((started ? Date.parse(started) + 1000 : Date.now() - 120000) / 1000) * 1000;
    if (new Date(at).getUTCSeconds() === 0) at += 1000;
    const earlier = new Date(at).toISOString().slice(0, 19);
    const earlierIso = new Date(at).toISOString();
    const contained = (testId: string) => page.getByTestId(testId).evaluate(element => {
      const input = element.getBoundingClientRect();
      const sheet = element.closest('.sheet')!.getBoundingClientRect();
      const fields = element.closest('.money-fields')!;
      return { right: input.right, sheetRight: sheet.right - 0.5, fieldsRight: fields.getBoundingClientRect().right + 0.5, overflow: fields.scrollWidth - fields.clientWidth };
    });
    for (const width of [320, 375, 393, 1440]) {
      await page.setViewportSize({ width, height: width > 700 ? 1000 : 760 });
      await openMoney(page, other.id, 'Cash out');
      await page.getByText('Record an earlier time or note', { exact: true }).click();
      await expect(page.getByTestId('money-time')).toHaveValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      const box = await contained('money-time');
      expect(box.right, `money time right width=${width}`).toBeLessThanOrEqual(box.sheetRight);
      expect(box.right, `money time fields width=${width}`).toBeLessThanOrEqual(box.fieldsRight);
      expect(box.overflow, `money overflow width=${width}`).toBeLessThanOrEqual(0);
      await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await openMoney(page, other.id, 'Cash out');
    await page.getByTestId('money-amount').fill('12.50');
    await page.getByText('Record an earlier time or note', { exact: true }).click();
    await typeInput(page.getByTestId('money-time'), earlier);
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.find(entry => entry.kind === 'cash_out' && entry.player_id === other.id)?.occurred_at).toBe(earlierIso);
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    const time = page.getByTestId('photo-time');
    await expect(time).toHaveValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    for (const width of [320, 375, 393, 1440]) {
      await page.setViewportSize({ width, height: width > 700 ? 1000 : 568 });
      await expect(time).toHaveValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      const box = await contained('photo-time');
      expect(box.right, `photo time right width=${width}`).toBeLessThanOrEqual(box.sheetRight);
      expect(box.right, `photo time fields width=${width}`).toBeLessThanOrEqual(box.fieldsRight);
      expect(box.overflow, `photo overflow width=${width}`).toBeLessThanOrEqual(0);
    }
    expect((await current(page)).entries.filter(entry => entry.kind === 'cash_out' && entry.player_id === player.id)).toEqual([]);
    await typeInput(time, earlier);
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.find(entry => entry.kind === 'cash_out' && entry.player_id === player.id)?.occurred_at).toBe(earlierIso);
  });

  test('shows stack row 1 above the pinned footer on open at 320x568', async ({ page }) => {
    const { player } = await startTable(page, 'Photo first row');
    await page.setViewportSize({ width: 320, height: 568 });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await page.waitForTimeout(150);
    const layout = await page.evaluate(() => {
      const sheet = document.querySelector('.sheet')!.getBoundingClientRect();
      const fields = document.querySelector('.photo-fields')!;
      const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
      const main = document.querySelector('[data-testid="photo-line-1"] .chip-line-main')!.getBoundingClientRect();
      const player = document.querySelector('[data-testid="photo-player"]')!.getBoundingClientRect();
      const stage = document.querySelector('.photo-stage')!.getBoundingClientRect();
      return { scrollTop: fields.scrollTop, sheetTop: sheet.top, fieldsTop: fields.getBoundingClientRect().top, footerTop: footer.top, mainTop: main.top, mainBottom: main.bottom, playerTop: player.top, playerBottom: player.bottom, stageTop: stage.top, stageBottom: stage.bottom, stageHeight: stage.height };
    });
    expect(layout.scrollTop).toBe(0);
    expect(layout.playerTop).toBeGreaterThanOrEqual(layout.sheetTop - 0.5);
    expect(layout.playerBottom).toBeLessThanOrEqual(layout.fieldsTop + 0.5);
    expect(layout.stageTop).toBeGreaterThanOrEqual(layout.fieldsTop - 0.5);
    expect(layout.stageHeight).toBeGreaterThanOrEqual(96);
    expect(layout.mainTop).toBeGreaterThanOrEqual(layout.stageBottom);
    expect(layout.mainBottom).toBeLessThanOrEqual(layout.footerTop + 0.5);
    await expect(page.getByTestId('photo-line-count-1')).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('photo-line-denomination-1')).toBeInViewport({ ratio: 1 });
  });

  test('fits the denomination hint without truncation on narrow phones', async ({ page }) => {
    const { player } = await startTable(page, 'Photo denomination hint');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 760 });
      await page.waitForTimeout(100);
      const field = page.getByTestId('photo-line-denomination-1');
      await expect(field).toHaveAttribute('placeholder', '0.00');
      const fit = await field.evaluate(element => {
        const input = element as HTMLInputElement;
        const style = getComputedStyle(input);
        const context = document.createElement('canvas').getContext('2d')!;
        context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return { text: context.measureText(input.placeholder).width, room };
      });
      expect(fit.text, `placeholder width=${width}`).toBeLessThanOrEqual(fit.room);
    }
  });

  test('settles a flagged stack badge on the photo once it is confirmed', async ({ page }) => {
    const { player } = await startTable(page, 'Photo settled badge');
    await page.setViewportSize({ width: 393, height: 852 });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachMixedStackPhoto(page);
    const pill = page.getByTestId('stack-badge-2');
    const tag = page.getByTestId('stack-tag-2');
    await expect(pill).toHaveText('#2 !');
    await expect(pill).toHaveAttribute('aria-label', /enter the chip count/);
    await expect(tag).toHaveClass(/is-uncertain/);
    await expect(page.locator('.photo-stage .stack-box.is-uncertain')).toHaveCount(1);
    await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
    await page.getByTestId('photo-line-count-2').fill('4');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await expect(page.getByTestId('photo-line-value-state-2')).toHaveText('Value verified');
    await expect(pill).toHaveText('#2');
    await expect(pill).not.toHaveAttribute('aria-label', /needs review|!/);
    await expect(pill).toHaveClass(/is-checked/);
    await expect(tag).toHaveText('#2');
    await expect(tag).not.toHaveClass(/is-uncertain/);
    await expect(page.locator('.photo-stage .stack-box.is-uncertain')).toHaveCount(0);
    await expect(page.locator('.photo-stage .stack-box.is-checked')).toHaveCount(1);
    expect(await page.locator('.photo-stage .stack-box.is-checked').evaluate(element => getComputedStyle(element).strokeDasharray)).toMatch(/^(none|0(px)?)?$/);
    await expect(page.getByTestId('photo-flag-jump')).toHaveCount(0);
    await expect(page.locator('.line-reason')).toHaveCount(0);
  });

  test('frames the photo stage against the dark sheet surface', async ({ page }) => {
    const { player } = await startTable(page, 'Photo dark frame');
    await page.emulateMedia({ colorScheme: 'dark' });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    const frame = async (selector: string) => page.locator(selector).first().evaluate(element => {
      const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const luminance = (value: string) => {
        const [r = 0, g = 0, b = 0] = parse(value).map(channel => {
          const unit = channel / 255;
          return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a: string, b: string) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const sheet = getComputedStyle(element.closest('.sheet')!).backgroundColor;
      const ring = getComputedStyle(element, '::after').boxShadow;
      const ringColor = ring.match(/rgba?\([^)]*\)/)?.[0] ?? '';
      return { ringWidth: ring.includes('1px') && ring.includes('inset'), border: ratio(ringColor, sheet), well: ratio(getComputedStyle(element).backgroundColor, sheet), same: getComputedStyle(element).backgroundColor === sheet };
    });
    const stage = await frame('.photo-stage');
    expect(stage.ringWidth).toBe(true);
    expect(stage.border).toBeGreaterThanOrEqual(3);
    expect(stage.same).toBe(false);
    expect(stage.well).toBeGreaterThan(1.05);
    await page.getByTestId('photo-inspect-open').click();
    const inspect = await frame('.photo-inspect-figure');
    expect(inspect.ringWidth).toBe(true);
    expect(inspect.border).toBeGreaterThanOrEqual(3);
  });

  test('keeps clear side_view photo suggestions advisory until the banker types every count', async ({ page }) => {
    test.skip(!existsSync(SIDE_PHOTO), `Missing side-view photo: ${SIDE_PHOTO}`);
    const { player } = await startTable(page, 'Photo explicit counts');
    const expectBlank = async () => {
      for (const index of [1, 2, 3]) {
        await expect(page.getByTestId(`photo-line-count-${index}`)).toHaveValue('');
        await expect(page.getByTestId(`photo-line-total-${index}`)).toHaveText('—');
      }
      await expect(page.locator('[data-testid^="photo-line-confirm-count-"]')).toHaveCount(0);
      await expect(page.getByTestId('photo-review')).toBeDisabled();
    };
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-input-upload').setInputFiles(SIDE_PHOTO);
    await expect(page.locator('.chip-line')).toHaveCount(3);
    await expectBlank();
    for (const [index, suggestion] of [[1, 4], [2, 15], [3, 20]] as const) {
      await expect(page.getByTestId(`photo-line-verification-${index}`)).toContainText(`Photo suggestion: ${suggestion} chips · check the photo and enter the count`);
      await expect(page.getByTestId(`stack-badge-${index}`)).toHaveAttribute('aria-label', new RegExp(`^Jump to Stack ${index}, .+, photo suggestion ${suggestion} chips, enter the chip count`));
      await expect(page.getByTestId(`photo-line-${index}`).getByRole('button', { name: /^Add one chip/ })).toBeDisabled();
    }
    await expect(page.getByTestId('photo-unverified-count')).toHaveCount(0);
    for (const index of [1, 2, 3]) await page.getByTestId(`photo-line-denomination-${index}`).fill('1');
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 3 stacks');
    await page.getByTestId('photo-line-count-1').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowUp');
    await expect(page.getByTestId('photo-confirm-step')).toHaveCount(0);
    await page.getByTestId('stack-badge-2').click();
    await expect(page.getByTestId('photo-line-count-2')).toBeFocused();
    await page.getByTestId('photo-mode-color').click();
    await page.getByTestId('photo-line-denomination-1').fill('2');
    await page.getByTestId('photo-completeness').check();
    await expectBlank();
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (0 of 3 stacks)');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await page.getByTestId('photo-mode-stack').click();
    await page.getByTestId('photo-add-missed').click();
    await expect(page.getByTestId('photo-line-count-4')).toHaveValue('');
    await expect(page.getByTestId('photo-line-source-4')).toHaveText('Added by hand');
    await page.getByTestId('photo-line-remove-4').click();
    await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.reload();
    await workspaceReady(page);
    expect((await current(page)).entries).toEqual([]);
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await page.getByTestId('photo-input-upload').setInputFiles(SIDE_PHOTO);
    await expect(page.locator('.chip-line')).toHaveCount(3);
    await expectBlank();
    for (const index of [1, 2, 3]) await page.getByTestId(`photo-line-denomination-${index}`).fill('1');
    await page.getByTestId('photo-completeness').check();
    await typeInput(page.getByTestId('photo-line-count-1'), '4');
    await typeInput(page.getByTestId('photo-line-count-2'), '15');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect(page.getByTestId('photo-total')).toContainText('Subtotal (2 of 3 stacks)');
    await expect(page.getByTestId('photo-total')).toContainText('$19.00');
    await typeInput(page.getByTestId('photo-line-count-3'), '20');
    await expect(page.getByTestId('photo-line-verification-2')).toContainText('Count entered: 15 chips (photo suggestion: 15)');
    await expect(page.getByTestId('stack-badge-2')).toHaveAttribute('aria-label', /entered 15 chips \(photo suggestion 15\)/);
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await page.getByTestId('photo-back').click();
    await expect(page.getByTestId('photo-line-count-2')).toHaveValue('15');
    await typeInput(page.getByTestId('photo-line-count-1'), '6');
    await expect(page.getByTestId('photo-line-verification-1')).toContainText('Edited to 6 chips (photo suggestion: 4)');
    await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-label', /edited to 6 chips \(photo suggestion 4\)/);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('6 × $1.00');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.filter(entry => entry.kind === 'cash_out').map(entry => entry.amount_minor)).toEqual(['4100']);
  });

  test('keeps an undecidable stack boundary out of the payout until the count is entered', async ({ page }) => {
    const { player } = await startTable(page, 'Photo ambiguous boundary');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachAmbiguousStackPhoto(page);
    await expect(page.locator('.chip-line')).toHaveCount(1);
    const count = page.getByTestId('photo-line-count-1');
    await expect(count).toHaveValue('');
    await expect(page.getByTestId('photo-line-count-state-1')).toHaveText('Count required');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect(page.getByTestId('photo-count-error')).toContainText('Undecidable stack boundary');
    await count.fill('10');
    await expect(page.getByTestId('photo-line-1')).toContainText('Undecidable boundary reconciled');
    await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-label', /edited to 10 chips/);
    await expect(page.getByTestId('photo-completeness-help')).toContainText('10 chips entered for Stack 1. Check the photo for a missed second stack.');
    await page.getByTestId('photo-inspect-open').click();
    await page.getByTestId('inspect-badge-1').click();
    await expect(page.getByTestId('photo-inspect-selection')).toContainText('entered 10 chips');
    await expect(page.getByTestId('photo-inspect-selection')).not.toContainText('enter the chip count');
    await page.getByTestId('photo-inspect-close').click();
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await expect(page.getByTestId('photo-line-total-1')).toContainText('50');
    await expect(page.getByTestId('photo-total')).toContainText('50');
    await page.getByTestId('photo-completeness').check();
    await expect(page.getByTestId('photo-review')).toBeEnabled();
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.getByTestId('photo-confirm-step')).toContainText('50');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.filter(entry => entry.kind === 'cash_out').map(entry => entry.amount_minor)).toEqual(['5000']);
  });

  test.describe('photo chunk loading', () => {
    test.use({ serviceWorkers: 'block' });

    test('keeps the cash-out sheet modal while the photo chunk loads', async ({ page }) => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/PhotoCashout-*.js', async route => { await gate; await route.continue(); });
      try {
        const { player } = await startTable(page, 'Photo lazy guard');
        await openMoney(page, player.id, 'Cash out');
        await page.getByTestId('photo-cashout-open').click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expect(page.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
        await expect(page.getByRole('dialog').getByRole('heading', { level: 2 })).toHaveText(`Cash out · ${player.display_name}`);
        await expect(page.getByText('Loading photo cash-out…')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Close sheet' })).toBeVisible();
        expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        release();
        await openMoney(page, player.id, 'Cash out');
        await page.getByTestId('photo-cashout-open').click();
        await expect(page.getByTestId('photo-input-upload')).toBeVisible();
        await expect.poll(() => page.evaluate(() => Boolean((document.querySelector('.app-background') as HTMLElement | null)?.inert))).toBe(true);
        await page.setViewportSize({ width: 320, height: 568 });
        for (let index = 0; index < 6; index++) {
          await page.keyboard.press('Tab');
          expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.sheet'))), `tab ${index}`).toBe(true);
          expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
        }
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => Boolean((document.querySelector('.app-background') as HTMLElement | null)?.inert))).toBe(false);
      } finally {
        release();
        await page.unroute('**/PhotoCashout-*.js');
      }
    });
  });

  test('ties every rail tag, outline, jump button and row together', async ({ page }) => {
    const { player } = await startTable(page, 'Photo association');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('[data-testid^="stack-tag-"]')).toHaveCount(2);
    const tagging = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--tag-fill)';
      document.querySelector('.photo-cashout')!.append(probe);
      const fill = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        fill,
        tags: [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(element => ({ text: (element.textContent ?? '').trim(), background: getComputedStyle(element).backgroundColor })),
        rows: [...document.querySelectorAll('.chip-line .stack-index.has-marker')].map(element => (element.textContent ?? '').trim()),
      };
    });
    expect(tagging.tags.map(tag => tag.background)).toEqual([tagging.fill, tagging.fill]);
    expect(tagging.tags.map(tag => tag.text)).toEqual(['#1', '#2']);
    expect(tagging.rows).toEqual(['1', '2']);
    await expect(page.getByTestId('stack-tag-2')).toHaveJSProperty('tagName', 'SPAN');
    await page.getByTestId('stack-badge-2').click();
    await expect(page.getByTestId('stack-tag-2')).toHaveClass(/is-selected/);
    await expect(page.getByTestId('stack-badge-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('stack-tag-2')).toHaveClass(/is-selected/);
    await expect(page.locator('.photo-stage .stack-box.is-selected')).toHaveCount(1);
    await page.getByTestId('photo-line-count-1').focus();
    await expect(page.getByTestId('stack-tag-1')).toHaveClass(/is-selected/);
    await expect(page.locator('.photo-stage .stack-box.is-selected')).toHaveCount(1);
    await page.getByTestId('photo-inspect-open').click();
    await expect(page.getByTestId('inspect-tag-2')).toBeVisible();
    await expect(page.getByTestId('inspect-tag-2')).toHaveJSProperty('tagName', 'SPAN');
    const inspectBadge = await page.getByTestId('inspect-badge-2').boundingBox();
    expect(Math.min(inspectBadge!.width, inspectBadge!.height)).toBeGreaterThanOrEqual(44);
    expect(await page.getByTestId('inspect-badge-2').evaluate(element => Boolean(element.closest('.photo-inspect-scroll')))).toBe(false);
    await page.getByTestId('inspect-badge-2').click();
    await expect(page.getByTestId('inspect-tag-2')).toHaveClass(/is-selected/);
    await expect(page.getByTestId('inspect-badge-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('photo-inspect-selection')).toContainText('Stack 2');
    await expect(page.locator('.photo-inspect .stack-box.is-selected')).toHaveCount(1);
    await page.getByTestId('photo-inspect-zoom').click();
    await expect(page.locator('.photo-inspect .stack-box.is-selected')).toHaveCount(1);
    await expect(page.getByTestId('inspect-badge-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('inspect-tag-2')).toHaveClass(/is-selected/);
    await page.getByTestId('inspect-badge-1').focus();
    await expect(page.getByTestId('photo-inspect-selection')).toContainText('Stack 1');
    await expect(page.getByTestId('inspect-tag-1')).toHaveClass(/is-selected/);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(page.locator('[data-testid^="inspect-badge-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="inspect-tag-"]')).toHaveCount(0);
    await expect(page.locator('.photo-inspect .stack-box')).toHaveCount(0);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(page.locator('[data-testid^="inspect-badge-"]')).toHaveCount(2);
    await expect(page.locator('[data-testid^="inspect-tag-"]')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('photo-inspect')).toHaveCount(0);
    await expect(page.getByTestId('photo-inspect-open')).toBeFocused();
  });

  test('keeps every inspector target at least 44px, unclipped and outside the photo', async ({ page }) => {
    const { player } = await startTable(page, 'Photo inspector targets');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachUncertainStackPhoto(page);
    await page.getByTestId('photo-inspect-open').click();
    const dialog = page.getByTestId('photo-inspect');
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('inspect-badge-1')).toContainText('!');
    for (const [width, height] of [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      const measured = await dialog.evaluate(element => {
        const image = element.querySelector('img.photo-frame')!.getBoundingClientRect();
        const targets = [...element.querySelectorAll<HTMLElement>('button')].filter(button => button.getClientRects().length > 0).map(button => {
          const rect = button.getBoundingClientRect();
          return { id: button.dataset.testid ?? (button.textContent ?? '').trim(), left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
        });
        let imageOverlap = 0;
        for (const target of targets) imageOverlap += Math.max(0, Math.min(target.right, image.right) - Math.max(target.left, image.left)) * Math.max(0, Math.min(target.bottom, image.bottom) - Math.max(target.top, image.top));
        let targetOverlap = 0;
        for (let first = 0; first < targets.length; first++) {
          for (let second = first + 1; second < targets.length; second++) {
            const a = targets[first]!;
            const b = targets[second]!;
            targetOverlap = Math.max(targetOverlap, Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)));
          }
        }
        return { targets, imageOverlap, targetOverlap };
      });
      expect(measured.targets.length, `targets ${width}x${height}`).toBeGreaterThanOrEqual(4);
      for (const target of measured.targets) {
        expect(target.width, `${target.id} width ${width}x${height}`).toBeGreaterThanOrEqual(44);
        expect(target.height, `${target.id} height ${width}x${height}`).toBeGreaterThanOrEqual(44);
      }
      expect(measured.imageOverlap, `photo overlap ${width}x${height}`).toBe(0);
      expect(measured.targetOverlap, `target overlap ${width}x${height}`).toBe(0);
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForTimeout(150);
    await page.getByTestId('photo-inspect-zoom').click();
    await expect(page.getByTestId('photo-inspect-zoom')).toHaveText('Fit to screen');
    const last = page.locator('[data-testid^="inspect-badge-"]').last();
    await expect(last).toBeInViewport();
    const lastBox = await last.boundingBox();
    expect(lastBox!.x).toBeGreaterThanOrEqual(0);
    expect(lastBox!.x + lastBox!.width).toBeLessThanOrEqual(320);
    await last.click();
    await expect(last).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('photo-inspect-selection')).toContainText('Stack');
    await expect(page.locator('.photo-inspect .stack-box.is-selected')).toHaveCount(1);
  });

  test('keeps the numbered rail tags decorative and clear of the photo', async ({ page }) => {
    const { player } = await startTable(page, 'Photo rail markers');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    for (const [width, height] of [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      const tags = await page.evaluate(() => {
        const image = document.querySelector('.photo-stage img.photo-frame')!.getBoundingClientRect();
        return [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(element => {
          const rect = element.getBoundingClientRect();
          return { tag: element.tagName, hidden: element.getAttribute('aria-hidden'), height: rect.height, overflow: Math.max(0, Math.min(rect.right, image.right) - Math.max(rect.left, image.left)) * Math.max(0, Math.min(rect.bottom, image.bottom) - Math.max(rect.top, image.top)) };
        });
      });
      expect(tags.length, `tags ${width}x${height}`).toBe(2);
      for (const tag of tags) {
        expect(tag.tag, `tag element ${width}x${height}`).toBe('SPAN');
        expect(tag.hidden, `tag hidden ${width}x${height}`).toBe('true');
        expect(tag.height, `tag height ${width}x${height}`).toBeLessThanOrEqual(24);
        expect(tag.overflow, `tag overlap ${width}x${height}`).toBe(0);
      }
    }
    await page.setViewportSize({ width: 393, height: 852 });
    await page.waitForTimeout(150);
    await page.getByTestId('photo-inspect-open').click();
    await expect(page.getByTestId('inspect-tag-1')).toHaveCount(1);
    await expect(page.getByTestId('inspect-badge-1')).toBeVisible();
    await page.getByTestId('photo-inspect-markers').click();
    await expect(page.locator('[data-testid^="inspect-tag-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="inspect-badge-"]')).toHaveCount(0);
    await expect(page.locator('.photo-inspect .stack-box')).toHaveCount(0);
    await page.getByTestId('photo-inspect-markers').click();
    await expect(page.locator('[data-testid^="inspect-tag-"]')).toHaveCount(2);
    await expect(page.locator('[data-testid^="inspect-badge-"]')).toHaveCount(2);
  });

  test('fits the whole photo and its rail inside the inspector at every viewport', async ({ page }) => {
    const { player } = await startTable(page, 'Photo inspector fit');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachUncertainStackPhoto(page);
    await page.getByTestId('photo-inspect-open').click();
    const dialog = page.getByTestId('photo-inspect');
    await expect(dialog).toBeVisible();
    const measure = (label: string) => dialog.evaluate((element, tag) => {
      const scroll = element.querySelector('.photo-inspect-scroll') as HTMLElement;
      const bounds = scroll.getBoundingClientRect();
      const image = element.querySelector('img.photo-frame')!.getBoundingClientRect();
      const stage = element.querySelector('.photo-inspect-stage')!.getBoundingClientRect();
      const rail = element.querySelector('.stack-tag-rail')?.getBoundingClientRect() ?? null;
      const fits = (rect: DOMRect) => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
      return {
        label: tag,
        scrollWidth: scroll.scrollWidth,
        clientWidth: scroll.clientWidth,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
        imageFits: fits(image),
        stageFits: fits(stage),
        railFits: !rail || fits(rail),
      };
    }, label);
    const assertFit = async (label: string) => {
      const result = await measure(label);
      expect(result.scrollWidth, `${result.label} width`).toBeLessThanOrEqual(result.clientWidth + 1);
      expect(result.scrollHeight, `${result.label} height`).toBeLessThanOrEqual(result.clientHeight + 1);
      expect(result.imageFits, `${result.label} image`).toBe(true);
      expect(result.stageFits, `${result.label} stage`).toBe(true);
      expect(result.railFits, `${result.label} rail`).toBe(true);
    };
    for (const [width, height] of [[568, 320], [320, 568], [393, 852], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(250);
      await assertFit(`${width}x${height} fresh`);
      await page.getByTestId('inspect-badge-2').click();
      await page.waitForTimeout(150);
      await assertFit(`${width}x${height} selected`);
      await page.getByTestId('photo-inspect-zoom').click();
      await expect(page.getByTestId('photo-inspect-zoom')).toHaveText('Fit to screen');
      await page.getByTestId('photo-inspect-zoom').click();
      await expect(page.getByTestId('photo-inspect-zoom')).toHaveText('Zoom 2×');
      await page.waitForTimeout(200);
      await assertFit(`${width}x${height} fit again`);
      await page.getByTestId('photo-inspect-markers').click();
      await page.waitForTimeout(200);
      await assertFit(`${width}x${height} raw`);
      await page.getByTestId('photo-inspect-markers').click();
      await page.waitForTimeout(200);
      await assertFit(`${width}x${height} markers`);
    }
  });

  test('keeps an unseparated region out of the by-color total and review', async ({ page }) => {
    const { player } = await startTable(page, 'Photo unsupported silhouette');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachAmbiguousStackPhoto(page);
    await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await page.getByTestId('photo-mode-color').click();
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await expect(page.getByTestId('photo-line-total-1')).toContainText('—');
    await expect(page.getByTestId('photo-total')).toContainText('—');
    await expect(page.getByTestId('photo-review')).toBeDisabled();
    await expect(page.getByTestId('photo-count-error')).toContainText('Undecidable stack boundary');
    await page.getByTestId('photo-line-count-1').fill('10');
    await expect(page.getByTestId('photo-line-total-1')).toContainText('50');
    await expect(page.getByTestId('photo-total')).toContainText('50');
  });

  test('opens the Activity correction on the first tap right after a photo cash-out', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo first tap correction');
    await seatOverflowingTable(page);
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$60.00');
    const row = page.locator('[data-testid^="entry-"]').first();
    const entryId = (await row.getAttribute('data-testid'))!.replace('entry-', '');
    await row.evaluate(element => element.scrollIntoView({ block: 'start' }));
    const scrolled = await page.evaluate(() => window.scrollY);
    expect(scrolled).toBeGreaterThan(0);
    await page.evaluate(() => new Promise<void>(resolve => {
      let frames = 0;
      const tick = () => { frames += 1; if (frames >= 24) resolve(); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }));
    expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
    await row.getByRole('button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').locator('input.amount-input').fill('61');
    await page.getByRole('button', { name: 'Save correction', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const state = await current(page);
    const voided = state.entries.filter(entry => entry.voids_entry_id === entryId);
    expect(voided).toHaveLength(1);
    expect(voided[0]!.amount_minor).toBe('6000');
    expect(state.entries.filter(entry => entry.kind === 'cash_out' && entry.voids_entry_id === null && entry.amount_minor === '6100')).toHaveLength(1);
    expect(state.entries.filter(entry => entry.kind === 'cash_out' && entry.voids_entry_id === null && entry.amount_minor === '6000')).toHaveLength(1);
    expect(state.entries.filter(entry => entry.player_id !== player.id)).toHaveLength(0);
    expect(state.players.find(entry => entry.id === player.id)!.cashed_out_minor).toBe('6100');
    const untouched = state.players.find(entry => entry.id === other.id)!;
    expect(untouched.cashed_out_minor).toBe('0');
    expect(untouched.balance_minor).toBe('0');
  });

  test('opens the Activity correction on the first tap after a rapid photo sheet reopen', async ({ page }) => {
    const { player, other } = await startTable(page, 'Photo rapid correction');
    await seatOverflowingTable(page);
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$60.00');
    const row = page.locator('[data-testid^="entry-"]').first();
    await openMoney(page, other.id, 'Buy-in');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await row.evaluate(element => element.scrollIntoView({ block: 'start' }));
    const scrolled = await page.evaluate(() => window.scrollY);
    expect(scrolled).toBeGreaterThan(0);
    await page.evaluate(() => new Promise<void>(resolve => {
      let frames = 0;
      const tick = () => { frames += 1; if (frames >= 24) resolve(); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    }));
    expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
    await row.getByRole('button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('dialog').locator('input.amount-input')).toHaveValue('60.00');
    const state = await current(page);
    expect(state.entries.filter(entry => entry.player_id === other.id && entry.kind === 'cash_out')).toHaveLength(0);
  });

  phoneViewportTest('returns to the table without a scroll jump after saving and correcting a cash-out', async ({ page }, info) => {
    const { player } = await startTable(page, 'Photo scroll restore');
    if (!info.project.name.includes('desktop')) expect(page.viewportSize()).toEqual({ width: 393, height: 852 });
    const tableClean = async (label: string) => {
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.scrollY), `${label} scrollY`).toBe(0);
      expect(await page.evaluate(() => document.querySelector('.totals')!.getBoundingClientRect().top), `${label} totals top`).toBeGreaterThanOrEqual(0);
    };
    const payOuts = async () => (await current(page)).entries.filter(entry => entry.kind === 'payment_out' && entry.player_id === player.id);
    const payOutsBefore = (await payOuts()).length;
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('money-amount').fill('40');
    const submit = page.getByTestId('money-submit');
    await expect(submit).toContainText('Record $40.00 cash-out');
    await expect(submit).toContainText(player.display_name);
    await submit.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$40.00');
    await tableClean('after save');
    let state = await current(page);
    const cashOut = state.entries.filter(entry => entry.kind === 'cash_out' && entry.player_id === player.id);
    expect(cashOut).toHaveLength(1);
    expect(cashOut[0]!.amount_minor).toBe('4000');
    const entryId = cashOut[0]!.id;
    const row = page.getByTestId(`entry-${entryId}`).getByRole('button');
    await expect(row).toBeInViewport({ ratio: 1 });
    await row.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const amount = dialog.locator('input.amount-input');
    await expect(amount).toHaveValue('40.00');
    await amount.fill('41');
    await dialog.getByRole('button', { name: 'Save correction', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await tableClean('after correction');
    state = await current(page);
    expect(state.entries.find(entry => entry.id === entryId)?.amount_minor).toBe('4000');
    expect(state.entries.filter(entry => entry.voids_entry_id === entryId)).toHaveLength(1);
    expect(state.entries.filter(entry => entry.kind === 'cash_out' && entry.player_id === player.id && entry.voids_entry_id === null && entry.amount_minor === '4100')).toHaveLength(1);
    expect((await payOuts()).length).toBe(payOutsBefore);
  });

  test('settles a delayed post-close keyboard scroll shift back to the saved table position', async ({ page }) => {
    const { player } = await startTable(page, 'Photo keyboard settle');
    await seatOverflowingTable(page);
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await page.evaluate(() => {
      const poll = () => {
        if (document.querySelector('[role="dialog"]')) { requestAnimationFrame(poll); return; }
        window.setTimeout(() => window.scrollTo(0, 52), 120);
      };
      requestAnimationFrame(poll);
    });
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$60.00');
    await expect.poll(() => page.evaluate(id => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || active === document.body || active === document.documentElement) return false;
      if (!active.closest('.app-background')) return false;
      return active.matches(`[data-testid="player-${id}"]`) || Boolean(active.closest('.notice')) || active.tagName === 'MAIN';
    }, player.id)).toBe(true);
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => document.querySelector('.totals')!.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
  });

  test('keeps the table position across a sheet-to-sheet photo cash-out transition', async ({ page }) => {
    const { player } = await startTable(page, 'Photo sheet session scroll');
    await seatOverflowingTable(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await openMoney(page, player.id, 'Cash out');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 52));
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$60.00');
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => document.querySelector('.totals')!.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
  });

  test('warns that photo counts are estimates before any count on every viewport', async ({ page }) => {
    const { player } = await startTable(page, 'Photo estimate warning');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    for (const [width, height] of [[320, 568], [393, 852], [568, 320], [1440, 1000]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(150);
      const note = page.getByTestId('photo-estimate-note');
      await expect(note, `note ${width}x${height}`).toBeVisible();
      const beforeRows = await page.evaluate(() => {
        const noteElement = document.querySelector('[data-testid="photo-estimate-note"]');
        const row = document.querySelector('[data-testid="photo-line-1"]');
        return Boolean(noteElement && row && (noteElement.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING));
      });
      expect(beforeRows, `order ${width}x${height}`).toBe(true);
      const overlap = await page.evaluate(() => {
        const image = document.querySelector('.photo-stage img.photo-frame')!.getBoundingClientRect();
        return [...document.querySelectorAll('[data-testid^="stack-tag-"]')].reduce((total, element) => {
          const rect = element.getBoundingClientRect();
          return total + Math.max(0, Math.min(rect.right, image.right) - Math.max(rect.left, image.left)) * Math.max(0, Math.min(rect.bottom, image.bottom) - Math.max(rect.top, image.top));
        }, 0);
      });
      expect(overlap, `overlap ${width}x${height}`).toBe(0);
    }
  });

  test('rejects future and before-start Entry times inline on manual and photo cash-outs and saves a valid earlier time', async ({ page }) => {
    const { player, other } = await startTable(page, 'Entry time bounds');
    await openMoney(page, other.id, 'Buy-in');
    await page.getByTestId('money-amount').fill('20');
    await page.getByText('Record an earlier time or note', { exact: true }).click();
    const local = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19);
    await typeInput(page.getByTestId('money-time'), local(Date.now() - 10 * 60 * 1000));
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).session.started_at).toBeTruthy();
    const state = await current(page);
    const started = Date.parse(state.session.started_at!);
    const future = local(Date.now() + 60 * 60 * 1000);
    const beforeStart = local(started - 60 * 60 * 1000);
    let at = Math.floor((started + 5 * 60 * 1000) / 1000) * 1000;
    if (new Date(at).getUTCSeconds() === 0) at += 1000;
    const earlier = local(at);
    const earlierIso = new Date(at).toISOString();
    const entriesBefore = state.entries.length;
    const expectBlocked = async (field: string, error: string, submit: string, text: RegExp) => {
      await expect(page.getByTestId(error)).toHaveText(text);
      await expect(page.getByTestId(error)).toHaveAttribute('role', 'alert');
      await expect(page.getByTestId(field)).toHaveAttribute('aria-invalid', 'true');
      await page.getByTestId(submit).click();
      await expect(page.getByTestId(field)).toBeFocused();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.getByText('Not saved yet')).toHaveCount(0);
      expect((await current(page)).entries).toHaveLength(entriesBefore);
    };
    await openMoney(page, other.id, 'Cash out');
    await page.getByTestId('money-amount').fill('12.50');
    await page.getByText('Record an earlier time or note', { exact: true }).click();
    const moneyBounds = await page.getByTestId('money-time').evaluate(element => ({ min: (element as HTMLInputElement).min, max: (element as HTMLInputElement).max }));
    expect(moneyBounds.min).toBe(local(Math.ceil(started / 1000) * 1000));
    expect(moneyBounds.max > local(Date.now())).toBe(true);
    await typeInput(page.getByTestId('money-time'), future);
    await expectBlocked('money-time', 'money-time-error', 'money-submit', /cannot be in the future/);
    await typeInput(page.getByTestId('money-time'), beforeStart);
    await expectBlocked('money-time', 'money-time-error', 'money-submit', /after the session started/);
    await typeInput(page.getByTestId('money-time'), earlier);
    await expect(page.getByTestId('money-time-error')).toHaveCount(0);
    await expect(page.getByTestId('money-time')).not.toHaveAttribute('aria-invalid', 'true');
    await page.getByTestId('money-submit').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.find(entry => entry.kind === 'cash_out' && entry.player_id === other.id)?.occurred_at).toBe(earlierIso);
    await expect(page.getByText('Not saved yet')).toHaveCount(0);
    const afterManual = (await current(page)).entries.length;
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    const photoBounds = await page.getByTestId('photo-time').evaluate(element => ({ min: (element as HTMLInputElement).min, max: (element as HTMLInputElement).max }));
    expect(photoBounds.min).toBe(local(Math.ceil(started / 1000) * 1000));
    expect(photoBounds.max > local(Date.now())).toBe(true);
    await typeInput(page.getByTestId('photo-time'), future);
    await expect(page.getByTestId('photo-time-error')).toHaveText(/cannot be in the future/);
    await expect(page.getByTestId('photo-time')).toHaveAttribute('aria-invalid', 'true');
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByTestId('photo-time')).toBeFocused();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    await expect(page.getByText('Not saved yet')).toHaveCount(0);
    expect((await current(page)).entries).toHaveLength(afterManual);
    await typeInput(page.getByTestId('photo-time'), beforeStart);
    await expect(page.getByTestId('photo-time-error')).toHaveText(/after the session started/);
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByTestId('photo-time')).toBeFocused();
    await expect(page.getByText('Not saved yet')).toHaveCount(0);
    expect((await current(page)).entries).toHaveLength(afterManual);
    await typeInput(page.getByTestId('photo-time'), earlier);
    await expect(page.getByTestId('photo-time-error')).toHaveCount(0);
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).entries.find(entry => entry.kind === 'cash_out' && entry.player_id === player.id)?.occurred_at).toBe(earlierIso);
    await expect(page.getByText('Not saved yet')).toHaveCount(0);
  });

  test('keeps an untouched Entry time default on the submit clock and an explicitly reselected default on its exact second', async ({ page }) => {
    const { player, other } = await startTable(page, 'Entry time default');
    const parse = (value: string) => Date.parse(`${value.length === 16 ? `${value}:00` : value}Z`);
    const local = (ms: number) => new Date(ms).toISOString().slice(0, 19);
    const latest = async (playerId: string, kind: string) => (await current(page)).entries.filter(entry => entry.kind === kind && entry.player_id === playerId && !entry.voids_entry_id).at(0)?.occurred_at;
    const manual = async (playerId: string, kind: 'Buy-in' | 'Cash out', amount: string, reselect: boolean) => {
      const before = (await current(page)).entries.length;
      await openMoney(page, playerId, kind);
      await page.getByTestId('money-amount').fill(amount);
      await page.getByText('Record an earlier time or note', { exact: true }).click();
      const shown = await page.getByTestId('money-time').inputValue();
      if (reselect) {
        await typeInput(page.getByTestId('money-time'), local(parse(shown) - 1000));
        await typeInput(page.getByTestId('money-time'), local(parse(shown)));
        await expect(page.getByTestId('money-time-error')).toHaveCount(0);
      }
      await page.waitForTimeout(2200);
      await page.getByTestId('money-submit').click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect.poll(async () => (await current(page)).entries.length).toBeGreaterThan(before);
      return parse(shown);
    };
    const untouchedManual = await manual(other.id, 'Buy-in', '20', false);
    const untouchedManualSaved = Date.parse((await latest(other.id, 'buy_in'))!);
    expect(untouchedManualSaved).toBeGreaterThanOrEqual(untouchedManual + 1500);
    const reselectedManual = await manual(player.id, 'Buy-in', '30', true);
    expect(await latest(player.id, 'buy_in')).toBe(new Date(reselectedManual).toISOString());
    const photo = async (playerId: string, reselect: boolean) => {
      await openMoney(page, playerId, 'Cash out');
      await page.getByTestId('photo-cashout-open').click();
      await attachStackPhoto(page);
      await verifyEveryStack(page);
      await page.getByTestId('photo-review').click();
      await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
      await expect(page.getByTestId('photo-time')).toBeVisible();
      await expect(page.getByTestId('photo-note')).toBeVisible();
      const shown = await page.getByTestId('photo-time').inputValue();
      if (reselect) {
        await typeInput(page.getByTestId('photo-time'), local(parse(shown) - 1000));
        await typeInput(page.getByTestId('photo-time'), local(parse(shown)));
        await expect(page.getByTestId('photo-time-error')).toHaveCount(0);
      }
      await page.waitForTimeout(2200);
      await page.getByTestId('photo-confirm').click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect.poll(async () => await latest(playerId, 'cash_out')).toBeTruthy();
      return parse(shown);
    };
    const untouchedPhoto = await photo(other.id, false);
    expect(Date.parse((await latest(other.id, 'cash_out'))!)).toBeGreaterThanOrEqual(untouchedPhoto + 1500);
    const reselectedPhoto = await photo(player.id, true);
    expect(await latest(player.id, 'cash_out')).toBe(new Date(reselectedPhoto).toISOString());
  });

  test('keeps every 320px jump chip and its flag mark clear of Inspect in dark and light', async ({ page }) => {
    const { player } = await startTable(page, 'Photo 320 rail');
    await page.setViewportSize({ width: 320, height: 568 });
    const photos: Array<(page: Page) => Promise<void>> = [attachMixedStackPhoto, attachStackPhoto];
    if (existsSync(SIDE_PHOTO)) photos.push(async target => { await target.getByTestId('photo-input-upload').setInputFiles(SIDE_PHOTO); });
    for (const scheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const attach of photos) {
        await openMoney(page, player.id, 'Cash out');
        await page.getByTestId('photo-cashout-open').click();
        await attach(page);
        await expect(page.getByTestId('stack-badge-1')).toBeVisible();
        await page.waitForTimeout(150);
        const layout = await page.evaluate(() => {
          const inspect = document.querySelector('[data-testid="photo-inspect-open"]')!.getBoundingClientRect();
          const fields = document.querySelector('.photo-fields')!.getBoundingClientRect();
          const chips = [...document.querySelectorAll<HTMLElement>('.stack-jump-bar .stack-badge, .photo-review-caption .flag-jump')].map(element => {
            const rect = element.getBoundingClientRect();
            let clipped = element.scrollWidth > element.clientWidth + 1;
            for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
              const style = getComputedStyle(parent);
              if (style.overflowX === 'visible') continue;
              const box = parent.getBoundingClientRect();
              if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5) clipped = true;
            }
            const overlapX = Math.min(rect.right, inspect.right) - Math.max(rect.left, inspect.left);
            const overlapY = Math.min(rect.bottom, inspect.bottom) - Math.max(rect.top, inspect.top);
            return { text: element.textContent ?? '', clipped, overlap: overlapX > 0 && overlapY > 0, left: rect.left, right: rect.right, fieldsLeft: fields.left, fieldsRight: fields.right };
          });
          return { chips, overflow: document.documentElement.scrollWidth - innerWidth };
        });
        expect(layout.overflow, `${scheme} document overflow`).toBeLessThanOrEqual(0);
        expect(layout.chips.length).toBeGreaterThanOrEqual(2);
        for (const chip of layout.chips) {
          expect(chip.clipped, `${scheme} ${chip.text} clipped`).toBe(false);
          expect(chip.overlap, `${scheme} ${chip.text} overlaps Inspect`).toBe(false);
          expect(chip.left, `${scheme} ${chip.text} left`).toBeGreaterThanOrEqual(chip.fieldsLeft);
          expect(chip.right, `${scheme} ${chip.text} right`).toBeLessThanOrEqual(chip.fieldsRight);
        }
        const flagged = layout.chips.find(chip => chip.text.endsWith('!'));
        if (attach === attachMixedStackPhoto) expect(flagged?.text).toBe('#2 !');
        await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
    }
    expect((await current(page)).entries).toEqual([]);
  });

  test('keeps manual cash-out Tab and Shift+Tab inside the sheet across the details block', async ({ page }) => {
    const { player } = await startTable(page, 'Manual keyboard trap');
    await openMoney(page, player.id, 'Cash out');
    const dialog = page.getByRole('dialog');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    const summary = dialog.getByText('Record an earlier time or note', { exact: true });
    const active = () => page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      return {
        tag: element?.tagName ?? '',
        text: (element?.textContent ?? '').trim(),
        type: (element as HTMLInputElement | null)?.type ?? '',
        inDialog: Boolean(element?.closest('[role="dialog"]')),
      };
    });
    const submitButton = dialog.getByTestId('money-submit');
    const submitLabel = ((await submitButton.textContent()) ?? '').trim();
    await summary.focus();
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press('Tab');
      const state = await active();
      expect(state.tag, `collapsed forward ${step}`).not.toBe('BODY');
      expect(state.inDialog, `collapsed forward ${step}`).toBe(true);
      if (state.text === submitLabel) break;
    }
    await expect(submitButton).toBeFocused();
    await page.keyboard.press('Tab');
    expect((await active()).inDialog).toBe(true);
    expect((await active()).tag).not.toBe('BODY');
    await page.keyboard.press('Shift+Tab');
    await expect(submitButton).toBeFocused();
    await summary.click();
    expect(await dialog.locator('details').evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);
    await summary.focus();
    const reached: string[] = [];
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press('Tab');
      const state = await active();
      expect(state.tag, `expanded forward ${step}`).not.toBe('BODY');
      expect(state.inDialog, `expanded forward ${step}`).toBe(true);
      reached.push(state.type || state.text || state.tag);
    }
    expect(reached).toContain('datetime-local');
    expect(reached).toContain('text');
    await page.keyboard.press('Shift+Tab');
    const back = await active();
    expect(back.inDialog).toBe(true);
    expect(back.tag).not.toBe('BODY');
    await page.getByTestId('money-amount').fill('12.50');
    await submitButton.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$12.50');
  });

  test('restores focus after Escape and keeps the photo sheet keyboard contained', async ({ page }) => {
    const { player } = await startTable(page, 'Sheet focus restore');
    const opener = page.getByTestId(`player-${player.id}`);
    await opener.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => document.activeElement !== document.body && Boolean(document.activeElement?.closest('.app-background')))).toBe(true);
    await openMoney(page, player.id, 'Cash out');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await page.getByTestId('photo-cashout-open').click();
    await expect(page.getByTestId('photo-input-upload')).toBeVisible();
    for (let step = 0; step < 10; step++) {
      await page.keyboard.press(step % 2 ? 'Shift+Tab' : 'Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))), `photo step ${step}`).toBe(true);
      expect(await page.evaluate(() => document.activeElement !== document.body), `body step ${step}`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => document.activeElement !== document.body && document.activeElement !== document.documentElement)).toBe(true);
    const restored = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      return { tag: element?.tagName ?? '', inBackground: Boolean(element?.closest('.app-background')) };
    });
    expect(restored.tag).not.toBe('BODY');
    expect(restored.tag).not.toBe('HTML');
    expect(restored.inBackground).toBe(true);
    await openMoney(page, player.id, 'Cash out');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => document.activeElement !== document.body && document.activeElement !== document.documentElement)).toBe(true);
    const manual = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      return { tag: element?.tagName ?? '', inBackground: Boolean(element?.closest('.app-background')) };
    });
    expect(manual.tag).not.toBe('BODY');
    expect(manual.tag).not.toBe('HTML');
    expect(manual.inBackground).toBe(true);
  });

  test('keeps the table still under a sheet and clear of the status bar after confirm and cancel, restoring an intentional scroll', async ({ page }, info) => {
    const phone = !info.project.name.includes('desktop');
    if (phone) await page.setViewportSize({ width: 393, height: 852 });
    const { player, other } = await startTable(page, 'Status bar shield');
    await page.addStyleTag({ content: ':root { --safe-top: 59px; } .app-shell { min-height: 2400px; }' });
    const titleTop = () => page.evaluate(() => document.querySelector('.app-shell h1')!.getBoundingClientRect().top);
    await page.evaluate(() => window.scrollTo(0, 0));
    const resting = await titleTop();
    expect(resting).toBeGreaterThanOrEqual(59);
    const pushUnderSheet = async () => {
      const before = await titleTop();
      await page.evaluate(() => { window.scrollTo(0, 54); document.scrollingElement!.scrollTop = 54; });
      await page.waitForTimeout(100);
      expect(await titleTop(), 'the table must not move under an open sheet').toBeCloseTo(before, 0);
      const backdrop = await page.locator('.sheet-backdrop').evaluate(element => getComputedStyle(element).backgroundImage);
      expect(backdrop.match(/linear-gradient/g)).toHaveLength(2);
    };
    const settled = async (scrollY: number) => {
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.waitForTimeout(700);
      const state = await page.evaluate(() => {
        const shield = getComputedStyle(document.body, '::before');
        return { scrollY: Math.round(window.scrollY), offsetTop: Math.round(window.visualViewport?.offsetTop ?? 0), lock: document.body.style.position, shield: { position: shield.position, top: shield.top, height: shield.height, zIndex: shield.zIndex, background: shield.backgroundColor } };
      });
      const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(state.scrollY).toBe(scrollY);
      expect(state.offsetTop).toBe(0);
      expect(state.lock).toBe('');
      expect(state.shield).toEqual({ position: 'fixed', top: '0px', height: '59px', zIndex: '30', background });
      expect(await titleTop()).toBeCloseTo(resting - scrollY, 0);
      if (scrollY === 0) expect(await titleTop()).toBeGreaterThanOrEqual(59);
    };

    await openMoney(page, other.id, 'Cash out');
    await typeInput(page.getByTestId('money-amount'), '30');
    await pushUnderSheet();
    await page.getByTestId('money-submit').click();
    await settled(0);

    await page.evaluate(() => window.scrollTo(0, 120));
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(120);
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await verifyEveryStack(page);
    await pushUnderSheet();
    await page.getByTestId('photo-review').click();
    await page.getByTestId('photo-confirm').click();
    await settled(120);
    await expect.poll(async () => (await current(page)).entries.filter(entry => entry.kind === 'cash_out')).toHaveLength(2);

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByRole('button', { name: 'Add player', exact: true }).click();
    await pushUnderSheet();
    await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    await settled(0);

    await page.evaluate(() => window.scrollTo(0, 120));
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(120);
    await openMoney(page, other.id, 'Buy-in');
    await typeInput(page.getByTestId('money-amount'), '15');
    await pushUnderSheet();
    await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
    const discard = page.getByRole('button', { name: /^Discard/ });
    if (await discard.count()) await discard.first().click();
    await settled(120);
    expect((await current(page)).entries.filter(entry => entry.kind === 'buy_in' && entry.player_id === other.id && entry.amount_minor === '1500')).toEqual([]);
  });

  test('separates the pinned desktop column header, keeps Manual cash-out clear and shows full denominations', async ({ page }, info) => {
    test.skip(!info.project.name.includes('desktop'), 'desktop two-column review');
    for (const scheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1440, height: 760 });
      if (scheme === 'dark') {
        const { player } = await startTable(page, 'Desktop header');
        await openMoney(page, player.id, 'Cash out');
        await page.getByTestId('photo-cashout-open').click();
        await attachStackPhoto(page);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByTestId('photo-line-count-1').fill('9');
        await page.getByTestId('photo-line-count-1').blur();
        await page.waitForTimeout(150);
        const top = await page.evaluate(() => {
          const scroller = document.querySelector('.photo-review-lines') as HTMLElement;
          const box = scroller.getBoundingClientRect();
          const card = document.querySelector('.photo-completeness')!.getBoundingClientRect();
          const actions = document.querySelector('.photo-secondary-actions')!.getBoundingClientRect();
          const media = document.querySelector('.photo-review-media')!.getBoundingClientRect();
          return { scrollTop: scroller.scrollTop, atBottom: scroller.dataset.atBottom, cardTop: card.top, cardBottom: card.bottom, top: box.top, bottom: box.bottom, actionsTop: actions.top, actionsBottom: actions.bottom, actionsRight: actions.right, mediaBottom: media.bottom, linesLeft: box.left };
        });
        expect(top.scrollTop).toBe(0);
        expect(top.atBottom, 'checklist needs no fade at rest').toBe('true');
        expect(top.cardTop).toBeGreaterThanOrEqual(top.top);
        expect(top.cardBottom, 'checklist whole at scrollTop 0').toBeLessThanOrEqual(top.bottom);
        expect(top.actionsTop, 'actions sit under the photo column').toBeGreaterThanOrEqual(top.mediaBottom - 0.5);
        expect(top.actionsRight, 'actions stay in the photo column').toBeLessThanOrEqual(top.linesLeft);
        expect(top.bottom, 'rows use the full column height').toBeGreaterThanOrEqual(top.actionsBottom - 1);
        await page.setViewportSize({ width: 1440, height: 760 });
        await page.waitForTimeout(150);
        await page.getByTestId('photo-add-missed').click();
        await page.getByTestId('photo-add-missed').click();
        await page.getByTestId('photo-line-denomination-1').fill('92233720368547758');
        await page.getByTestId('photo-line-denomination-1').blur();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
      const lines = page.locator('.photo-review-lines');
      await lines.evaluate(element => {
        element.scrollTop = 0;
        const head = element.querySelector('.chip-lines-head')!.getBoundingClientRect();
        const row = element.querySelector('[data-testid="photo-line-1"]')!.getBoundingClientRect();
        element.scrollTop = row.top - head.bottom + 20;
      });
      await expect(lines).toHaveAttribute('data-scrolled', 'true');
      await expect(lines).toHaveAttribute('data-head-stuck', 'true');
      const header = await page.evaluate(() => {
        const head = document.querySelector('.photo-review-lines > .chip-lines-head') as HTMLElement;
        const scroller = head.parentElement!;
        const probe = document.createElement('span');
        probe.style.color = 'var(--line-strong)';
        document.body.append(probe);
        const strong = getComputedStyle(probe).color;
        probe.remove();
        const headRect = head.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        const row = document.querySelector('[data-testid="photo-line-1"]')!.getBoundingClientRect();
        const cards = scroller.querySelector('.chip-lines')!.getBoundingClientRect();
        const veil = getComputedStyle(head, '::after');
        return { veil: { opacity: veil.opacity, image: veil.backgroundImage, height: parseFloat(veil.height) }, headLeft: headRect.left, headRight: headRect.right, cardsLeft: cards.left, cardsRight: cards.right, shadow: getComputedStyle(head).boxShadow, strong, background: getComputedStyle(head).backgroundColor, mask: getComputedStyle(scroller).webkitMaskImage || getComputedStyle(scroller).maskImage, headTop: headRect.top, headBottom: headRect.bottom, scrollerTop: scrollerRect.top, rowTop: row.top };
      });
      expect(header.shadow, `${scheme} divider`).toContain(`${header.strong} 0px 1px 0px 0px`);
      expect(header.veil.opacity, `${scheme} soft edge under the divider`).toBe('1');
      expect(header.veil.image.match(/linear-gradient/g), `${scheme} shadow and veil layers`).toHaveLength(2);
      expect(header.veil.height).toBeGreaterThanOrEqual(8);
      expect(Math.abs(header.headLeft - header.cardsLeft), `${scheme} divider starts at the cards`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(header.headRight - header.cardsRight), `${scheme} divider ends at the cards`).toBeLessThanOrEqual(0.5);
      expect(header.background, `${scheme} opaque header`).not.toMatch(/rgba\(.*, 0\)|transparent/);
      expect(header.headTop).toBeGreaterThanOrEqual(header.scrollerTop - 0.5);
      expect(header.rowTop, `${scheme} row scrolls under the header`).toBeLessThan(header.headBottom);
      expect(header.mask, `${scheme} header text is not faded`).not.toMatch(/^linear-gradient\((to bottom, )?(transparent|rgba\(0, 0, 0, 0\))/);

      const manual = await page.evaluate(() => {
        const button = document.querySelector('[data-testid="photo-manual-back"]') as HTMLElement;
        const rect = button.getBoundingClientRect();
        const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
        const scroller = document.querySelector('.photo-review-lines')!;
        const media = document.querySelector('.photo-review-media')!.getBoundingClientRect();
        let masked = false;
        for (let element: HTMLElement | null = button; element; element = element.parentElement) {
          const style = getComputedStyle(element);
          if ((style.webkitMaskImage || style.maskImage || 'none') !== 'none' || Number(style.opacity) < 1) masked = true;
        }
        return { inLines: scroller.contains(button), masked, hit: document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === button, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, footerTop: footer.top, mediaBottom: media.bottom, linesLeft: scroller.getBoundingClientRect().left };
      });
      expect(manual.inLines, `${scheme} manual sits outside the scrolling rows`).toBe(false);
      expect(manual.masked, `${scheme} manual is never faded`).toBe(false);
      expect(manual.hit, `${scheme} manual is on top`).toBe(true);
      expect(manual.bottom).toBeLessThanOrEqual(manual.footerTop);
      expect(manual.top, `${scheme} manual sits below the photo`).toBeGreaterThanOrEqual(manual.mediaBottom - 0.5);
      expect(manual.right, `${scheme} manual stays in the photo column`).toBeLessThanOrEqual(manual.linesLeft);
      const end = await lines.evaluate(element => {
        element.scrollTop = element.scrollHeight;
        const last = [...element.children].filter(child => child.getClientRects().length > 0 && !child.classList.contains('chip-lines-head')).at(-1)!.getBoundingClientRect();
        return { gap: element.getBoundingClientRect().bottom - last.bottom, atBottom: element.scrollTop + element.clientHeight >= element.scrollHeight - 2 };
      });
      expect(end.atBottom).toBe(true);
      expect(end.gap, `${scheme} no dead space at max scroll`).toBeLessThanOrEqual(16);
      await expect(page.getByTestId('photo-manual-back')).toBeInViewport({ ratio: 1 });
      await expect(page.locator('.photo-review-media .photo-stage-image')).toBeInViewport();
    }

    for (const value of ['25.00', '1000.00', '25000.00', '100000.00', '2500000.00', '92233720368547758']) {
      const input = page.getByTestId('photo-line-denomination-1');
      await input.fill(value);
      await input.blur();
      const size = await input.evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth, left: element.scrollLeft }));
      expect(size.scroll, `denomination ${value} fits`).toBeLessThanOrEqual(size.client);
      expect(size.left).toBe(0);
    }
    const aligned = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const value = rect('.photo-review-lines .chip-lines-head-value');
      const count = rect('.photo-review-lines .chip-lines-head-count');
      const total = rect('.photo-review-lines .chip-lines-head-total');
      const label = document.createRange();
      label.selectNodeContents(document.querySelector('.photo-review-lines .chip-lines-head-value')!);
      return { valueText: label.getBoundingClientRect().left, input: rect('[data-testid="photo-line-denomination-1"]').left, count: count.left + count.width / 2, stepper: rect('[data-testid="photo-line-1"] .count-stepper').left + rect('[data-testid="photo-line-1"] .count-stepper').width / 2, total: total.right, lineTotal: rect('[data-testid="photo-line-total-1"]').right, valueWidth: value.width };
    });
    expect(Math.abs(aligned.valueText - aligned.input)).toBeLessThanOrEqual(8);
    expect(Math.abs(aligned.count - aligned.stepper)).toBeLessThanOrEqual(2);
    expect(Math.abs(aligned.total - aligned.lineTotal)).toBeLessThanOrEqual(2);
  });

  test('pins the phone column header above scrolled rows and ends the review right above the footer', async ({ page }, info) => {
    test.skip(info.project.name.includes('desktop'), 'phone single-column review');
    await page.setViewportSize({ width: 402, height: 874 });
    const { player } = await startTable(page, 'Phone header');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-add-missed').click();
    await page.getByTestId('photo-add-missed').click();
    await page.getByTestId('photo-add-missed').blur();
    const fields = page.locator('.photo-fields.photo-review');
    await fields.evaluate(element => {
      element.scrollTop = 0;
      const head = element.querySelector('.chip-lines-head')!.getBoundingClientRect();
      element.scrollTop = head.top - element.getBoundingClientRect().top + 40;
    });
    await expect(fields).toHaveAttribute('data-head-stuck', 'true');
    for (const scheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const pinned = await fields.evaluate(element => {
        const head = element.querySelector('.chip-lines-head') as HTMLElement;
        const box = element.getBoundingClientRect();
        const rect = head.getBoundingClientRect();
        const cards = element.querySelector('.chip-lines')!.getBoundingClientRect();
        const row = element.querySelector('[data-testid="photo-line-1"]')!.getBoundingClientRect();
        const labels = [...head.children].map(label => { const r = label.getBoundingClientRect(); return head.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); });
        const style = getComputedStyle(head);
        const veil = getComputedStyle(head, '::after');
        const mask = getComputedStyle(element).webkitMaskImage || getComputedStyle(element).maskImage;
        return { top: rect.top, scrollerTop: box.top + element.clientTop, left: rect.left, right: rect.right, cardsLeft: cards.left, cardsRight: cards.right, rowTop: row.top, bottom: rect.bottom, labels, background: style.backgroundColor, shadow: style.boxShadow, veil: veil.opacity, mask };
      });
      expect(Math.abs(pinned.top - pinned.scrollerTop), `${scheme} header pinned flush`).toBeLessThanOrEqual(0.5);
      expect(pinned.rowTop, `${scheme} row 1 slides under the header`).toBeLessThan(pinned.bottom);
      expect(pinned.labels, `${scheme} labels readable`).toEqual([true, true, true]);
      expect(pinned.background).not.toMatch(/rgba\(.*, 0\)|transparent/);
      expect(pinned.shadow, `${scheme} divider`).toMatch(/0px 1px 0px 0px/);
      expect(pinned.veil).toBe('1');
      expect(pinned.mask, `${scheme} header is not faded`).not.toMatch(/^linear-gradient\((to bottom, )?(transparent|rgba\(0, 0, 0, 0\))/);
      expect(Math.abs(pinned.left - pinned.cardsLeft)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(pinned.right - pinned.cardsRight)).toBeLessThanOrEqual(0.5);
    }
    await fields.evaluate(element => { element.scrollTop = 0; });
    await expect(fields).toHaveAttribute('data-head-stuck', 'false');
    const end = await fields.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      const manual = element.querySelector('[data-testid="photo-manual-back"]')!.getBoundingClientRect();
      const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
      return { gap: footer.top - manual.bottom, padding: getComputedStyle(element).paddingBottom, atBottom: element.scrollTop + element.clientHeight >= element.scrollHeight - 2 };
    });
    expect(end.atBottom).toBe(true);
    expect(end.padding, 'no safe-area inset doubled into the scroller').toBe('12px');
    expect(end.gap, 'Manual cash-out ends right above the footer').toBeGreaterThanOrEqual(8);
    expect(end.gap, 'no empty band above the footer').toBeLessThanOrEqual(24);
  });

  test('keeps the confirm-step Note field whole above the fold and reachable above the footer', async ({ page }, info) => {
    test.skip(info.project.name.includes('desktop'), 'phone confirm step');
    await page.setViewportSize({ width: 402, height: 874 });
    const { player } = await startTable(page, 'Confirm note fold');
    await page.addStyleTag({ content: ':root { --safe-top: 62px; --safe-bottom: 34px; }' });
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await page.getByTestId('photo-add-missed').click();
    await verifyEveryStack(page);
    await page.getByTestId('photo-review').click();
    await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
    const geometry = () => page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const fields = document.querySelector('[data-testid="photo-confirm-step"]') as HTMLElement;
      return { fieldsTop: rect('[data-testid="photo-confirm-step"]').top, fieldsBottom: rect('[data-testid="photo-confirm-step"]').bottom, noteTop: rect('[data-testid="photo-note"]').top, noteBottom: rect('[data-testid="photo-note"]').bottom, footerTop: rect('footer.photo-confirm-actions').top, overflow: fields.scrollHeight - fields.clientHeight };
    });
    await expect(page.locator('.photo-extra')).toHaveAttribute('open', '');
    await page.waitForTimeout(200);
    const open = await geometry();
    const fold = open.overflow > 1 ? open.fieldsBottom - 18 : open.fieldsBottom;
    const bisected = open.noteTop < fold && open.noteBottom > fold;
    expect(bisected, `note ${open.noteTop}-${open.noteBottom} against fold ${fold}`).toBe(false);
    expect(open.noteBottom, 'note fully visible on open at 402x874').toBeLessThanOrEqual(fold);
    for (const size of [{ width: 402, height: 874 }, { width: 393, height: 659 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(size);
      await expect.poll(() => page.locator('.sheet-backdrop').evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(size.height);
      await page.waitForTimeout(150);
      await page.getByTestId('photo-confirm-step').evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForTimeout(150);
      const end = await geometry();
      expect(end.noteTop, `note top ${size.width}x${size.height}`).toBeGreaterThanOrEqual(end.fieldsTop);
      expect(end.noteBottom, `note clears the footer ${size.width}x${size.height}`).toBeLessThanOrEqual(end.footerTop - 16);
      await expect(page.getByTestId('photo-confirm')).toBeInViewport();
    }
    await page.getByTestId('photo-note').fill('counted at the table');
    await expect(page.getByTestId('photo-note')).toBeFocused();
    const typed = await geometry();
    expect(typed.noteBottom).toBeLessThanOrEqual(typed.footerTop - 16);
  });

  // Sheet redesign intent: player identity in titles, shared PaymentChoice, and local-only photo privacy.
  test('puts the disambiguated player in photo sheet titles, uses shared PaymentChoice and never uploads photo data', async ({ page }) => {
    await createAccount(page);
    await newSession(page, 'Photo sheet presentation');
    const firstMaya = await addPlayer(page, 'Maya');
    await page.getByRole('button', { name: 'Add player', exact: true }).click();
    await typeInput(page.getByLabel('Search players', { exact: true }), 'Maya');
    await page.getByRole('checkbox', { name: 'This is a different person', exact: true }).check();
    await page.getByRole('button', { name: "Add 'Maya' as new", exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const secondMaya = (await current(page)).players.find(candidate => candidate.id !== firstMaya.id)!;
    const expectedLabel = `Maya · ${secondMaya.id.slice(0, 8)}`;

    const requests: { method: string; url: string; contentType: string; body: string }[] = [];
    page.on('request', request => {
      requests.push({
        method: request.method(),
        url: request.url(),
        contentType: request.headers()['content-type'] ?? '',
        body: request.postData() ?? '',
      });
    });

    await openMoney(page, secondMaya.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    const captureDialog = page.getByRole('dialog', { name: `Cash out · ${expectedLabel}`, exact: true });
    await expect(captureDialog).toBeVisible();
    await expect(captureDialog.getByRole('heading', { level: 2, name: `Cash out · ${expectedLabel}`, exact: true })).toBeVisible();
    await expect(captureDialog.getByTestId('photo-player')).toHaveText(expectedLabel);
    await expect(captureDialog.locator('.money-who')).toHaveCount(0);

    await attachStackPhoto(page);
    await expect(captureDialog.getByRole('heading', { level: 2, name: `Cash out · ${expectedLabel}`, exact: true })).toBeVisible();
    await expect(captureDialog.locator('.money-who')).toHaveCount(0);
    await page.getByTestId('photo-inspect-open').click();
    await expect(page.getByTestId('photo-inspect')).toBeVisible();
    await page.getByTestId('photo-inspect-close').click();
    await attachStackPhoto(page, 'photo-input-camera');
    await expect(page.locator('.chip-line')).toHaveCount(2);

    await page.getByTestId('photo-line-count-1').fill('7');
    await page.getByTestId('photo-line-denomination-1').fill('5');
    await page.getByTestId('photo-line-count-2').fill('4');
    await page.getByTestId('photo-line-denomination-2').fill('5');
    await page.getByTestId('photo-completeness').check();
    await page.getByTestId('photo-review').click();

    const confirmDialog = page.getByRole('dialog', { name: `Confirm · ${expectedLabel}`, exact: true });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog.getByRole('heading', { level: 2, name: `Confirm · ${expectedLabel}`, exact: true })).toBeVisible();
    await expect(confirmDialog.getByTestId('photo-player')).toHaveText(expectedLabel);
    await expect(confirmDialog.locator('.money-who')).toHaveCount(0);
    await expect(confirmDialog.getByRole('button', { name: 'Paid', exact: true })).toHaveCount(0);
    const methods = confirmDialog.getByRole('group', { name: 'Payment method', exact: true });
    await expect(methods.getByRole('button')).toHaveText(['Unpaid', 'Cash', 'Venmo', 'Zelle']);
    await expect(methods.getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await methods.getByRole('button', { name: 'Venmo', exact: true }).click();
    await expect(methods.getByRole('button', { name: 'Venmo', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(methods.getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await methods.getByRole('button', { name: 'Unpaid', exact: true }).click();
    await expect(methods.getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await methods.getByRole('button', { name: 'Zelle', exact: true }).click();
    await page.getByTestId('photo-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$55.00');
    await expect(page.getByText('Not saved yet', { exact: true })).toHaveCount(0);

    const state = await current(page);
    const cashOuts = state.entries.filter(entry => entry.kind === 'cash_out' && !entry.voids_entry_id);
    const payments = state.entries.filter(entry => entry.kind === 'payment_out' && !entry.voids_entry_id);
    expect(cashOuts).toHaveLength(1);
    expect(cashOuts[0]!.player_id).toBe(secondMaya.id);
    expect(cashOuts[0]!.amount_minor).toBe('5500');
    expect(payments).toHaveLength(1);
    expect(payments[0]!.player_id).toBe(secondMaya.id);
    expect(payments[0]!.amount_minor).toBe('5500');
    expect(payments[0]!.method).toBe('zelle');
    expect(state.entries.filter(entry => entry.player_id === firstMaya.id)).toEqual([]);

    const uploads = requests.filter(request => /image\/|multipart\/form-data/i.test(request.contentType) || /chips\.png|data:image/i.test(request.body));
    expect(uploads).toEqual([]);
    const mutations = requests.filter(request => request.method === 'POST' && request.url.includes('/entries'));
    expect(mutations).toHaveLength(1);
    expect(JSON.parse(mutations[0]!.body)).toMatchObject({ player_id: secondMaya.id, kind: 'cash_out', amount_minor: '5500', paid_now: true, method: 'zelle' });
  });

});
