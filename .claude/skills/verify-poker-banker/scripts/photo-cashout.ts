import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect } from '@playwright/test';
import { addPlayer, money, newSession, openMoney, workspaceReady } from '../../../../e2e/helpers';
import type { RecipeContext } from './control';

const DEFAULT_DEV_DIR = process.env.POKER_PHOTO_DIR ?? '';

export default async function (context: RecipeContext) {
  const { page, step, checkState } = context;
  const clearPhoto = process.env.PB_PHOTO_CLEAR ?? (DEFAULT_DEV_DIR ? `${DEFAULT_DEV_DIR}/side_view.jpg` : '');
  const hardPhoto = process.env.PB_PHOTO_HARD ?? (DEFAULT_DEV_DIR ? `${DEFAULT_DEV_DIR}/v1ll14n_2235120304.jpg` : '');
  const noChipPhoto = process.env.PB_PHOTO_NOCHIPS ?? (DEFAULT_DEV_DIR ? `${DEFAULT_DEV_DIR}/no_chips_table.png` : '');
  if (!clearPhoto || !existsSync(clearPhoto)) throw new Error(clearPhoto ? `Missing clear photo fixture: ${clearPhoto}` : 'Set PB_PHOTO_CLEAR or POKER_PHOTO_DIR before running the photo-cashout verification recipe.');

  await page.goto('/');
  await workspaceReady(page);
  const tag = `${context.runId.slice(-6)}-${randomUUID().slice(0, 5)}`;
  await newSession(page, `Photo verify ${tag}`);
  const alice = await addPlayer(page, `Alice ${tag}`);
  const bob = await addPlayer(page, `Bob ${tag}`);
  await money(page, alice.id, '100', { kind: 'Buy-in', paid: true });
  await money(page, bob.id, '100', { kind: 'Buy-in', paid: true });
  await step('setup-two-players');

  await openMoney(page, alice.id, 'Cash out');
  await expect(page.getByTestId('photo-cashout-open')).toBeVisible();
  await step('cashout-menu-entry');

  await page.getByTestId('photo-cashout-open').click();
  await expect(page.getByTestId('photo-player')).toHaveText(alice.display_name);
  await expect(page.getByTestId('photo-input-camera')).toHaveAttribute('capture', 'environment');
  await expect(page.getByTestId('photo-input-upload')).toBeAttached();
  await step('photo-capture-entry');

  if (existsSync(noChipPhoto)) {
    await page.getByTestId('photo-input-upload').setInputFiles(noChipPhoto);
    await expect(page.getByRole('alert')).toContainText(/could not read clear stacks/i);
    await expect(page.getByTestId('photo-add-by-hand')).toBeVisible();
    await expect(page.getByTestId('photo-no-detection-hint')).toContainText('Inspect the photo');
    const inspectBeforePreview = await page.evaluate(() => {
      const inspect = document.querySelector('[data-testid="photo-inspect-open"]');
      const preview = document.querySelector('.photo-preview');
      return Boolean(inspect && preview && (inspect.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
    expect(inspectBeforePreview).toBe(true);
    await step('photo-no-chips-fallback');
  }

  await page.getByTestId('photo-input-upload').setInputFiles(clearPhoto);
  await expect(page.getByTestId('stack-badge-1')).toBeVisible();
  await expect(page.getByTestId('photo-line-1')).toBeVisible();
  await expect(page.getByTestId('photo-estimate-note')).toContainText('Photo counts are estimates');
  expect(await page.evaluate(() => Boolean((document.querySelector('.app-background') as HTMLElement | null)?.inert))).toBe(true);
  await expect(page.getByTestId('stack-badge-1')).toBeFocused();
  const reviewView = await page.evaluate(() => {
    const fields = document.querySelector('.photo-fields') as HTMLElement;
    const stage = document.querySelector('.photo-stage') as HTMLElement;
    const hint = document.querySelector('.photo-badge-hint') as HTMLElement;
    const bounds = fields.getBoundingClientRect();
    return { scrollTop: fields.scrollTop, stageBottom: stage.getBoundingClientRect().bottom - bounds.top, hintBottom: hint.getBoundingClientRect().bottom - bounds.top, height: bounds.height };
  });
  expect(reviewView.scrollTop).toBe(0);
  expect(reviewView.stageBottom).toBeLessThanOrEqual(reviewView.height + 1);
  expect(reviewView.hintBottom).toBeLessThanOrEqual(reviewView.height + 1);
  const tagCount = await page.locator('[data-testid^="stack-tag-"]').count();
  expect(tagCount).toBeGreaterThan(1);
  await page.getByTestId('stack-badge-2').focus();
  await expect(page.locator('.photo-stage .stack-box.is-selected')).toHaveCount(1);
  await page.getByTestId('stack-badge-1').press('Enter');
  await expect(page.getByTestId('photo-line-count-1')).toBeFocused();
  await step('photo-annotated-clear');
  expect(await page.locator('[data-testid^="stack-tag-"]').count()).toBeGreaterThan(0);
  expect(await page.locator('.photo-stage .stack-box').count()).toBeGreaterThan(0);
  await expect(page.locator('.photo-stage .stack-tag')).toHaveCount(0);
  await expect(page.locator('.photo-stage .stack-badge')).toHaveCount(0);
  const railClearance = await page.evaluate(() => {
    const image = document.querySelector('.photo-stage img.photo-frame')!.getBoundingClientRect();
    const tags = [...document.querySelectorAll('[data-testid^="stack-tag-"]')].map(element => element.getBoundingClientRect());
    const badges = [...document.querySelectorAll('.stack-jump-bar .stack-badge')].map(element => element.getBoundingClientRect());
    return {
      tag: tags.reduce((total, tag) => total + Math.max(0, Math.min(tag.right, image.right) - Math.max(tag.left, image.left)) * Math.max(0, Math.min(tag.bottom, image.bottom) - Math.max(tag.top, image.top)), 0),
      badge: badges.reduce((total, badge) => total + Math.max(0, Math.min(badge.right, image.right) - Math.max(badge.left, image.left)) * Math.max(0, Math.min(badge.bottom, image.bottom) - Math.max(badge.top, image.top)), 0),
    };
  });
  expect(railClearance.tag).toBe(0);
  expect(railClearance.badge).toBe(0);
  const railEdges = await page.evaluate(() => {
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
  expect(railEdges.overlap).toBe(0);
  expect(railEdges.clipped).toBe(0);
  await expect(page.locator('.stack-jump-label')).toHaveText('Jump to stack');
  await expect(page.locator('.stack-jump-bar')).toBeVisible();
  await expect(page.locator('.photo-badge-hint')).toHaveText('Tags match the outlines. Tap a number to open its row.');
  await page.getByTestId('photo-inspect-open').click();
  await expect(page.getByTestId('photo-inspect')).toBeVisible();
  await expect(page.getByTestId('photo-inspect-close')).toBeFocused();
  expect(await page.locator('[data-testid^="inspect-tag-"]').count()).toBeGreaterThan(0);
  expect(await page.locator('[data-testid^="inspect-badge-"]').count()).toBeGreaterThan(0);
  const inspectBadgeSize = await page.getByTestId('inspect-badge-1').boundingBox();
  expect(inspectBadgeSize!.width).toBeGreaterThanOrEqual(44);
  expect(inspectBadgeSize!.height).toBeGreaterThanOrEqual(44);
  await page.getByTestId('inspect-badge-1').click();
  await expect(page.getByTestId('photo-inspect-selection')).toContainText('Stack 1');
  await expect(page.locator('.photo-inspect .stack-box.is-selected')).toHaveCount(1);

  expect(await page.locator('.photo-inspect .stack-box').count()).toBeGreaterThan(0);
  await expect(page.locator('.photo-inspect-stage .stack-tag')).toHaveCount(0);
  const inspectClearance = await page.evaluate(() => {
    const image = document.querySelector('.photo-inspect img.photo-frame')!.getBoundingClientRect();
    return [...document.querySelectorAll('[data-testid^="inspect-tag-"]')].reduce((total, tag) => {
      const rect = tag.getBoundingClientRect();
      return total + Math.max(0, Math.min(rect.right, image.right) - Math.max(rect.left, image.left)) * Math.max(0, Math.min(rect.bottom, image.bottom) - Math.max(rect.top, image.top));
    }, 0);
  });
  expect(inspectClearance).toBe(0);
  const inspectFit = await page.evaluate(() => {
    const scroll = document.querySelector('.photo-inspect-scroll') as HTMLElement;
    const img = document.querySelector('.photo-inspect img.photo-frame') as HTMLElement;
    const sr = scroll.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    return {
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
      scrollHeight: scroll.scrollHeight,
      clientHeight: scroll.clientHeight,
      imgTopClip: sr.top - ir.top,
      imgBottomClip: ir.bottom - sr.bottom,
      imgHeight: ir.height,
    };
  });
  expect(inspectFit.scrollWidth).toBeLessThanOrEqual(inspectFit.clientWidth + 1);
  expect(inspectFit.scrollHeight).toBeLessThanOrEqual(inspectFit.clientHeight + 1);
  expect(inspectFit.imgTopClip).toBeLessThanOrEqual(1);
  expect(inspectFit.imgBottomClip).toBeLessThanOrEqual(1);
  expect(inspectFit.imgHeight).toBeGreaterThan(60);
  expect(await page.evaluate(() => Boolean(document.querySelector('.sheet-controls')?.querySelector(':scope > :not(.photo-inspect)[inert]')))).toBe(true);
  await page.getByTestId('photo-inspect-markers').click();
  await expect(page.getByTestId('photo-inspect-markers')).toHaveText('Show markers');
  await expect(page.locator('.photo-inspect .stack-box')).toHaveCount(0);
  await expect(page.locator('[data-testid^="inspect-tag-"]')).toHaveCount(0);
  await expect(page.locator('[data-testid^="inspect-badge-"]')).toHaveCount(0);
  await page.getByTestId('photo-inspect-markers').click();
  await expect(page.locator('[data-testid^="inspect-badge-"]').first()).toBeVisible();
  const fitBox = await page.locator('.photo-inspect img').boundingBox();
  await page.getByTestId('photo-inspect-zoom').click();
  const zoomBox = await page.locator('.photo-inspect img').boundingBox();
  expect(zoomBox!.width).toBeGreaterThan(fitBox!.width * 1.5);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('photo-inspect')).toHaveCount(0);
  await expect(page.getByTestId('photo-inspect-open')).toBeFocused();
  await expect(page.locator('.sheet')).toBeVisible();
  const previousViewport = page.viewportSize();
  const previousCompact = await page.locator('.sheet-backdrop').getAttribute('data-compact');
  await page.setViewportSize({ width: 568, height: 320 });
  await expect(page.locator('.sheet-backdrop')).toHaveAttribute('data-compact', 'true');
  await page.evaluate(() => { const fields = document.querySelector('.photo-fields') as HTMLElement | null; if (fields) fields.scrollTop = 0; });
  const landscape = await page.evaluate(() => {
    const stage = document.querySelector('.photo-stage')!.getBoundingClientRect();
    const inspect = document.querySelector('[data-testid="photo-inspect-open"]')!.getBoundingClientRect();
    const jump = document.querySelector('.stack-jump-bar')!.getBoundingClientRect();
    const footer = document.querySelector('.photo-actions-footer')!.getBoundingClientRect();
    return { stageBottom: stage.bottom, stageTop: stage.top, inspectBottom: inspect.bottom, jumpBottom: jump.bottom, footerTop: footer.top, height: window.innerHeight };
  });
  expect(landscape.stageTop).toBeGreaterThanOrEqual(0);
  expect(landscape.stageBottom).toBeLessThanOrEqual(landscape.height);
  expect(landscape.inspectBottom).toBeLessThanOrEqual(landscape.height);
  expect(landscape.jumpBottom).toBeLessThanOrEqual(landscape.height);
  expect(landscape.inspectBottom).toBeLessThanOrEqual(landscape.footerTop + 1);
  expect(landscape.jumpBottom).toBeLessThanOrEqual(landscape.footerTop + 1);
  await page.getByTestId('photo-inspect-open').click();
  await expect(page.getByTestId('photo-inspect')).toBeVisible();
  await page.getByTestId('inspect-badge-1').click();
  const landscapeInspect = await page.evaluate(() => {
    const scroll = document.querySelector('.photo-inspect-scroll') as HTMLElement;
    const img = document.querySelector('.photo-inspect img.photo-frame') as HTMLElement;
    const sr = scroll.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    return {
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
      scrollHeight: scroll.scrollHeight,
      clientHeight: scroll.clientHeight,
      imgTopClip: sr.top - ir.top,
      imgBottomClip: ir.bottom - sr.bottom,
      imgHeight: ir.height,
    };
  });
  expect(landscapeInspect.scrollWidth).toBeLessThanOrEqual(landscapeInspect.clientWidth + 1);
  expect(landscapeInspect.scrollHeight).toBeLessThanOrEqual(landscapeInspect.clientHeight + 1);
  expect(landscapeInspect.imgTopClip).toBeLessThanOrEqual(1);
  expect(landscapeInspect.imgBottomClip).toBeLessThanOrEqual(1);
  expect(landscapeInspect.imgHeight).toBeGreaterThan(60);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('photo-inspect')).toHaveCount(0);
  if (previousViewport) await page.setViewportSize(previousViewport);
  if (previousCompact === null) await expect(page.locator('.sheet-backdrop')).not.toHaveAttribute('data-compact', 'true');
  else await expect(page.locator('.sheet-backdrop')).toHaveAttribute('data-compact', previousCompact);
  await step('photo-inspect-and-badge-clearance');

  await page.getByTestId('photo-input-upload').setInputFiles(clearPhoto);
  await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
  await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
  await expect(page.getByTestId('photo-line-count-3')).toHaveValue('');
  await expect(page.getByTestId('photo-line-verification-1')).toContainText(/photo suggestion: 4 chips/i);
  await expect(page.getByTestId('photo-line-verification-2')).toContainText(/photo suggestion: 15 chips/i);
  await expect(page.getByTestId('photo-line-verification-3')).toContainText(/photo suggestion: 20 chips/i);
  await expect(page.locator('[data-testid^="photo-line-confirm-count-"]')).toHaveCount(0);
  await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('');
  await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
  await expect(page.getByTestId('photo-review')).toBeDisabled();
  await step('photo-replacement-resets-review');
  await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-label', /^Jump to Stack 1, .+, photo suggestion \d+ chips, enter the chip count/);
  await page.getByTestId('photo-line-remove-3').click();
  await expect(page.getByTestId('stack-badge-3')).toHaveAttribute('aria-label', /^Stack 3, .+, photo suggestion \d+ chips(, needs review)?, removed from this cash-out$/);
  await expect(page.getByTestId('stack-badge-3')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('stack-badge-3')).toHaveAttribute('tabindex', '-1');
  await page.getByTestId('photo-input-upload').setInputFiles(clearPhoto);
  await expect(page.getByTestId('photo-line-3')).toBeVisible();
  await step('photo-badge-provenance-removed');

  await page.getByTestId('photo-mode-stack').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('photo-mode-color')).toBeFocused();
  await expect(page.getByTestId('photo-mode-color')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('photo-mode-color')).toHaveAttribute('tabindex', '0');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('photo-mode-stack')).toBeFocused();
  await expect(page.getByTestId('photo-mode-stack')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('photo-mode-color')).toHaveAttribute('aria-checked', 'true');
  await step('photo-mode-keyboard');
  await page.getByTestId('photo-line-count-1').fill('5');
  await page.getByTestId('photo-add-missed').click();
  await expect(page.getByTestId('photo-line-4')).not.toContainText('by color');
  await expect(page.getByTestId('photo-line-count-4')).toHaveValue('');
  await page.getByTestId('photo-line-count-4').fill('1');
  await page.getByTestId('photo-line-denomination-4').fill('1');
  await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('');
  await page.getByTestId('photo-line-denomination-1').fill('2');
  await expect(page.getByTestId('photo-line-total-2')).toHaveText('—');
  await expect(page.getByTestId('photo-total')).toContainText('Subtotal (2 of 4 stacks)');
  await expect(page.getByTestId('photo-total')).toContainText('$11.00');
  await expect(page.getByTestId('photo-total')).not.toContainText('Photo estimate');
  await expect(page.getByTestId('photo-line-denomination-4')).toHaveValue('1');
  await step('photo-edited-and-missed-added');

  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
  const afterCancel = await checkState();
  expect(afterCancel.entries.filter(entry => entry.kind === 'cash_out')).toHaveLength(0);
  await step('photo-cancel-readonly-verified');

  await openMoney(page, alice.id, 'Cash out');
  await page.getByTestId('photo-cashout-open').click();
  if (existsSync(hardPhoto)) {
    await page.getByTestId('photo-input-upload').setInputFiles(hardPhoto);
    await expect(page.getByRole('alert')).toContainText(/could not read clear stacks/i);
    await expect(page.getByTestId('photo-add-by-hand')).toBeVisible();
    await expect(page.locator('.photo-preview')).toBeVisible();
    await expect(page.locator('.stack-badge')).toHaveCount(0);
    await step('photo-hard-frame-abstained');
    await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
    await openMoney(page, alice.id, 'Cash out');
    await page.getByTestId('photo-cashout-open').click();
  }

  await page.getByTestId('photo-input-upload').setInputFiles(clearPhoto);
  await expect(page.getByTestId('photo-line-count-1')).toHaveValue('');
  await expect(page.getByTestId('photo-line-count-2')).toHaveValue('');
  await expect(page.getByTestId('photo-line-count-3')).toHaveValue('');
  await expect(page.getByTestId('photo-line-denomination-1')).toHaveValue('');
  await page.getByTestId('photo-line-count-1').fill('4');
  await page.getByTestId('photo-line-denomination-1').fill('92233720368547758.07');
  await expect(page.getByTestId('photo-total')).toContainText('Total too large');
  await expect(page.getByTestId('photo-total')).toContainText('—');
  await expect(page.getByTestId('photo-total-overflow')).toHaveText('The cash-out total is too large.');
  await expect(page.getByTestId('photo-review')).toBeDisabled();
  await step('photo-overflow-total');
  await page.getByTestId('photo-line-denomination-1').fill('5');
  await page.getByTestId('photo-line-count-2').fill('15');
  await page.getByTestId('photo-line-denomination-2').fill('5');
  await expect(page.getByTestId('photo-total')).toContainText('Subtotal (2 of 3 stacks)');
  await expect(page.getByTestId('photo-total')).toContainText('$95.00');
  await expect(page.getByTestId('photo-line-total-3')).toHaveText('—');
  await page.getByTestId('photo-line-denomination-3').fill('5');
  await expect(page.getByTestId('photo-line-total-3')).toHaveText('—');
  await expect(page.getByTestId('photo-total')).toContainText('Subtotal (2 of 3 stacks)');
  await page.getByTestId('photo-line-count-3').fill('20');
  await expect(page.getByTestId('photo-total')).toContainText('Unconfirmed total');
  await expect(page.getByTestId('photo-total')).toContainText('$195.00');
  await page.getByTestId('photo-line-count-1').fill('1.5');
  await expect(page.getByTestId('photo-line-count-error-1')).toBeVisible();
  await expect(page.getByTestId('photo-line-count-1')).toHaveAttribute('aria-describedby', 'photo-line-count-error-1');
  const errorGap = await page.evaluate(() => {
    const stepper = document.querySelector('.count-stepper')!.getBoundingClientRect();
    const error = document.querySelector('[data-testid="photo-line-count-error-1"]')!.getBoundingClientRect();
    return error.top - stepper.bottom;
  });
  expect(errorGap).toBeGreaterThanOrEqual(0);
  expect(errorGap).toBeLessThanOrEqual(12);
  await expect(page.getByTestId('photo-count-error')).toContainText('whole number');
  await expect(page.getByTestId('photo-line-count-1')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('photo-review')).toBeDisabled();
  await page.getByTestId('photo-line-count-1').fill('4');
  await expect(page.getByTestId('photo-line-count-error-1')).toHaveCount(0);
  await expect(page.getByTestId('photo-total')).toContainText('$195.00');
  await page.getByTestId('photo-line-count-1').fill('6');
  await expect(page.getByTestId('stack-badge-1')).toHaveAttribute('aria-label', /edited to 6 chips \(photo suggestion \d+\)/);
  await expect(page.getByTestId('photo-line-verification-1')).toContainText('Edited to 6 chips');
  await page.getByTestId('photo-line-count-1').fill('4');
  await expect(page.getByTestId('stack-badge-2')).toHaveAttribute('aria-label', /entered 15 chips \(photo suggestion 15\)/);
  await expect(page.getByTestId('photo-line-verification-2')).toContainText('Count entered: 15 chips (photo suggestion: 15)');
  await expect(page.getByTestId('photo-unverified-count')).toHaveCount(0);
  await expect(page.getByTestId('photo-review')).toBeDisabled();
  await page.getByTestId('photo-completeness').check();
  await expect(page.getByTestId('photo-review')).toBeEnabled();
  await expect(page.getByTestId('photo-total')).toContainText('Confirmed total');
  await page.getByTestId('photo-add-missed').click();
  await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
  await expect(page.getByTestId('photo-review')).toBeDisabled();
  await page.getByTestId('photo-line-remove-4').click();
  await expect(page.getByTestId('photo-line-count-3')).toBeFocused();
  await expect(page.getByTestId('photo-completeness')).not.toBeChecked();
  await page.getByTestId('photo-completeness').check();
  await expect(page.getByTestId('photo-review')).toBeEnabled();
  await page.getByText('Retake photo', { exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByTestId('photo-input-camera')).toHaveAttribute('capture', 'environment');
  await expect(page.getByTestId('photo-input-upload')).toBeAttached();
  await expect(page.getByText('Retake photo', { exact: true })).toBeVisible();
  await expect(page.getByText('Choose another photo', { exact: true })).toBeVisible();
  await expect(page.getByTestId('photo-manual-back')).toBeVisible();
  await expect(page.getByLabel('Retake photo of the chip stacks')).toHaveAttribute('data-testid', 'photo-input-camera');
  await expect(page.getByLabel('Choose another chip stack photo')).toHaveAttribute('data-testid', 'photo-input-upload');
  await step('photo-review-retake-actions');
  await page.getByTestId('photo-review').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
  await expect(page.getByTestId('photo-back')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('photo-review')).toBeFocused();
  await expect(page.getByTestId('photo-confirm-step')).toHaveCount(0);
  await step('photo-keyboard-phase-focus');
  await page.getByTestId('photo-review').click();
  await expect(page.getByTestId('photo-confirm-step')).toBeVisible();
  await expect(page.getByTestId('photo-player')).toHaveText(alice.display_name);
  const confirmHint = page.getByTestId('photo-confirm-step').locator('.hint').first();
  await expect(confirmHint).toContainText(`Review the chips counted for ${alice.display_name} and confirm the $195.00 cash-out payout.`);
  await expect(confirmHint).not.toContainText('chips returned to');
  await expect(page.getByTestId('photo-confirm-step')).toContainText('Paid to player');
  await expect(page.locator('.payment-choice').getByRole('button', { name: 'Unpaid', exact: true })).toHaveAttribute('aria-pressed', 'true');
  for (const name of ['Unpaid', 'Cash', 'Venmo', 'Zelle']) {
    await expect(page.locator('.payment-choice').getByRole('button', { name, exact: true })).toBeVisible();
  }
  const paymentLayout = await page.evaluate(() => ({
    footerTop: document.querySelector('.photo-confirm-actions')!.getBoundingClientRect().top,
    paymentBottom: document.querySelector('.payment-choice')!.getBoundingClientRect().bottom,
  }));
  expect(paymentLayout.paymentBottom).toBeLessThanOrEqual(paymentLayout.footerTop + 1);
  await step('photo-confirm-review');

  await page.getByTestId('photo-confirm').click();
  await expect(page.getByTestId('saved-confirmation')).toContainText(/Saved cash-out/i);
  const afterConfirm = await checkState();
  const aliceCashouts = afterConfirm.entries.filter(entry => entry.player_id === alice.id && entry.kind === 'cash_out' && !entry.voids_entry_id);
  const bobCashouts = afterConfirm.entries.filter(entry => entry.player_id === bob.id && entry.kind === 'cash_out');
  expect(aliceCashouts).toHaveLength(1);
  expect(aliceCashouts[0]!.amount_minor).toBe('19500');
  expect(bobCashouts).toHaveLength(0);
  await step('photo-confirmed-single-entry');

  const cashoutEntryId = aliceCashouts[0]!.id;
  await page.getByTestId(`entry-${cashoutEntryId}`).getByRole('button').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').locator('input.amount-input').fill('196');
  await page.getByRole('button', { name: 'Save correction', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(async () => (await checkState()).players.find(candidate => candidate.id === alice.id)!.cashed_out_minor).toBe('19600');
  const afterCorrection = await checkState();
  expect(afterCorrection.entries.some(entry => entry.voids_entry_id === cashoutEntryId)).toBe(true);
  expect(afterCorrection.entries.filter(entry => entry.player_id === alice.id && entry.kind === 'cash_out' && entry.voids_entry_id === null && entry.amount_minor === '19600')).toHaveLength(1);
  expect(afterCorrection.entries.filter(entry => entry.player_id === bob.id && entry.kind === 'cash_out')).toHaveLength(0);
  await step('photo-first-tap-correction');

  await openMoney(page, bob.id, 'Cash out');
  await page.getByTestId('photo-cashout-open').click();
  await page.getByTestId('photo-input-upload').setInputFiles(clearPhoto);
  await expect(page.getByTestId('photo-line-3')).toBeVisible();
  await page.getByTestId('photo-line-remove-3').click();
  await expect(page.getByTestId('photo-line-count-2')).toBeFocused();
  await page.getByTestId('photo-line-remove-2').click();
  await expect(page.getByTestId('photo-line-count-1')).toBeFocused();
  await expect(page.getByTestId('photo-total')).toContainText('Subtotal (0 of 1 stack)');
  await expect(page.getByTestId('photo-total')).toContainText('—');
  await page.getByRole('dialog').getByRole('button', { name: /^(Close sheet|Cancel)$/ }).click();
  await step('photo-single-stack-subtotal');

  await money(page, bob.id, '80', { kind: 'Cash out', paid: true });
  const afterManual = await checkState();
  const bobManual = afterManual.entries.filter(entry => entry.player_id === bob.id && entry.kind === 'cash_out' && !entry.voids_entry_id);
  expect(bobManual).toHaveLength(1);
  expect(bobManual[0]!.amount_minor).toBe('8000');
  await step('manual-cashout-preserved');
}
