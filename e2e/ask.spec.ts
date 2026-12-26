import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test as base, expect } from '@playwright/test';
import { ownedMain } from '../scripts/owned-command';
import { closeOwnedServer, trackOwnedServer } from '../scripts/close-server';
import { playwrightBrowserLaunchOptions, spawnOwned } from '../scripts/owned-process';
import { addPlayer, call, current, money, newSession, newContextLike, password, share, signOut, workerReady, workspaceReady } from './helpers';
import { buildRelease } from './global-setup';
import { typeInput } from './input';
import type { SessionState } from '../src/domain/session';

type FakeRouterHandler = (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => Promise<void> | void;
type AskFixture = { baseURL: string; allowedUser: string; setRouter: (handler: FakeRouterHandler) => void; setRouterDown: (down: boolean) => void };

async function freePort() {
  const s = createNetServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>(r => s.close(() => r()));
  return port;
}

const sseChunk = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const finishSse = (res: ServerResponse, chunks: unknown[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-model': 'claude-opus-5-6' });
  for (const c of chunks) res.write(sseChunk(c));
  res.end('data: [DONE]\n\n');
};
const toolTurn = (name: string, args: unknown, text = '') => [
  ...(text ? [{ model: 'claude-opus-5-6', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }] : []),
  { model: 'claude-opus-5-6', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
  { model: 'claude-opus-5-6', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } },
];
const textTurn = (text: string) => [
  { model: 'claude-opus-5-6', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
  { model: 'claude-opus-5-6', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 20 } },
];

const test = base.extend<{ askEnv: AskFixture }>({
  browser: [async ({ playwright, browserName, launchOptions, channel, headless }, use) => ownedMain(async owner => {
    let browser: Awaited<ReturnType<typeof playwright[typeof browserName]['launch']>> | undefined;
    owner.addCleanup('Close ask test browser', 'cleanup', () => browser?.close());
    browser = await owner.launch(async () => browser = await playwright[browserName].launch({ ...launchOptions, channel, headless, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }), playwrightBrowserLaunchOptions(playwright[browserName], launchOptions.executablePath));
    await use(browser);
  }), { scope: 'worker' }],
  askEnv: async ({}, use) => ownedMain(async owner => {
    const allowedUser = `ask-${randomUUID().slice(0, 10)}`;
    let routerDown = false;
    let handler: FakeRouterHandler = (_req, _body, res) => finishSse(res, textTurn('Ready to help.'));
    const openResponses = new Set<ServerResponse>();
    const router = trackOwnedServer(createHttpServer(async (req, res) => {
      openResponses.add(res);
      res.once('close', () => openResponses.delete(res));
      if (req.url === '/v1/models') {
        res.writeHead(routerDown ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(routerDown ? { error: { code: 'router_down' } } : { data: [{ id: 'automatic' }] }));
        return;
      }
      if (routerDown) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); return; }
      const raw = await new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += String(c); }); req.on('end', () => resolve(s)); });
      await handler(req, raw ? JSON.parse(raw) as Record<string, unknown> : {}, res);
    }));
    await new Promise<void>(r => router.listen(0, '127.0.0.1', r));
    owner.addCleanup('Close fake router', 'pool', () => {
      for (const r of openResponses) { try { r.end(); } catch {} }
      return closeOwnedServer(router);
    });
    const routerPort = (router.address() as { port: number }).port;
    const port = await freePort();
    const child = spawnOwned(owner, process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], {
      detached: true,
      env: { ...process.env, PORT: String(port), ASK_ALLOWED_BANKERS: allowedUser, MROUTER_URL: `http://127.0.0.1:${routerPort}`, MROUTER_PASSWORD: randomUUID() },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Server timeout\n${output}`)), 30000);
      child.stdout!.on('data', d => { output += String(d); if (output.includes('Poker banker ready at')) { clearTimeout(t); resolve(); } });
      child.stderr!.on('data', d => { output += String(d); });
      child.once('exit', c => { clearTimeout(t); reject(new Error(`Server exited ${c}\n${output}`)); });
    });
    await use({ baseURL: `https://127.0.0.1:${port}`, allowedUser, setRouter: next => { handler = next; }, setRouterDown: down => { routerDown = down; } });
  }),
  // Bind baseURL to askEnv so Playwright closes page and context before stopping the owned server, matching e2e/fixtures.ts.
  baseURL: async ({ askEnv }, use) => { await use(askEnv.baseURL); },
});

async function signUpNamed(page: Page, baseURL: string, username: string) {
  await page.goto(baseURL);
  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await typeInput(page.getByLabel('Username', { exact: true }), username);
  await typeInput(page.getByLabel('Password', { exact: true }), password);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByTestId('recovery-codes')).toBeVisible();
  await page.getByLabel('I saved these codes', { exact: true }).check();
  await page.getByRole('button', { name: 'Continue to table', exact: true }).click();
  await workspaceReady(page);
  return (await call<{ banker: { id: string; username: string } }>(page, '/auth/me')).banker;
}

async function sendAsk(page: Page, text: string) {
  const input = page.getByLabel('Message Ask', { exact: true });
  await typeInput(input, text);
  await page.getByTestId('ask-send').click();
}

test.describe('Ask routed workflows and faults', () => {
  test.use({ serviceWorkers: 'block' });

test('supports five-slot bar, multi-step ask+change review, folding, alerts, router-down double-tap approve, delete+Undo and responsive layouts', async ({ page, browser, askEnv }) => {
  test.setTimeout(120000);
  await page.goto(`${askEnv.baseURL}/ask`);
  await expect(page.getByLabel('Username', { exact: true })).toBeVisible();
  await expect(page.getByTestId('ask-screen')).toHaveCount(0);

  const otherCtx = await newContextLike(page, browser, askEnv.baseURL);
  try {
    const otherPage = await otherCtx.newPage();
    await signUpNamed(otherPage, askEnv.baseURL, `other-${randomUUID().slice(0, 8)}`);
    const otherNav = otherPage.getByRole('navigation', { name: 'Table navigation', exact: true });
    await expect(otherNav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Players']);
    await otherPage.goto(`${askEnv.baseURL}/ask`);
    await workspaceReady(otherPage);
    await expect(otherPage.getByTestId('ask-screen')).toHaveCount(0);
    await otherNav.getByRole('button', { name: 'Players', exact: true }).click();
    await expect(otherPage.locator('.page-heading').getByRole('button', { name: 'Sessions', exact: true })).toHaveCount(0);
  } finally { await otherCtx.close(); }

  await signUpNamed(page, askEnv.baseURL, askEnv.allowedUser);
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  const thursday = await newSession(page, 'Thursday Night');
  const maya = await addPlayer(page, 'Maya');
  await call(page, `/sessions/${thursday.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: maya.id, kind: 'buy_in', amount_minor: '10000', paid_now: false, occurred_at: null });
  const game = await newSession(page, 'Friday Night');
  await page.getByRole('button', { name: 'Add player', exact: true }).click();
  await typeInput(page.getByLabel('Search players', { exact: true }), 'Maya');
  await page.getByRole('dialog').getByRole('button', { name: 'Maya', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  askEnv.setRouter((_req, body, res) => {
    const msgs = (body.messages as { role: string }[]) ?? [];
    if (msgs.at(-1)?.role === 'tool') {
      finishSse(res, textTurn('UNTRUSTED MODEL TOTAL $999.00 should never show over the review.'));
      return;
    }
    finishSse(res, toolTurn('propose', {
      title: 'Seat two players and log Maya buy-in',
      answer: 'Maya currently owes the bank $100.00 before these changes.',
      steps: [
        { name: 'leo', command: 'seats add', args: { session_id: game.session.id, new_player_name: 'Leo' } },
        { name: 'maya2', command: 'seats add', args: { session_id: game.session.id, new_player_name: 'Maya' } },
        { name: 'buyin', command: 'entries add', args: { session_id: game.session.id, player_id: maya.id, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'venmo', occurred_at: '2026-11-10T20:00:00Z' } },
      ],
    }));
  });

  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByTestId('ask-screen')).toBeVisible();
  await expect.poll(() => new URL(page.url()).pathname).toBe('/ask');
  await sendAsk(page, 'How much does Maya owe, and add Leo, a second Maya, and a $50 Venmo rebuy for Maya');

  const answer = page.getByTestId('ask-answer');
  await expect(answer).toContainText("Assistant's answer, not part of the changes");
  await expect(answer).toContainText('Maya currently owes the bank $100.00 before these changes.');
  await expect(page.getByText('UNTRUSTED MODEL TOTAL $999.00')).toHaveCount(0);
  await expect(page.getByTestId('proposal-alert-duplicate_roster_name')).toBeVisible();
  await expect(page.getByTestId('proposal-alert-timer_auto_start')).toBeVisible();
  const addGroup = page.getByTestId('proposal-group-add');
  await expect(addGroup.locator('details')).not.toHaveAttribute('open', '');
  await expect(addGroup.locator('summary')).toContainText('3 additions');

  for (const [width, height, scheme, fontPct] of [
    [320, 568, 'light', 100], [375, 667, 'dark', 100], [393, 852, 'light', 100], [320, 568, 'light', 200], [1440, 1000, 'dark', 100],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme });
    await page.evaluate(pct => { document.documentElement.style.fontSize = `${pct}%`; }, fontPct);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const approveBox = (await page.getByTestId('proposal-approve').boundingBox())!;
    expect(approveBox.height).toBeGreaterThanOrEqual(44);
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 393, height: 852 });

  await page.reload();
  await expect(page.getByTestId('ask-screen')).toBeVisible();
  await expect(page.getByTestId('ask-answer')).toContainText("Assistant's answer, not part of the changes");
  await expect(page.getByTestId('proposal-approve')).toBeVisible();

  // Bypass the 30s server status cache so router-down state renders immediately after toggling the stub.
  askEnv.setRouterDown(true);
  await page.route('**/api/chat/status', async route => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-PB-Banker-ID': upstream.headers()['x-pb-banker-id'] ?? '' }, body: JSON.stringify({ ...json, online: false, detail: 'Michael Router is unavailable.' }) });
  });
  await page.reload();
  await expect(page.getByText('New replies unavailable', { exact: true }).first()).toBeVisible();
  await expect(page.getByTestId('ask-send')).toBeDisabled();
  let approveCalls = 0;
  page.on('request', req => { if (req.url().endsWith('/api/ops/proposals.approve')) approveCalls++; });
  const approveBtn = page.getByTestId('proposal-approve');
  await expect(approveBtn).toBeEnabled();
  await approveBtn.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(page.getByTestId('proposal-saved')).toContainText('Saved · 3 changes');
  expect(approveCalls).toBe(1);
  await expect(page.getByTestId('ask-answer')).toContainText("Assistant's answer, not part of the changes");

  await nav.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.locator('.session-board').getByText('Leo', { exact: true })).toBeVisible();
  expect((await current(page)).totals.total_in_minor).toBe('5000');
  await nav.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(page.getByTestId('sessions-screen').getByTestId(`session-tab-${game.session.id}`)).toBeVisible();
  await nav.getByRole('button', { name: 'Players', exact: true }).click();
  await expect(page.getByTestId('players-screen').getByText('Leo', { exact: true })).toBeVisible();

  askEnv.setRouterDown(false);
  await page.unroute('**/api/chat/status');
  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await page.reload();
  await expect(page.getByTestId('ask-screen')).toBeVisible();
  askEnv.setRouter((_req, body, res) => {
    const msgs = (body.messages as { role: string }[]) ?? [];
    if (msgs.at(-1)?.role === 'tool') { finishSse(res, textTurn('Proposed removal.')); return; }
    finishSse(res, toolTurn('propose', {
      title: 'Remove Maya from Thursday Night',
      answer: 'Maya has $100.00 unpaid before removal.',
      steps: [{ name: 'rm', command: 'seats remove', args: { session_id: thursday.session.id, player_id: maya.id } }],
    }));
  });
  await sendAsk(page, 'What is Maya unpaid and remove Maya from Thursday Night');
  const delGroup = page.getByTestId('proposal-group-delete').last();
  await expect(delGroup).toBeVisible();
  await expect(delGroup).toContainText('Unsettled: Owes bank $100.00');
  await expect(page.getByTestId('proposal-alert-unsettled_debt_remove').last()).toBeVisible();
  await page.getByTestId('proposal-approve').last().click();
  await expect(page.getByTestId('proposal-saved').last()).toBeVisible();
  await page.getByTestId('proposal-undo').last().click();
  await expect(page.getByRole('heading', { name: 'Undone', exact: true }).last()).toBeVisible();
  await expect(page.getByTestId('ask-answer').last()).toContainText("Assistant's answer, not part of the changes");
  expect((await call<SessionState>(page, `/sessions/${thursday.session.id}`)).players.some(p => p.id === maya.id)).toBe(true);
});

test('handles stale conflict, failed step, expiry, Stop/Continue, lost signal, viewer wall, account_changed, and sign-out zero trace', async ({ page, browser, askEnv }) => {
  test.setTimeout(120000);
  const banker = await signUpNamed(page, askEnv.baseURL, askEnv.allowedUser);
  const game = await newSession(page, 'Saturday Game');
  const sam = await addPlayer(page, 'Sam');
  await money(page, sam.id, '100', { paid: true });
  await money(page, sam.id, '100', { kind: 'Cash out', paid: true });
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByTestId('ask-screen')).toBeVisible();

  const snapBefore = await call<SessionState>(page, `/sessions/${game.session.id}`);
  askEnv.setRouter((_req, body, res) => {
    const msgs = (body.messages as { role: string }[]) ?? [];
    if (msgs.at(-1)?.role === 'tool') { finishSse(res, textTurn('Close ready.')); return; }
    finishSse(res, toolTurn('propose', {
      title: 'Close Saturday Game',
      steps: [{ command: 'sessions close', args: { id: game.session.id, expected_revision: snapBefore.revision } }],
    }));
  });
  await sendAsk(page, 'Close Saturday Game');
  await expect(page.getByTestId('proposal-approve')).toBeVisible();
  // Advance revision while keeping the game balanced so server stale-refresh yields a valid refreshed proposal.
  const bea = (await call<SessionState>(page, `/sessions/${game.session.id}/players`, 'POST', { op_id: randomUUID(), new_player_name: 'Bea' })).players.find(p => p.display_name === 'Bea')!;
  await call(page, `/sessions/${game.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: bea.id, kind: 'buy_in', amount_minor: '5000', paid_now: true, method: 'cash', occurred_at: null });
  await call(page, `/sessions/${game.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: bea.id, kind: 'cash_out', amount_minor: '5000', paid_now: true, method: 'cash', occurred_at: null });
  await page.getByTestId('proposal-approve').click();
  await expect(page.getByText('Records changed before approval', { exact: true })).toBeVisible();
  await page.getByTestId('proposal-approve').click();
  await expect(page.getByTestId('proposal-saved')).toBeVisible();
  expect((await call<SessionState>(page, `/sessions/${game.session.id}`)).session.status).toBe('closed');

  await call(page, `/sessions/${game.session.id}/reopen`, 'POST', { op_id: randomUUID(), reason: 'Continue play' });
  const reopened = await call<SessionState>(page, `/sessions/${game.session.id}`);
  askEnv.setRouter((_req, body, res) => {
    const msgs = (body.messages as { role: string }[]) ?? [];
    if (msgs.at(-1)?.role === 'tool') { finishSse(res, textTurn('Close again.')); return; }
    finishSse(res, toolTurn('propose', {
      title: 'Close Saturday Game again',
      answer: 'All seats looked cashed out when proposed.',
      steps: [{ command: 'sessions close', args: { id: game.session.id, expected_revision: reopened.revision } }],
    }));
  });
  await sendAsk(page, 'Check seats and close Saturday Game');
  await expect(page.getByTestId('proposal-approve').last()).toBeVisible();
  await call(page, `/sessions/${game.session.id}/entries`, 'POST', { op_id: randomUUID(), player_id: bea.id, kind: 'buy_in', amount_minor: '2500', paid_now: false, occurred_at: null });
  await page.getByTestId('proposal-approve').last().click();
  await expect(page.getByText('Step 1 failed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask assistant to fix', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).last().click();
  await expect(page.getByRole('heading', { name: 'Cancelled', exact: true }).last()).toBeVisible();
  await expect(page.getByTestId('ask-answer').last()).toContainText("Assistant's answer, not part of the changes");

  askEnv.setRouter((_req, body, res) => {
    const msgs = (body.messages as { role: string }[]) ?? [];
    if (msgs.at(-1)?.role === 'tool') { finishSse(res, textTurn('Prepared expiry test.')); return; }
    finishSse(res, toolTurn('propose', {
      title: 'Add $10 Sam buy-in', answer: 'Sam is currently seated.',
      steps: [{ command: 'entries add', args: { session_id: game.session.id, player_id: sam.id, kind: 'buy_in', amount_minor: '1000', paid_now: false, occurred_at: null } }],
    }));
  });
  await sendAsk(page, 'Is Sam seated and add $10 buy-in');
  await expect(page.getByTestId('proposal-approve').last()).toBeVisible();
  await page.route('**/api/ops/proposals.approve', route => route.fulfill({
    status: 409, contentType: 'application/json', headers: { 'X-PB-Banker-ID': banker.id },
    body: JSON.stringify({ error: { code: 'proposal_expired', message: 'This proposal expired after 24 hours.' } }),
  }), { times: 1 });
  await page.getByTestId('proposal-approve').last().click();
  await expect(page.getByRole('heading', { name: 'Proposal expired', exact: true }).last()).toBeVisible();
  await expect(page.getByTestId('proposal-approve')).toHaveCount(0);
  await expect(page.getByTestId('ask-answer').last()).toContainText("Assistant's answer, not part of the changes");

  askEnv.setRouter((_req, body, res) => {
    const msgs = (body.messages as { role: string }[]) ?? [];
    if (msgs.at(-1)?.role === 'tool') { finishSse(res, textTurn('Prepared buy-in.')); return; }
    finishSse(res, toolTurn('propose', {
      title: 'Add $25 Sam buy-in',
      steps: [{ command: 'entries add', args: { session_id: game.session.id, player_id: sam.id, kind: 'buy_in', amount_minor: '2500', paid_now: false, occurred_at: null } }],
    }));
  });
  await sendAsk(page, 'Add $25 buy-in for Sam');
  await expect(page.getByTestId('proposal-approve').last()).toBeVisible();
  const seenOpIds: string[] = [];
  let dropOnce = true;
  await page.route('**/api/ops/proposals.approve', async route => {
    const payload = route.request().postDataJSON() as { op_id: string };
    seenOpIds.push(payload.op_id);
    if (dropOnce) {
      dropOnce = false;
      const upstream = await route.fetch();
      expect(upstream.status()).toBe(200);
      await route.fulfill({ status: 502, contentType: 'application/json', headers: { 'X-PB-Banker-ID': upstream.headers()['x-pb-banker-id'] ?? '' }, body: JSON.stringify({ error: { code: 'upstream', message: 'Gateway lost reply' } }) });
      return;
    }
    await route.continue();
  });
  await page.getByTestId('proposal-approve').last().click();
  await expect(page.getByRole('button', { name: 'Retry approve', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry approve', exact: true }).click();
  await expect(page.getByTestId('proposal-saved').last()).toBeVisible();
  expect(seenOpIds).toHaveLength(2);
  expect(seenOpIds[0]).toBe(seenOpIds[1]);
  expect((await call<SessionState>(page, `/sessions/${game.session.id}`)).entries.filter(e => e.player_id === sam.id && e.kind === 'buy_in' && e.amount_minor === '2500')).toHaveLength(1);
  await page.unroute('**/api/ops/proposals.approve');

  let releaseHold!: () => void;
  const holdPromise = new Promise<void>(r => { releaseHold = r; });
  let stopTurnHit = false;
  askEnv.setRouter(async (_req, body, res) => {
    const last = ((body.messages as { content?: string }[]) ?? []).at(-1)?.content ?? '';
    if (last.includes('Continue')) { finishSse(res, textTurn('Continued cleanly.')); return; }
    stopTurnHit = true;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-model': 'claude-opus-5-6' });
    res.write(sseChunk({ model: 'claude-opus-5-6', choices: [{ index: 0, delta: { content: 'Working on it…' }, finish_reason: null }] }));
    await holdPromise;
    res.end();
  });
  await sendAsk(page, 'Take your time checking');
  await expect.poll(() => stopTurnHit).toBe(true);
  await expect(page.getByTestId('ask-stop')).toBeVisible();
  await page.getByTestId('ask-stop').click();
  releaseHold();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByText('Continued cleanly.', { exact: true })).toBeVisible();

  await nav.getByRole('button', { name: 'Table', exact: true }).click();
  const viewerLink = await share(page);
  const viewerCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 393, height: 852 } });
  try {
    const viewerPage = await viewerCtx.newPage();
    await viewerPage.goto(viewerLink);
    await expect(viewerPage.getByTestId('viewer-label')).toBeVisible();
    await expect(viewerPage.getByTestId('ask-screen')).toHaveCount(0);
    await expect(viewerPage.getByRole('navigation')).toHaveCount(0);
    expect((await viewerPage.request.get(`${askEnv.baseURL}/api/chat/status`)).status()).toBe(401);
    expect((await viewerPage.request.post(`${askEnv.baseURL}/api/ops/proposals.list`, { headers: { origin: askEnv.baseURL, 'content-type': 'application/json' }, data: {} })).status()).toBe(401);
  } finally { await viewerCtx.close(); }

  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByTestId('ask-screen')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'pb-banker', newValue: JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', username: 'other' }) })));
  await expect(page.getByRole('heading', { name: 'Account changed', exact: true })).toBeVisible();
  await expect(page.getByTestId('ask-screen')).toHaveCount(0);
  await page.getByRole('button', { name: 'Reload account state', exact: true }).click();
  await workspaceReady(page);
  await signOut(page);
  const trace = await page.evaluate(async () => {
    const ls = Object.entries(localStorage).map(([k, v]) => `${k}=${v}`).join('\n');
    const ss = Object.entries(sessionStorage).map(([k, v]) => `${k}=${v}`).join('\n');
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('poker-banker'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const dump: Record<string, unknown[]> = {};
    for (const store of ['drafts', 'outbox', 'snapshots']) {
      dump[store] = await new Promise<unknown[]>((resolve, reject) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    }
    db.close();
    return { ls, ss, dump };
  });
  const serialized = JSON.stringify(trace);
  expect(serialized).not.toContain('Continued cleanly');
  expect(serialized).not.toContain('Close Saturday Game');
  expect(serialized).not.toContain('proposal');
  expect(trace.dump.drafts).toEqual([]);
  expect(trace.dump.outbox).toEqual([]);
  expect(trace.dump.snapshots).toEqual([]);
});

// Intent (instant Ask and stable navigation): first tap on Ask opens without loading-row flash, server revocations correct saved hints,
// and cold 401 + explicit sign-out wipe pb-ask-<bankerId> without leaking to another banker.
test('opens Ask on first tap without loading rows, corrects revoked hints from server, and wipes pb-ask on cold 401 and sign-out', async ({ page, context, browser, askEnv }) => {
  test.setTimeout(120000);
  const banker = await signUpNamed(page, askEnv.baseURL, askEnv.allowedUser);
  await newSession(page, 'Friday Ask Speed');
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  await expect.poll(() => page.evaluate(id => localStorage.getItem(`pb-ask-${id}`), banker.id)).toBe('1');

  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByTestId('ask-screen')).toBeVisible();
  await sendAsk(page, 'Quick table check');
  await expect(page.getByText('Ready to help.', { exact: true })).toBeVisible();
  await nav.getByRole('button', { name: 'Table', exact: true }).click();
  await workspaceReady(page);

  await page.addInitScript({
    content: `(() => {
      window.__askObs = { slotCounts: [], rowsSkel: 0, watchingTap: false };
      const vis = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
      const sample = () => {
        const n = document.querySelector('nav[aria-label="Table navigation"]');
        const act = document.querySelector('[data-testid="session-bottom-bar"] button');
        if (n) {
          const count = n.querySelectorAll('button').length + (act ? 1 : 0);
          if (window.__askObs.slotCounts.at(-1) !== count) window.__askObs.slotCounts.push(count);
        }
        if (window.__askObs.watchingTap && [...document.querySelectorAll('.roster-list.skeleton')].some(vis)) window.__askObs.rowsSkel++;
      };
      const mo = new MutationObserver(sample);
      const attach = () => { if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true }); sample(); };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
      else attach();
      const loop = () => { sample(); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    })();`,
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await workspaceReady(page);
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  await page.evaluate(() => { (window as unknown as { __askObs: { watchingTap: boolean } }).__askObs.watchingTap = true; });
  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByText('Ready to help.', { exact: true })).toBeVisible();
  const tapObs = await page.evaluate(() => (window as unknown as { __askObs: { slotCounts: number[]; rowsSkel: number } }).__askObs);
  expect(tapObs.slotCounts).toEqual([5]);
  expect(tapObs.rowsSkel).toBe(0);

  // Server stays the sole authority: revoking Ask server-side removes the saved hint and leaves /ask cleanly.
  await page.route('**/api/auth/me*', async route => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    delete json.ask_history;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-PB-Banker-ID': upstream.headers()['x-pb-banker-id'] ?? '' }, body: JSON.stringify({ ...json, ask_allowed: false }) });
  });
  await page.route('**/api/chat/status', async route => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-PB-Banker-ID': upstream.headers()['x-pb-banker-id'] ?? '' }, body: JSON.stringify({ ...json, enabled: true, allowed: false, online: false, reason: 'not_allowed' }) });
  });
  await page.goto(`${askEnv.baseURL}/ask`);
  await workspaceReady(page);
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Players']);
  await expect(page.getByTestId('ask-screen')).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/');
  await expect.poll(() => page.evaluate(id => localStorage.getItem(`pb-ask-${id}`), banker.id)).toBeNull();
  await page.unroute('**/api/auth/me*');
  await page.unroute('**/api/chat/status');

  // Re-establish saved hint, then prove cold-start 401 wipes pb-ask-<bankerId> with other banker keys.
  await page.reload();
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  await expect.poll(() => page.evaluate(id => localStorage.getItem(`pb-ask-${id}`), banker.id)).toBe('1');
  const cookies = await context.cookies();
  const remote = await browser.newContext({ baseURL: askEnv.baseURL, ignoreHTTPSErrors: true });
  try {
    await remote.addCookies(cookies);
    const res = await remote.request.post(`${askEnv.baseURL}/api/auth/logout`, { headers: { origin: askEnv.baseURL, 'content-type': 'application/json' }, data: {} });
    expect(res.status()).toBe(200);
  } finally { await remote.close(); }
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in to table', exact: true })).toBeVisible();
  const keysAfter401 = await page.evaluate(() => Object.keys(localStorage).sort());
  expect(keysAfter401).not.toContain(`pb-ask-${banker.id}`);
  expect(keysAfter401).not.toContain('pb-banker');

  // Sign in again, verify sign-out wipes pb-ask-<bankerId> with zero Ask trace, and another banker never sees Ask.
  await typeInput(page.getByLabel('Username', { exact: true }), askEnv.allowedUser);
  await typeInput(page.getByLabel('Password', { exact: true }), password);
  await page.getByRole('button', { name: 'Sign in to table', exact: true }).click();
  await workspaceReady(page);
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  await expect.poll(() => page.evaluate(id => localStorage.getItem(`pb-ask-${id}`), banker.id)).toBe('1');
  await signOut(page);
  const afterSignOut = await page.evaluate(async () => {
    const ls = Object.entries(localStorage).map(([k, v]) => `${k}=${v}`).join('\n');
    const cacheKeys = await new Promise<string[]>(resolve => {
      const opening = indexedDB.open('poker-banker-cache');
      opening.onerror = () => resolve([]);
      opening.onsuccess = () => {
        const db = opening.result;
        if (!db.objectStoreNames.contains('entries')) { db.close(); resolve([]); return; }
        const req = db.transaction('entries', 'readonly').objectStore('entries').getAllKeys();
        req.onsuccess = () => { db.close(); resolve(req.result.map(String)); };
        req.onerror = () => { db.close(); resolve([]); };
      };
    });
    return { ls, keys: Object.keys(localStorage), cacheKeys };
  });
  expect(afterSignOut.keys).not.toContain(`pb-ask-${banker.id}`);
  expect(afterSignOut.ls).not.toContain('Quick table check');
  expect(afterSignOut.ls).not.toContain('Ready to help.');
  expect(afterSignOut.cacheKeys).toEqual([]);

  await signUpNamed(page, askEnv.baseURL, `other-iso-${randomUUID().slice(0, 8)}`);
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Players']);
});
});

test('keeps Ask hidden and harmless in the browser when MROUTER_URL and MROUTER_PASSWORD are unset', async ({ browser }) => {
  test.setTimeout(60000);
  await ownedMain(async owner => {
    const port = await freePort();
    const user = `norouter-${randomUUID().slice(0, 8)}`;
    const childEnv: Record<string, string | undefined> = { ...process.env, PORT: String(port), ASK_ALLOWED_BANKERS: user };
    delete childEnv.MROUTER_URL; delete childEnv.MICHAEL_ROUTER_URL;
    delete childEnv.MROUTER_PASSWORD; delete childEnv.MICHAEL_ROUTER_PASSWORD;
    delete childEnv.MROUTER_PASSWORD_FILE; delete childEnv.MICHAEL_ROUTER_PASSWORD_FILE;
    const child = spawnOwned(owner, process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], {
      detached: true, env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Server timeout\n${output}`)), 30000);
      child.stdout!.on('data', d => { output += String(d); if (output.includes('Poker banker ready at')) { clearTimeout(t); resolve(); } });
      child.stderr!.on('data', d => { output += String(d); });
      child.once('exit', c => { clearTimeout(t); reject(new Error(`Server exited ${c}\n${output}`)); });
    });
    const baseURL = `https://127.0.0.1:${port}`;
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 393, height: 852 } });
    try {
      const p = await ctx.newPage();
      const banker = await signUpNamed(p, baseURL, user);
      const nav = p.getByRole('navigation', { name: 'Table navigation', exact: true });
      await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Players']);
      await p.goto(`${baseURL}/ask`);
      await workspaceReady(p);
      await expect(p.getByTestId('ask-screen')).toHaveCount(0);
      const st = await call<{ enabled: boolean; allowed: boolean; online: boolean; reason: string }>(p, '/chat/status');
      expect(st).toMatchObject({ enabled: false, allowed: false, online: false, reason: 'not_configured' });
      const streamRes = await p.request.post(`${baseURL}/api/chat/stream`, {
        headers: { origin: baseURL, 'content-type': 'application/json', 'X-PB-Expected-Banker-ID': banker.id },
        data: { message: 'hello' },
      });
      expect(streamRes.status()).toBe(503);
    } finally { await ctx.close(); }
  });
});

test('keeps Ask in its slot offline without queueing outbox items and holds PWA reload while streaming', async ({ page, context, askEnv }) => {
  test.setTimeout(120000);
  await signUpNamed(page, askEnv.baseURL, askEnv.allowedUser);
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await nav.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(page.getByTestId('ask-screen')).toBeVisible();
  await workerReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await context.setOffline(true);
  try {
    await expect(nav.getByRole('button', { name: 'Ask', exact: true })).toBeVisible();
    await expect(page.locator('.ask-offline-notice')).toBeVisible();
    await expect(page.getByTestId('ask-send')).toBeDisabled();
    const outboxCount = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open('poker-banker'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      const items = await new Promise<unknown[]>((resolve, reject) => { const r = db.transaction('outbox').objectStore('outbox').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      db.close();
      return items.length;
    });
    expect(outboxCount).toBe(0);
  } finally { await context.setOffline(false); }

  const initialRelease = await page.locator('meta[name="pb-release"]').getAttribute('content');
  let releaseStream!: () => void;
  const streamGate = new Promise<void>(r => { releaseStream = r; });
  askEnv.setRouter(async (_req, _body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-model': 'claude-opus-5-6' });
    res.write(sseChunk({ model: 'claude-opus-5-6', choices: [{ index: 0, delta: { content: 'Holding update…' }, finish_reason: null }] }));
    await streamGate;
    res.write(sseChunk({ model: 'claude-opus-5-6', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  try {
    await sendAsk(page, 'Hold while streaming');
    await expect(page.getByText('Holding update…')).toBeVisible();
    const releaseB = `ask-hold-${randomUUID().slice(0, 6)}`;
    await buildRelease(releaseB);
    await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration('/'))!.update(); });
    await expect(page.getByTestId('update-reload')).toBeVisible();
    await expect(page.getByTestId('update-reload')).toBeDisabled();
    await expect(page.locator('meta[name="pb-release"]')).toHaveAttribute('content', initialRelease!);
    releaseStream();
    await expect(page.locator('meta[name="pb-release"]')).toHaveAttribute('content', releaseB);
    await expect(page.getByTestId('ask-screen')).toBeVisible();
  } finally {
    releaseStream();
  }
});

// Intent (instant Ask and stable navigation): warm-SW returning Ask-enabled bankers keep all five bottom tabs from frame 1 online and offline
// and open Ask offline without loading rows.
test('keeps all five bottom tabs from frame 1 on warm SW online and offline cold reloads', async ({ page, context, askEnv }) => {
  test.setTimeout(120000);
  const banker = await signUpNamed(page, askEnv.baseURL, askEnv.allowedUser);
  await newSession(page, 'Offline Five Tabs');
  const nav = page.getByRole('navigation', { name: 'Table navigation', exact: true });
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  await expect.poll(() => page.evaluate(id => localStorage.getItem(`pb-ask-${id}`), banker.id)).toBe('1');
  await workerReady(page);
  await page.reload();
  await workspaceReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await page.addInitScript({
    content: `(() => {
      window.__swAskObs = { slotCounts: [], rowsSkel: 0, watchingTap: false };
      const vis = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
      const sample = () => {
        const n = document.querySelector('nav[aria-label="Table navigation"]');
        const act = document.querySelector('[data-testid="session-bottom-bar"] button');
        if (n) {
          const count = n.querySelectorAll('button').length + (act ? 1 : 0);
          if (window.__swAskObs.slotCounts.at(-1) !== count) window.__swAskObs.slotCounts.push(count);
        }
        if (window.__swAskObs.watchingTap && [...document.querySelectorAll('.roster-list.skeleton')].some(vis)) window.__swAskObs.rowsSkel++;
      };
      const mo = new MutationObserver(sample);
      const attach = () => { if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true }); sample(); };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach, { once: true });
      else attach();
      const loop = () => { sample(); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
    })();`,
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Offline Five Tabs', exact: true })).toBeVisible();
  await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
  expect(await page.evaluate(() => (window as unknown as { __swAskObs: { slotCounts: number[] } }).__swAskObs.slotCounts)).toEqual([5]);

  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Offline Five Tabs', exact: true })).toBeVisible();
    await expect(nav.getByRole('button')).toHaveText(['Table', 'Sessions', 'Ask', 'Players']);
    expect(await page.evaluate(() => (window as unknown as { __swAskObs: { slotCounts: number[] } }).__swAskObs.slotCounts)).toEqual([5]);
    await page.evaluate(() => { (window as unknown as { __swAskObs: { watchingTap: boolean } }).__swAskObs.watchingTap = true; });
    await nav.getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(page.locator('.ask-offline-notice')).toBeVisible();
    expect((await page.evaluate(() => (window as unknown as { __swAskObs: { rowsSkel: number } }).__swAskObs)).rowsSkel).toBe(0);
  } finally {
    await context.setOffline(false);
  }
});
