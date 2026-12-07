import { addPlayer, createAccount, current, newSession, openMoney, workspaceReady } from './helpers';
import type { Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { expect, test } from './fixtures';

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

async function verifyEveryStack(page: Page, value = '5') {
  await expect(page.locator('.chip-line').first()).toBeVisible();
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
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(async () => (await current(page)).players.find(candidate => candidate.id === player.id)!.cashed_out_minor).toBe('2000');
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
    const { player } = await startTable(page, 'Photo beside manual');
    await openMoney(page, player.id, 'Cash out');
    await expect(page.getByTestId('money-amount')).toBeVisible();
    await expect(page.getByTestId('photo-cashout-open')).toBeVisible();
    await page.getByTestId('money-amount').fill('12.50');
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$12.50');
    const state = await current(page);
    expect(state.entries.filter(entry => entry.kind === 'cash_out')).toHaveLength(1);
    expect(state.entries[0]!.amount_minor).toBe('1250');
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
    await page.getByTestId('photo-mode-color').click();
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 3 stacks');
    await expect(page.getByTestId('photo-line-verification-1')).toBeVisible();
    await page.getByTestId('photo-mode-stack').click();
    await page.getByTestId('photo-line-remove-1').click();
    await expect(page.locator('.chip-line')).toHaveCount(2);
    await expect(page.getByTestId('photo-count-error')).toContainText('Fix chip counts on 2 stacks');
    await page.getByTestId('photo-line-1').getByRole('button', { name: '$5.00', exact: true }).click();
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
    await expect(page.getByTestId('photo-line-verification-1')).toContainText('cut off by the frame');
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
    await page.getByTestId('photo-line-count-1').focus();
    let reachedDenomination = false;
    for (let index = 0; index < 4 && !reachedDenomination; index++) {
      await page.keyboard.press('Tab');
      const active = await page.evaluate(() => ({
        target: document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.getAttribute('aria-label') ?? '',
        inSheet: Boolean(document.activeElement?.closest('.sheet')),
      }));
      expect(active.inSheet, `tab stop ${index + 1}`).toBe(true);
      reachedDenomination = active.target === 'photo-line-denomination-1';
    }
    expect(reachedDenomination).toBe(true);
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
    const uncertain = page.getByTestId('photo-uncertain');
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
    if (!(await second.getByTestId('photo-confirm').count()) && !(await second.getByTestId('photo-draft-conflict').count())) await second.getByTestId('photo-review').click();
    if (await second.getByTestId('photo-confirm').count() && !(await second.getByTestId('photo-draft-conflict').count()) && await second.getByTestId('photo-confirm').isEnabled()) await second.getByTestId('photo-confirm').click({ force: true });
    await expect(second.getByTestId('photo-draft-conflict')).toBeVisible();
    await expect(second.getByTestId('photo-draft-conflict')).toBeInViewport();
    expect(await second.getByTestId('photo-draft-conflict').evaluate(element => Boolean(element.closest('footer')))).toBe(true);
    await expect(second.getByRole('button', { name: 'Continue with this draft' })).toBeInViewport();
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
    await second.getByTestId('photo-review').click();
    await expect(second.getByTestId('photo-confirm')).toBeVisible();
    await expect(second.getByTestId('photo-draft-conflict')).toBeVisible();
    await expect(second.getByTestId('photo-draft-conflict')).toBeInViewport();
    expect(await second.getByTestId('photo-draft-conflict').evaluate(element => Boolean(element.closest('footer')))).toBe(true);
    await expect(second.getByRole('button', { name: 'Continue with this draft' })).toBeInViewport();
    await expect(second.getByTestId('photo-confirm')).toBeDisabled();
    await second.getByRole('button', { name: 'Continue with this draft' }).click();
    await expect(second.getByTestId('photo-draft-conflict')).toHaveCount(0);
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
        const each = element.querySelector('.denomination-field > span')!.getBoundingClientRect();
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
        const head = document.querySelector('.chip-line-head')!.getBoundingClientRect();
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
    await expect(page.getByText('Numbered tags above the photo match the outlines. Use Jump to stack to open a row.')).toBeVisible();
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
    expect(initial.casings.every(casing => casing.stroke.includes('255, 255, 255') && casing.strokeWidth >= 5 && casing.fill === 'none' && casing.vectorEffect === 'non-scaling-stroke')).toBe(true);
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
      await expect(page.getByTestId('photo-uncertain')).toContainText(label);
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
    await fields.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => fields.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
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

  test('keeps the cash-out sheet modal while the photo chunk loads', async ({ page }) => {
    const { player } = await startTable(page, 'Photo lazy guard');
    await openMoney(page, player.id, 'Cash out');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/PhotoCashout-*.js', async route => { await gate; await route.continue(); });
    await page.getByTestId('photo-cashout-open').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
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
    await page.unroute('**/PhotoCashout-*.js');
  });

  test('ties every rail tag, outline, jump button and row together', async ({ page }) => {
    const { player } = await startTable(page, 'Photo association');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
    await attachStackPhoto(page);
    await expect(page.locator('[data-testid^="stack-tag-"]')).toHaveCount(2);
    const colors = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(element => getComputedStyle(element).backgroundColor));
    expect(new Set(colors).size).toBe(2);
    await page.getByTestId('stack-badge-2').click();
    await expect(page.getByTestId('stack-badge-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('stack-tag-2')).toHaveClass(/is-selected/);
    await expect(page.locator('.photo-stage .stack-box.is-selected')).toHaveCount(1);
    await page.getByTestId('photo-line-count-1').focus();
    await expect(page.getByTestId('stack-tag-1')).toHaveClass(/is-selected/);
    await expect(page.locator('.photo-stage .stack-box.is-selected')).toHaveCount(1);
    await page.getByTestId('photo-inspect-open').click();
    await expect(page.getByTestId('inspect-tag-2')).toBeVisible();
    await page.getByTestId('inspect-badge-2').click();
    await expect(page.getByTestId('inspect-badge-2')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('inspect-tag-2')).toHaveClass(/is-selected/);
    await expect(page.getByTestId('photo-inspect-selection')).toContainText('Stack 2');
    await expect(page.locator('.photo-inspect .stack-box.is-selected')).toHaveCount(1);
    await page.getByTestId('photo-inspect-zoom').click();
    await expect(page.locator('.photo-inspect .stack-box.is-selected')).toHaveCount(1);
    await expect(page.getByTestId('inspect-badge-2')).toHaveAttribute('aria-pressed', 'true');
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

  test('returns to the table without a scroll jump after saving and correcting a cash-out', async ({ page }) => {
    const { player } = await startTable(page, 'Photo scroll restore');
    await openMoney(page, player.id, 'Cash out');
    await page.getByTestId('money-amount').fill('40');
    await page.getByRole('button', { name: 'Save entry', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('saved-confirmation')).toContainText('$40.00');
    await page.setViewportSize({ width: 393, height: 852 });
    let state = await current(page);
    const cashOut = state.entries.filter(entry => entry.kind === 'cash_out');
    expect(cashOut).toHaveLength(1);
    expect(cashOut[0]!.amount_minor).toBe('4000');
    const entryId = cashOut[0]!.id;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.getByTestId(`entry-${entryId}`).getByRole('button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').locator('input.amount-input').fill('41');
    await page.getByRole('button', { name: 'Save correction', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => document.querySelector('.totals')!.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
    state = await current(page);
    expect(state.entries.some(entry => entry.voids_entry_id === entryId)).toBe(true);
    expect(state.entries.filter(entry => entry.kind === 'cash_out' && entry.voids_entry_id === null && entry.amount_minor === '4100')).toHaveLength(1);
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
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(52);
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
    await summary.focus();
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press('Tab');
      const state = await active();
      expect(state.tag, `collapsed forward ${step}`).not.toBe('BODY');
      expect(state.inDialog, `collapsed forward ${step}`).toBe(true);
      if (state.text === 'Save entry') break;
    }
    await expect(dialog.getByRole('button', { name: 'Save entry', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    expect((await active()).inDialog).toBe(true);
    expect((await active()).tag).not.toBe('BODY');
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Save entry', exact: true })).toBeFocused();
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
    await dialog.getByRole('button', { name: 'Save entry', exact: true }).click();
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

});
