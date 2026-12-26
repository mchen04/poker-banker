import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { SessionState } from '../src/domain/session';
import { test, expect } from './fixtures';
import { call, createAccount, fixtureSession, money, workspaceReady } from './helpers';
import { typeInput } from './input';

async function inspectVisibleOverlaps(page: Page, selector: string) {
  return page.evaluate(rowSelector => new Promise<{ count: number; overlaps: string[]; emptyVisible: string[] }>(resolve => {
    requestAnimationFrame(() => {
      const elements = [...document.querySelectorAll<HTMLElement>(rowSelector)];
      const visible = elements
        .map((el, index) => ({
          index,
          id: el.dataset.testid ?? el.dataset.player ?? el.querySelector('h3')?.textContent?.trim() ?? `row-${index}`,
          rect: el.getBoundingClientRect(),
          text: (el.textContent ?? '').trim(),
        }))
        .filter(item => item.rect.bottom > 0 && item.rect.top < window.innerHeight);

      const overlaps: string[] = [];
      const emptyVisible: string[] = [];
      for (const item of visible) {
        if (item.rect.height < 20 || !item.text) emptyVisible.push(`${item.id}(h=${Math.round(item.rect.height)})`);
      }
      for (let i = 1; i < visible.length; i++) {
        const prev = visible[i - 1]!;
        const curr = visible[i]!;
        if (curr.rect.top < prev.rect.bottom - 0.5) {
          overlaps.push(`${prev.id}[${Math.round(prev.rect.top)}..${Math.round(prev.rect.bottom)}] vs ${curr.id}[${Math.round(curr.rect.top)}..${Math.round(curr.rect.bottom)}]`);
        }
      }
      resolve({ count: visible.length, overlaps, emptyVisible });
    });
  }), selector);
}

test('long open table keeps untouched rows stable on save, scrolls with zero overlap, preserves scroll across reload, and clears scroll on sign-out', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 393, height: 852 });
  await createAccount(page);

  const playerNames = Array.from({ length: 25 }, (_, i) => `Table Player ${String(i + 1).padStart(2, '0')}`);
  let state = await call<SessionState>(page, '/sessions', 'POST', {
    op_id: randomUUID(),
    name: 'Long Friday Table',
    played_on: '2026-11-10',
    currency: 'USD',
    location: 'Home',
    game: 'NLH',
    big_blind_minor: '200',
    new_player_names: playerNames,
  });
  const sessionId = state.session.id;
  for (let i = 0; i < 60; i++) {
    const player = state.players[i % state.players.length]!;
    state = await call<SessionState>(page, `/sessions/${sessionId}/entries`, 'POST', {
      op_id: randomUUID(),
      player_id: player.id,
      kind: 'buy_in',
      amount_minor: '5000',
      paid_now: false,
      occurred_at: new Date(Date.UTC(2026, 10, 10, 1, 0, i)).toISOString(),
      note: `Entry ${i + 1}`,
    });
  }

  await page.goto(`/?session=${sessionId}`);
  await workspaceReady(page);
  const activity = page.locator('.session-board').getByTestId('activity');
  await expect(page.locator('.players > .player-card')).toHaveCount(25);
  await expect(activity.getByRole('listitem')).toHaveCount(60);

  const firstPlayer = state.players[0]!;
  const untouchedPlayerIds = state.players.slice(1).map(p => p.id);
  const untouchedEntryIds = state.entries.map(e => e.id);

  await page.evaluate(({ playerIds, entryIds }) => {
    const win = window as unknown as { __tableMutations: string[]; __tableObserver?: MutationObserver };
    win.__tableMutations = [];
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        const card = target?.closest<HTMLElement>('[data-player]');
        if (card?.dataset.player && playerIds.includes(card.dataset.player)) {
          win.__tableMutations.push(`player:${card.dataset.player}:${record.type}`);
        }
        const entry = target?.closest<HTMLElement>('li[data-testid^="entry-"]');
        const entryId = entry?.dataset.testid?.replace(/^entry-/, '');
        if (entryId && entryIds.includes(entryId)) {
          win.__tableMutations.push(`entry:${entryId}:${record.type}`);
        }
      }
    });
    const board = document.querySelector('.session-board')!;
    observer.observe(board, { subtree: true, childList: true, characterData: true, attributes: true });
    win.__tableObserver = observer;
  }, { playerIds: untouchedPlayerIds, entryIds: untouchedEntryIds });

  await money(page, firstPlayer.id, '40', { paid: false });
  await expect(activity.getByRole('listitem')).toHaveCount(61);
  await expect(page.getByTestId(`player-${firstPlayer.id}`)).toContainText('$190.00');

  const mutations = await page.evaluate(() => {
    const win = window as unknown as { __tableMutations: string[]; __tableObserver?: MutationObserver };
    win.__tableObserver?.disconnect();
    return win.__tableMutations;
  });
  expect(mutations).toEqual([]);

  const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
  expect(maxScroll).toBeGreaterThan(2500);
  const steps = 10;
  for (let step = 0; step <= steps; step++) {
    const y = Math.round((maxScroll * step) / steps);
    await page.evaluate(pos => window.scrollTo(0, pos), y);
    const playerCheck = await inspectVisibleOverlaps(page, '.players > .player-card');
    const activityCheck = await inspectVisibleOverlaps(page, '.session-board [data-testid="activity"] .entry-list > li');
    expect(playerCheck.overlaps, `player overlaps at y=${y}`).toEqual([]);
    expect(activityCheck.overlaps, `activity overlaps at y=${y}`).toEqual([]);
    expect(activityCheck.emptyVisible, `empty visible activity rows at y=${y}`).toEqual([]);
  }

  const targetY = Math.min(Math.round(maxScroll * 0.65), maxScroll - 200);
  await page.evaluate(pos => window.scrollTo(0, pos), targetY);
  await page.waitForTimeout(220);
  const anchorBefore = await page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('.session-board [data-testid="activity"] .entry-list > li[data-testid^="entry-"]')];
    const match = rows.find(row => row.getBoundingClientRect().bottom > 40);
    return {
      y: Math.round(window.scrollY),
      testId: match?.dataset.testid ?? null,
      top: match ? Math.round(match.getBoundingClientRect().top) : null,
      savedKeys: Object.keys(sessionStorage).filter(k => k.startsWith('pb-scroll:')),
    };
  });
  expect(anchorBefore.y).toBeGreaterThan(1000);
  expect(anchorBefore.testId).toBeTruthy();
  expect(anchorBefore.savedKeys.length).toBeGreaterThan(0);

  await page.reload();
  await workspaceReady(page);
  await expect(activity.getByRole('listitem')).toHaveCount(61);
  // Wait past WebKit's delayed ~0.3 s native scroll restoration window before asserting final scroll position.
  await page.waitForTimeout(450);

  const afterReload = await page.evaluate(testId => {
    const anchor = testId ? document.querySelector<HTMLElement>(`.session-board [data-testid="${testId}"]`) : null;
    const rect = anchor?.getBoundingClientRect();
    return {
      y: Math.round(window.scrollY),
      restoration: history.scrollRestoration,
      anchorInViewport: rect ? rect.bottom > 0 && rect.top < window.innerHeight : false,
      anchorTop: rect ? Math.round(rect.top) : null,
    };
  }, anchorBefore.testId);
  expect(afterReload.restoration).toBe('manual');
  expect(afterReload.y).toBeGreaterThan(1000);
  expect(afterReload.anchorInViewport).toBe(true);
  expect(Math.abs(afterReload.anchorTop! - anchorBefore.top!)).toBeLessThanOrEqual(48);

  const focusedRow = activity.getByTestId(anchorBefore.testId!).getByRole('button');
  await focusedRow.focus();
  await expect(focusedRow).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Edit entry', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm sign out', exact: true }).click();
  await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
  const remainingScrollKeys = await page.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith('pb-scroll:')));
  expect(remainingScrollKeys).toEqual([]);
});

test('long multi-month Player Report switches to Month grouping and filters with zero overlapping rows', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 393, height: 852 });
  await createAccount(page);

  let playerId: string | undefined;
  for (let month = 1; month <= 12; month++) {
    const mm = String(month).padStart(2, '0');
    const first = await fixtureSession(page, playerId, {
      name: `Month ${mm} Home`,
      day: `2026-${mm}-08`,
      result: String(month * 1000),
      hours: 2,
      blind: '200',
      expense: '200',
      location: 'Home',
      game: 'NLH',
    });
    if (!playerId) {
      playerId = first.players[0]!.id;
      await call(page, `/players/${playerId}`, 'PATCH', { op_id: randomUUID(), display_name: 'Maya' });
    }
    await fixtureSession(page, playerId, {
      name: `Month ${mm} Club`,
      day: `2026-${mm}-20`,
      result: String(-(month * 500)),
      hours: 1,
      blind: '100',
      expense: '100',
      location: 'Club',
      game: 'PLO',
    });
  }

  await page.reload();
  await workspaceReady(page);
  await page.getByRole('navigation', { name: 'Table navigation', exact: true }).getByRole('button', { name: 'Players', exact: true }).click();
  await page.getByTestId(`roster-player-${playerId}`).click();
  await expect(page.getByTestId('player-report')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText('+$390.00');

  await page.getByRole('button', { name: 'Month', exact: true }).click();
  await expect(page.locator('.report-bucket')).toHaveCount(12);
  await expect(page.getByRole('heading', { name: 'December 2026 · USD', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'January 2026 · USD', exact: true })).toBeVisible();

  const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - window.innerHeight));
  expect(maxScroll).toBeGreaterThan(1500);
  for (let step = 0; step <= 8; step++) {
    const y = Math.round((maxScroll * step) / 8);
    await page.evaluate(pos => window.scrollTo(0, pos), y);
    const bucketCheck = await inspectVisibleOverlaps(page, '.report-bucket');
    const sessionCheck = await inspectVisibleOverlaps(page, '.player-report .flat-list > li');
    expect(bucketCheck.overlaps, `report bucket overlaps at y=${y}`).toEqual([]);
    expect(sessionCheck.overlaps, `report session overlaps at y=${y}`).toEqual([]);
    expect(bucketCheck.emptyVisible, `empty report buckets at y=${y}`).toEqual([]);
  }

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole('button', { name: 'Filter · Off', exact: true }).click();
  await typeInput(page.getByLabel('Filter location', { exact: true }), 'Home');
  await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
  await expect(page.getByTestId('active-report-filters')).toContainText('Location Home');
  await expect(page.locator('.report-bucket')).toHaveCount(12);
  const dec = page.getByRole('heading', { name: 'December 2026 · USD', exact: true }).locator('..');
  await expect(dec.getByTestId('report-profit_loss_minor').locator('dd')).toHaveText('+$120.00');
  const filteredCheck = await inspectVisibleOverlaps(page, '.report-bucket');
  expect(filteredCheck.overlaps).toEqual([]);
});
