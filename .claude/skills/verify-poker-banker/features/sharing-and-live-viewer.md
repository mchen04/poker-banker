# Sharing and live viewer

A banker shares one session through a private read-only link. A fresh logged-out viewer sees saved updates, cannot navigate private history or mutate the bank, and loses access when the link rotates or is disabled.

## Sub-features

- `sharing-enable` creates a link for one open session.
- `sharing-copy` invokes Copy link and distinguishes success from clipboard fallback.
- `sharing-viewer` opens the token in a fresh logged-out context without banker controls.
- `sharing-live` shows a uniquely identifiable confirmed save within three seconds.
- `sharing-rotate-disable` invalidates both old and disabled tokens.
- `sharing-scope` exposes only the shared session and no private roster/history/report.

## How to get to it (user POV)

- Choose `Share session` beside the table title, then `Enable sharing`. The menu still opens the same review.
- Choose `Copy link` in the pinned sheet footer. `Rotate link` requires `Confirm rotate`; `Disable sharing` requires `Confirm disable`. `Keep link` or `Keep sharing` cancels the pending change.
- Open the Viewer link in a fresh logged-out context. The viewer shows a quiet `View only · <time>` line, shared totals, players and Activity, viewer-only offline status, `Unable to load this session` with `Retry` on network failure, and a flat `This viewer link isn’t available` state after rotation, disable or session deletion.

## Driving it with Playwright

Preconditions:

- Doctor succeeds. The owned banker is online and can create two sessions.
- The viewer context starts without the banker's cookies; only the generated session link is passed to it.

- **Share, watch and revoke.** Save as `.cache/verify-sharing.ts`, then run `.claude/skills/verify-poker-banker/scripts/verify.sh recipe .cache/verify-sharing.ts --run RUN_ID --context iphone-webkit`. Retain both viewer and banker evidence.

```ts
import { writeFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { newContextLike, addPlayer, menu, money, newSession, switchSession, workspaceReady } from '../e2e/helpers';
import type { RecipeContext } from '../.claude/skills/verify-poker-banker/scripts/control';

export default async function ({ page, browser, baseURL, runId, evidence, step }: RecipeContext) {
  await page.goto('/');
  await workspaceReady(page);
  const shared = await newSession(page, 'Verify shared game');
  const player = await addPlayer(page, `Share ${runId.slice(-8)}`);
  await money(page, player.id, '40', { method: 'venmo' });
  await newSession(page, 'Verify private other game');
  await switchSession(page, shared.session.id);
  await page.getByRole('button', { name: 'Share session', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Share session' })).toBeVisible();
  await step('sharing-before-enable');
  await page.getByRole('button', { name: 'Enable sharing', exact: true }).click();
  const link = await page.getByLabel('Viewer link', { exact: true }).inputValue();
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText(/Link copied|Select the viewer link and copy it/);
  await page.getByRole('button', { name: 'Close sheet', exact: true }).click();
  const viewerContext = await newContextLike(page, browser, baseURL);
  try {
    const viewer = await viewerContext.newPage();
    await viewer.goto(link);
    await expect(viewer.getByText(/View only · /)).toBeVisible();
    await expect(viewer.getByTestId('activity')).toContainText('Venmo');
    await expect(viewer.getByText('Verify private other game', { exact: false })).toHaveCount(0);
    await expect(viewer.locator('.session-heading button')).toHaveCount(0);
    for (const name of ['Add player', 'Buy-in', 'Session menu', 'Players', 'Switch session', 'Sessions', 'Ask']) await expect(viewer.getByRole('button', { name, exact: true })).toHaveCount(0);
    expect((await viewer.request.get(`${baseURL}/api/sessions`)).status()).toBe(401);
    expect((await viewer.request.get(`${baseURL}/api/players/${player.id}/report`)).status()).toBe(401);
    const blocked = await viewer.request.post(`${baseURL}/api/sessions/${shared.session.id}/entries`, { headers: { origin: baseURL }, data: {} });
    expect(blocked.status()).toBe(401);
    await step('sharing-banker-save-before');
    await money(page, player.id, '5', { method: 'venmo' });
    const confirmedAt = Date.now();
    await expect(viewer.getByTestId(`player-${player.id}`)).toContainText('Bought $45.00', { timeout: 3000 });
    const delay = Date.now() - confirmedAt;
    expect(delay).toBeLessThan(3000);
    await viewer.screenshot({ path: `${evidence}/sharing-viewer-live.png` });
    await writeFile(`${evidence}/sharing-viewer-live.aria.txt`, await viewer.locator('body').ariaSnapshot());
    await menu(page, 'Share');
    await page.getByRole('button', { name: 'Copy link', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('status')).toHaveText(/Link copied|Select the viewer link and copy it\./);
    const copyResult = await page.getByRole('dialog').getByRole('status').textContent();
    await step('sharing-copy-result');
    await page.getByRole('button', { name: 'Rotate link', exact: true }).click();
    await expect(page.getByLabel('Viewer link', { exact: true })).toHaveValue(link);
    await expect(page.getByRole('alertdialog', { name: 'Rotate viewer link', exact: true })).toBeVisible();
    await step('sharing-rotate-before-confirmation');
    await page.getByRole('button', { name: 'Confirm rotate', exact: true }).click();
    await expect(page.getByLabel('Viewer link', { exact: true })).not.toHaveValue(link);
    const rotated = await page.getByLabel('Viewer link', { exact: true }).inputValue();
    await viewer.reload();
    await expect(viewer.getByRole('heading', { name: 'This viewer link isn’t available' })).toBeVisible();
    await expect(viewer.getByText('Ask the banker for a current link.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Disable sharing', exact: true }).click();
    await expect(page.getByLabel('Viewer link', { exact: true })).toHaveValue(rotated);
    await expect(page.getByRole('alertdialog', { name: 'Disable viewer link', exact: true })).toBeVisible();
    await step('sharing-disable-before-confirmation');
    await page.getByRole('button', { name: 'Confirm disable', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Enable sharing', exact: true })).toBeVisible();
    await viewer.goto(rotated);
    await expect(viewer.getByRole('heading', { name: 'This viewer link isn’t available' })).toBeVisible();
    await expect(viewer.getByText('Ask the banker for a current link.', { exact: true })).toBeVisible();
    await viewer.screenshot({ path: `${evidence}/sharing-viewer-revoked.png` });
    await writeFile(`${evidence}/sharing-proof.json`, JSON.stringify({ viewerDelayAfterConfirmationMs: delay, copyResult, loggedOutPrivateStatus: 401, mutationStatus: blocked.status(), rotatedAndDisabledUnavailable: true }, null, 2));
    await step('sharing-disabled-result');
  } finally { await viewerContext.close(); }
}
```

## Gotchas

- A viewer that inherited banker cookies does not prove read-only logged-out access.
- Copy link may show a fallback because clipboard permission is unavailable. Record that fallback; do not call it a successful clipboard write.
- Sharing changes are disabled for closed games. Reopen through the normal flow before changing a link.
- The three-second check starts after the banker sees confirmation; it is a journey assertion, not a benchmark of end-to-end input latency.
- Viewer tokens are bearer links. Keep verification evidence private even though its game contains only synthetic data.
