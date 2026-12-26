import { randomUUID } from 'node:crypto';
import { test, expect } from './fixtures';
import { addPlayer, createAccount, keepMoneyDraft, newSession, openMoney, password, signOut } from './helpers';
import { typeInput } from './input';

test.use({ viewport: { width: 320, height: 568 }, serviceWorkers: 'block' });

// Intent (docs/UX.md Account access): keep autofill semantics, shared left alignment, danger-colored errors, and 380px keyboard reachability across modes.
test('account access keeps autofill semantics, left alignment, error readability, and keyboard reachability across modes', async ({ page }) => {
  const account = await createAccount(page);
  await signOut(page);

  const heading = page.getByRole('heading', { name: 'Welcome to the bank', exact: true });
  const username = page.getByLabel('Username', { exact: true });
  const secret = page.getByLabel('Password', { exact: true });
  const submit = page.getByRole('button', { name: 'Sign in to table', exact: true });
  await expect(heading).toBeVisible();

  const [hBox, uBox, sBox] = await Promise.all([heading.boundingBox(), username.boundingBox(), submit.boundingBox()]);
  expect(hBox!.x).toBe(16);
  expect(uBox!.x).toBe(16);
  expect(sBox!.x).toBe(16);
  expect(Math.round(sBox!.height)).toBe(48);

  await expect(username).toHaveAttribute('autocomplete', 'username');
  await expect(secret).toHaveAttribute('autocomplete', 'current-password');

  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('autocomplete', 'new-password');

  await page.getByRole('button', { name: 'Recover account', exact: true }).click();
  const recoveryCode = page.getByLabel('Recovery code', { exact: true });
  const newPassword = page.getByLabel('New password', { exact: true });
  await expect(page.getByLabel('Username', { exact: true })).toHaveAttribute('autocomplete', 'username');
  await expect(recoveryCode).toHaveAttribute('autocomplete', 'off');
  await expect(newPassword).toHaveAttribute('autocomplete', 'new-password');

  await page.addStyleTag({ content: ':root { --safe-top: 59px; --safe-bottom: 34px; }' });
  await username.focus();
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, 'height', { configurable: true, value: 380 });
    vv.dispatchEvent(new Event('resize'));
  });
  await newPassword.focus();
  await expect.poll(() => newPassword.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.top >= 59 && rect.bottom <= 380;
  })).toBe(true);
  await username.focus();
  await expect.poll(() => username.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.top >= 59 && rect.bottom <= 380;
  })).toBe(true);
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    delete (vv as unknown as Record<string, unknown>).height;
    vv.dispatchEvent(new Event('resize'));
  });

  await page.getByRole('button', { name: 'Back to sign in', exact: true }).click();
  await typeInput(username, account.username);
  await typeInput(secret, 'wrong-password-for-access-check');
  await submit.click();
  const alert = page.getByRole('alert');
  await expect(alert).toBeVisible();
  expect(await alert.evaluate(el => getComputedStyle(el).color)).toBe(
    await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--danger)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }),
  );
  await expect(username).toHaveValue(account.username);
  await typeInput(secret, password);
  await submit.click();
  await expect(page.getByRole('navigation', { name: 'Table navigation', exact: true })).toBeVisible();
});

// Intent (docs/UX.md Recovery codes): separate scrollable codes from pinned acknowledgement controls on 320px screens, including backup failure and safe areas.
test('recovery codes stay clear of pinned acknowledgement controls on small screens, including backup failure and safe areas', async ({ page }) => {
  await page.goto('/');
  await page.addStyleTag({ content: ':root { --safe-top: 59px; --safe-bottom: 34px; }' });
  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await typeInput(page.getByLabel('Username', { exact: true }), `codes-ui-${randomUUID().slice(0, 12)}`);
  await typeInput(page.getByLabel('Password', { exact: true }), password);
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === 'drafts') throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    };
    window.addEventListener('account-access-storage-ok', () => { IDBObjectStore.prototype.put = original; }, { once: true });
  });
  await page.getByRole('button', { name: 'Create account', exact: true }).click();

  const codes = page.getByTestId('recovery-codes');
  const retry = page.getByRole('button', { name: 'Retry saving draft', exact: true });
  const saved = page.getByLabel('I saved these codes', { exact: true });
  const proceed = page.getByRole('button', { name: 'Continue to table', exact: true });
  const warning = page.getByRole('alert');
  await expect(codes).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(proceed).toBeDisabled();

  const geometry = await page.evaluate(() => {
    const bodyEl = document.querySelector<HTMLElement>('.recovery-body');
    const body = bodyEl?.getBoundingClientRect() ?? null;
    const actions = document.querySelector<HTMLElement>('.recovery-actions')!.getBoundingClientRect();
    const alert = document.querySelector<HTMLElement>('[role="alert"]')!.getBoundingClientRect();
    const codeNodes = [...document.querySelectorAll<HTMLElement>('[data-testid="recovery-codes"] code')];
    const clipped = codeNodes.filter(el => el.scrollWidth > el.clientWidth + 1).length;
    const proceedBox = [...document.querySelectorAll<HTMLElement>('.recovery-actions button')].at(-1)!.getBoundingClientRect();
    let firstVisible = false;
    let lastVisible = false;
    let scrolled = 0;
    if (bodyEl && body) {
      bodyEl.scrollTop = Math.max(0, codeNodes[0]!.offsetTop - bodyEl.offsetTop - 8);
      const first = codeNodes[0]!.getBoundingClientRect();
      firstVisible = first.top >= body.top - 1 && first.bottom <= actions.top + 1;
      bodyEl.scrollTop = bodyEl.scrollHeight;
      scrolled = bodyEl.scrollTop;
      const last = codeNodes.at(-1)!.getBoundingClientRect();
      lastVisible = last.top >= body.top - 1 && last.bottom <= actions.top + 1;
    }
    return {
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
      bodyHeight: body ? Math.round(body.height) : 0,
      bodyBottom: body ? Math.round(body.bottom) : null,
      actionsTop: Math.round(actions.top),
      alertTop: Math.round(alert.top),
      alertBottom: Math.round(alert.bottom),
      proceedBottom: Math.round(proceedBox.bottom),
      codeCount: codeNodes.length,
      clipped,
      scrolled,
      firstVisible,
      lastVisible,
    };
  });
  expect(geometry.overflow).toBe(false);
  expect(geometry.codeCount).toBe(10);
  expect(geometry.clipped).toBe(0);
  expect(geometry.bodyHeight).toBeGreaterThanOrEqual(150);
  expect(geometry.bodyBottom).not.toBeNull();
  expect(geometry.bodyBottom!).toBeLessThanOrEqual(geometry.actionsTop + 1);
  expect(geometry.scrolled).toBeGreaterThan(0);
  expect(geometry.firstVisible).toBe(true);
  expect(geometry.lastVisible).toBe(true);
  expect(geometry.alertTop).toBeGreaterThanOrEqual(59);
  expect(geometry.alertBottom).toBeLessThanOrEqual(geometry.actionsTop + 1);
  expect(geometry.proceedBottom).toBeLessThanOrEqual(568 - 34 + 1);

  const zoom = await page.addStyleTag({ content: 'html { font-size: 200%; }' });
  const zoomedBodyHeight = await page.locator('.recovery-body').evaluate(el => Math.round(el.getBoundingClientRect().height));
  expect(zoomedBodyHeight).toBeGreaterThanOrEqual(150);
  await proceed.scrollIntoViewIfNeeded();
  const zoomedProceed = (await proceed.boundingBox())!;
  expect(zoomedProceed.y).toBeGreaterThanOrEqual(59);
  expect(zoomedProceed.y + zoomedProceed.height).toBeLessThanOrEqual(568 + 1);
  await zoom.evaluate(el => (el as HTMLElement).remove());

  await page.setViewportSize({ width: 1440, height: 1000 });
  const desktopGap = await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('[data-testid="recovery-codes"]')!.getBoundingClientRect();
    const actions = document.querySelector<HTMLElement>('.recovery-actions')!.getBoundingClientRect();
    return Math.round(actions.top - list.bottom);
  });
  expect(desktopGap).toBeGreaterThanOrEqual(0);
  expect(desktopGap).toBeLessThanOrEqual(48);
  await page.setViewportSize({ width: 320, height: 568 });

  await page.evaluate(() => window.dispatchEvent(new Event('account-access-storage-ok')));
  await retry.click();
  await expect(retry).toHaveCount(0);
  await saved.check();
  await proceed.click();
  await expect(page.getByRole('navigation', { name: 'Table navigation', exact: true })).toBeVisible();
});

// Intent (docs/UX.md Startup and account gate / Sign-out): keep danger errors readable on guards and unsent warnings plus pinned confirmation above the bottom safe area.
test('account guards show danger errors clearly and sign-out keeps its unsent warning and pinned confirmation reachable', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await typeInput(page.getByLabel('Username', { exact: true }), `guard-ui-${randomUUID().slice(0, 12)}`);
  await typeInput(page.getByLabel('Password', { exact: true }), password);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByTestId('recovery-codes')).toBeVisible();
  await page.addInitScript(() => {
    const original = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key: IDBValidKey | IDBKeyRange) {
      if (this.name === 'drafts' && typeof key === 'string' && key.endsWith('/account/recovery-codes/')) throw new DOMException('Local storage read failed', 'UnknownError');
      return original.call(this, key);
    };
    window.addEventListener('guard-read-ok', () => { IDBObjectStore.prototype.get = original; }, { once: true });
  });
  await page.reload();
  await page.addStyleTag({ content: ':root { --safe-top: 59px; --safe-bottom: 34px; }' });

  const guardHeading = page.getByRole('heading', { name: 'Restore your recovery codes', exact: true });
  const guardButton = page.getByRole('button', { name: 'Retry restoring recovery codes', exact: true });
  const guardAlert = page.getByRole('alert').first();
  await expect(guardHeading).toBeVisible();
  expect((await guardHeading.boundingBox())!.x).toBe(16);
  expect((await guardButton.boundingBox())!.x).toBe(16);
  expect((await guardHeading.boundingBox())!.y).toBeGreaterThanOrEqual(59);
  expect(await guardAlert.evaluate(el => getComputedStyle(el).color)).toBe(
    await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--danger)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }),
  );

  await page.evaluate(() => window.dispatchEvent(new Event('guard-read-ok')));
  await guardButton.click();
  await expect(page.getByTestId('recovery-codes')).toBeVisible();
  await page.getByLabel('I saved these codes', { exact: true }).check();
  await page.getByRole('button', { name: 'Continue to table', exact: true }).click();

  await newSession(page, 'Signout layout check');
  const player = await addPlayer(page, 'Maya');
  await openMoney(page, player.id);
  await typeInput(page.getByTestId('money-amount'), '50');
  await expect.poll(() => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('poker-banker');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const req = db.transaction('drafts').objectStore('drafts').count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally { db.close(); }
  })).toBeGreaterThan(0);
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    (window as unknown as { __origPut?: typeof original }).__origPut = original;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (this.name === 'drafts') throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    };
  });
  await typeInput(page.getByTestId('money-amount'), '60');
  await expect(page.getByRole('button', { name: 'Retry saving draft', exact: true })).toBeVisible();
  await keepMoneyDraft(page);
  await page.getByRole('button', { name: 'Players', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.addStyleTag({ content: ':root { --safe-top: 59px; --safe-bottom: 34px; }' });

  const dialog = page.getByRole('dialog', { name: 'Sign out', exact: true });
  const discard = dialog.getByLabel('Discard unsent entries and drafts', { exact: true });
  const confirm = dialog.getByRole('button', { name: 'Confirm sign out', exact: true });
  await expect(discard).toBeVisible();
  await expect(confirm).toBeDisabled();
  const signoutBox = await confirm.boundingBox();
  expect(signoutBox!.x).toBe(16);
  expect(Math.round(signoutBox!.height)).toBe(48);
  expect(signoutBox!.y + signoutBox!.height).toBeLessThanOrEqual(568 - 34 + 1);
  expect(await dialog.evaluate(sheet => [...sheet.querySelectorAll('*')].filter(el =>
    /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1).length)).toBeLessThanOrEqual(1);
  await discard.check();
  await expect(confirm).toBeEnabled();

  await page.route('**/api/auth/logout', async route => {
    const response = await route.fetch();
    await page.evaluate(async () => {
      const orig = (window as unknown as { __origPut?: typeof IDBObjectStore.prototype.put }).__origPut;
      if (orig) IDBObjectStore.prototype.put = orig;
      const banker = JSON.parse(localStorage.getItem('pb-banker') ?? 'null') as { id?: string } | null;
      if (!banker?.id) return;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('poker-banker');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('drafts', 'readwrite');
          tx.objectStore('drafts').put({ key: `${banker.id}/retained-late-draft`, banker_id: banker.id, value: { note: 'late' }, version: 1, updated_at: Date.now() });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    });
    await route.fulfill({ response });
  }, { times: 1 });
  await confirm.click();

  const authMain = page.locator('main.auth');
  const retainedAlert = authMain.getByRole('alert').filter({ hasText: 'Signed out. New local work was retained.' });
  await expect(retainedAlert).toBeVisible();
  const alertBox = (await retainedAlert.boundingBox())!;
  expect(alertBox.x).toBe(16);
  expect(alertBox.y).toBeGreaterThanOrEqual(59);
  expect(await retainedAlert.evaluate(el => getComputedStyle(el).color)).toBe(
    await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--danger)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }),
  );

  const draftWarning = authMain.locator('[role="status"]').filter({ hasText: 'Not saved on this device' });
  await expect(draftWarning).toBeVisible();
  expect(await page.locator('.auth-status').getByText('Not saved on this device').count()).toBe(0);
  const warningBox = (await draftWarning.boundingBox())!;
  expect(warningBox.x).toBe(16);
  expect(await draftWarning.evaluate(el => getComputedStyle(el).position)).not.toBe('sticky');
});
