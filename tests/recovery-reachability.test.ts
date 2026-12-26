import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DraftRequest } from '../src/client/data';

const owner = 'banker';
const session = 'session';
const source = readFileSync(new URL('./draft-versions.test.ts', import.meta.url), 'utf8');
function storage() {
  const code = ts.transpileModule(source.slice(source.indexOf('type Row'), source.indexOf('const owner =')) + '\nreturn sharedStorage();', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return Function('vi', code)(vi) as { draft: (key: string) => unknown };
}
const kinds = [
  ...['buy_in', 'cash_out', 'payment_in', 'payment_out', 'expense'].map(kind => ({ kind, path: `/api/sessions/${session}/entries`, method: 'POST', body: { kind, player_id: 'player', amount_minor: '5000', ...(kind === 'buy_in' || kind.startsWith('payment') ? { method: 'cash' } : {}), occurred_at: null } })),
  { kind: 'add-player', path: `/api/sessions/${session}/players`, method: 'POST', body: { new_player_name: 'Recovered player' } },
  { kind: 'new-session', path: '/api/sessions', method: 'POST', body: { name: 'Recovered game', currency: 'USD', played_on: '2026-11-11' } },
  { kind: 'settings', path: `/api/sessions/${session}`, method: 'PATCH', body: { location: 'Recovered location' } },
  { kind: 'timing', path: `/api/sessions/${session}/timing`, method: 'PATCH', body: { started_at: '2026-11-11T12:00:00.000Z', ended_at: null } },
  { kind: 'close', path: `/api/sessions/${session}/close`, method: 'POST', body: { expected_revision: '7', accept_discrepancy_minor: '0' } },
  { kind: 'reopen', path: `/api/sessions/${session}/reopen`, method: 'POST', body: { reason: 'Recovered reason' } },
  { kind: 'share', path: `/api/sessions/${session}/share`, method: 'POST', body: { action: 'rotate' } },
  { kind: 'start', path: `/api/sessions/${session}/start`, method: 'POST', body: {} },
  { kind: 'correction', path: `/api/sessions/${session}/entries/entry/void`, method: 'POST', body: { reason: 'Pure void' } },
  { kind: 'player-create', path: '/api/players', method: 'POST', body: { display_name: 'Recovered reusable player' } },
  { kind: 'rename', path: '/api/players/player', method: 'PATCH', body: { display_name: 'Recovered name' } },
  { kind: 'legacy-command', path: `/api/sessions/${session}/legacy-command`, method: 'POST', body: { detail: 'Recovered legacy value' } },
] as const;

beforeEach(() => {
  vi.resetModules();
  storage();
  const events = new EventTarget();
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval, dispatchEvent: events.dispatchEvent.bind(events), addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/auth/me'
    ? Response.json({ banker: { id: owner, username: owner } }, { headers: { 'X-PB-Banker-ID': owner } })
    : Response.json({ error: { code: 'idempotency_mismatch', message: 'Review the saved operation' } }, { status: 409, headers: { 'X-PB-Banker-ID': owner } })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it.each(kinds)('makes a source-less recovered $kind visible with its complete request', async operation => {
  const data = await import('../src/client/data');
  const body = { ...operation.body, op_id: crypto.randomUUID() };
  await data.enqueue({ banker_id: owner, session_id: session, path: operation.path, method: operation.method as 'POST' | 'PATCH', label: operation.kind, body });
  const stop = data.syncOutbox(owner, () => {}, () => {});
  try { await vi.waitFor(async () => expect(await data.listOutbox(owner)).toEqual([])); }
  finally { stop(); }
  const recovered = await data.listRecoveredDrafts(owner);
  expect(recovered).toHaveLength(1);
  expect(recovered[0]).toMatchObject({ request: { path: operation.path, method: operation.method, body: operation.body } });
  expect(await data.listRecoveredDrafts('other-account')).toEqual([]);
});

it('keeps a mismatched ordinary form reachable after reload', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'reopen');
  const value = { op_id: crypto.randomUUID(), reason: 'Continue the game' };
  const request: DraftRequest = { path: `/api/sessions/${session}/reopen`, method: 'POST', body: value };
  await data.writeDraft(key, value);
  await data.prepareDraftSubmission(key, value, request);
  await expect(data.replaySubmittedDraft(key)).rejects.toMatchObject({ code: 'idempotency_mismatch' });
  vi.resetModules();
  const reopened = await import('../src/client/data');
  expect(await reopened.listRecoveredDrafts(owner)).toEqual([expect.objectContaining({ key, value: expect.objectContaining({ reason: value.reason }), request: expect.objectContaining({ path: request.path }) })]);
});

it.each([
  ['60.00', '6000'], ['12.5', '1250'], ['.75', '75'], ['$1,234.56', '123456'],
  ['$90,071,992,547,409.93', '9007199254740993'],
])('resubmits the current recovered amount %s exactly rather than the earlier operation amount', async (amount, amountMinor) => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'buy_in', 'player');
  const request = { path: `/api/sessions/${session}/entries`, method: 'POST', body: { op_id: 'old', player_id: 'player', kind: 'buy_in', amount_minor: '1000', paid_now: true, method: 'cash', occurred_at: null } };
  await data.writeDraft(key, { op_id: 'fresh', amount: '50.00', kind: 'buy_in', paid_now: true, method: 'cash', occurred_at: '', __recovered_occurred_at: null, __operation_conflict: 'Review', __recovery_request: request, __recovery_currency: 'USD' });
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovery.request?.body).toMatchObject({ amount_minor: '5000', occurred_at: null });
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/auth/me' ? { banker: { id: owner, username: owner } } : { ok: true }, { headers: { 'X-PB-Banker-ID': owner } })));
  await data.editRecoveredDraft(recovery, { ...(recovery.value as object), amount }, 'submit');
  const sends = vi.mocked(fetch).mock.calls.filter(([path]) => path !== '/api/auth/me');
  expect(sends).toHaveLength(1);
  expect(JSON.parse(String(sends[0]![1]?.body))).toMatchObject({ amount_minor: amountMinor, occurred_at: null });
  expect(await data.listRecoveredDrafts(owner)).toEqual([]);
});

it.each([
  ['1.005', 'Enter no more than 2 decimal places for USD.'],
  ['92233720368547758.08', 'Enter $92,233,720,368,547,758.07 or less.'],
])('keeps the complete recovered draft when amount %s needs correction', async (amount, message) => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'buy_in', 'player');
  const request = { path: `/api/sessions/${session}/entries`, method: 'POST', body: { op_id: 'old', player_id: 'player', kind: 'buy_in', amount_minor: '1000', paid_now: true, method: 'cash', occurred_at: null } };
  const value = { op_id: 'fresh', amount, kind: 'buy_in', paid_now: true, method: 'cash', note: 'Keep this note', occurred_at: '', __recovered_occurred_at: null, __operation_conflict: 'Review', __recovery_request: request, __recovery_currency: 'USD' };
  await data.writeDraft(key, value);
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovery.request).toBeUndefined();
  expect(recovery.request_error).toBe(message);
  await expect(data.editRecoveredDraft(recovery, recovery.value, 'submit')).rejects.toThrow(message);
  expect(await data.readDraft(key)).toEqual(value);
  expect(await data.listSubmittedDrafts(owner)).toEqual([]);
  expect(await data.listOutbox(owner)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['save', 'discard', 'submit'] as const)('rejects a stale recovered %s before changing a newer draft or sending', async action => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'reopen');
  const value = { op_id: 'fresh', reason: 'Recovered reason', __operation_conflict: 'Review', __recovery_request: { path: `/api/sessions/${session}/reopen`, method: 'POST', body: { op_id: 'old', reason: 'Old reason' } } };
  await data.writeDraft(key, value);
  const stale = (await data.listRecoveredDrafts(owner))[0]!;
  await data.writeDraft(key, { ...value, reason: 'Newer reason' });
  await expect(data.editRecoveredDraft(stale, stale.value, action)).rejects.toBeInstanceOf(data.DraftConflictError);
  expect((await data.readDraft<{ reason: string }>(key))?.reason).toBe('Newer reason');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([401, 403, 431, 503])('keeps a %s resubmission frozen with its exact edited request', async status => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'share');
  const value = { op_id: 'fresh', action: 'enable', __operation_conflict: 'Review', __recovery_request: { path: `/api/sessions/${session}/share`, method: 'POST', body: { op_id: 'old', action: 'enable' } } };
  await data.writeDraft(key, value);
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/auth/me' ? Response.json({ banker: { id: owner, username: owner } }, { headers: { 'X-PB-Banker-ID': owner } }) : Response.json({ error: { code: 'invalid_request', message: 'Unconfirmed result' } }, { status, headers: status === 401 || status === 403 ? { 'X-PB-Banker-ID': owner } : {} })));
  await expect(data.editRecoveredDraft(recovery, { ...value, action: 'rotate' }, 'submit')).rejects.toThrow();
  const submitted = await data.listSubmittedDrafts(owner);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]!.request.body).toMatchObject({ action: 'rotate' });
  expect(await data.listRecoveredDrafts(owner)).toEqual([]);
});

it('exposes an unknown reserved legacy draft without inventing a resubmission endpoint', async () => {
  const data = await import('../src/client/data');
  const key = `${owner}/_operations/uncertain/legacy`;
  await data.writeDraft(key, 'Preserved legacy text');
  const recoveries = await data.listRecoveredDrafts(owner);
  expect(recoveries).toHaveLength(1);
  expect(recoveries[0]).toMatchObject({ key, value: { saved_value: 'Preserved legacy text' }, request: undefined });
  await expect(data.editRecoveredDraft(recoveries[0]!, recoveries[0]!.value, 'discard')).rejects.toThrow(/may already be saved/i);
  await data.editRecoveredDraft(recoveries[0]!, recoveries[0]!.value, 'discard', () => true, true);
  expect(await data.listRecoveredDrafts(owner)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps edits to amount and time fields on an unknown legacy request', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'legacy-command');
  const request = { path: `/api/sessions/${session}/legacy-command`, method: 'POST', body: { op_id: 'old', amount_minor: '1000', occurred_at: null } };
  await data.writeDraft(key, { op_id: 'fresh', amount_minor: '5000', occurred_at: '2026-11-11T12:00:00.000Z', __operation_conflict: 'Review', __recovery_request: request });
  expect((await data.listRecoveredDrafts(owner))[0]!.request?.body).toMatchObject({ amount_minor: '5000', occurred_at: '2026-11-11T12:00:00.000Z' });
});

it.each(['buy_in', 'correction'])('can explicitly restore currency before resubmitting an edited %s amount', async form => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, form);
  const request = { path: form === 'correction' ? `/api/sessions/${session}/entries/entry/void` : `/api/sessions/${session}/entries`, method: 'POST', body: { op_id: 'old', ...(form === 'correction' ? { replacement_amount_minor: '1000' } : { kind: 'buy_in', amount_minor: '1000', paid_now: false, occurred_at: null }) } };
  await data.writeDraft(key, { op_id: 'fresh', amount: '50.00', __operation_conflict: 'Review', __recovery_request: request });
  const blocked = (await data.listRecoveredDrafts(owner))[0]!;
  expect(blocked.request).toBeUndefined();
  expect(blocked.request_error).toMatch(/currency is unavailable/i);
  await data.editRecoveredDraft(blocked, { ...(blocked.value as object), __recovery_currency: 'USD' }, 'save');
  const reviewed = (await data.listRecoveredDrafts(owner))[0]!;
  expect(reviewed.request?.body).toMatchObject(form === 'correction' ? { replacement_amount_minor: '5000' } : { amount_minor: '5000' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { kind: 'buy_in', amount: '50.00', paid_now: false },
  { kind: 'cash_out', amount: '0.00', paid_now: true },
])('removes the payment method from a recovered $kind without a positive paid amount', async edit => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, edit.kind, 'player');
  const request = { path: `/api/sessions/${session}/entries`, method: 'POST', body: { op_id: 'old', player_id: 'player', kind: edit.kind, amount_minor: '1000', paid_now: true, method: 'cash', occurred_at: null } };
  await data.writeDraft(key, { op_id: 'fresh', ...edit, method: 'cash', __recovered_occurred_at: null, __operation_conflict: 'Review', __recovery_request: request, __recovery_currency: 'USD' });
  const recovered = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovered.request?.body).not.toHaveProperty('method');
  expect(recovered.request?.body).toMatchObject({ kind: edit.kind, amount_minor: edit.amount === '0.00' ? '0' : '5000', paid_now: edit.paid_now });
});

it.each([
  ['7500', '7500'], [' 0007500 ', '7500'], ['9223372036854775807', '9223372036854775807'],
])('submits edited raw minor amount %s exactly when a source-less entry has no currency', async (amount, expected) => {
  const data = await import('../src/client/data');
  await data.enqueue({ banker_id: owner, session_id: session, path: `/api/sessions/${session}/entries`, label: 'Payment out', body: { op_id: 'legacy', kind: 'payment_out', player_id: 'player', amount_minor: '5000', method: 'cash', occurred_at: null } });
  const stop = data.syncOutbox(owner, () => {}, () => {});
  try { await vi.waitFor(async () => expect(await data.listOutbox(owner)).toEqual([])); } finally { stop(); }
  const recovered = (await data.listRecoveredDrafts(owner))[0]!;
  await data.editRecoveredDraft(recovered, { ...(recovered.value as object), amount_minor: amount }, 'save');
  const edited = (await data.listRecoveredDrafts(owner))[0]!;
  expect(edited.request?.body).toMatchObject({ amount_minor: expected, method: 'cash' });
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/auth/me' ? { banker: { id: owner, username: owner } } : { ok: true }, { headers: { 'X-PB-Banker-ID': owner } })));
  await data.editRecoveredDraft(edited, edited.value, 'submit');
  const sends = vi.mocked(fetch).mock.calls.filter(([path]) => path !== '/api/auth/me');
  expect(sends).toHaveLength(1);
  expect(JSON.parse(String(sends[0]![1]?.body))).toMatchObject({ amount_minor: expected, method: 'cash' });
});

it.each([
  { field: 'amount_minor', form: 'payment_out', path: `/api/sessions/${session}/entries`, method: 'POST', amount: '12.50', message: 'Amount: use digits only, without decimal points, commas or currency symbols.' },
  { field: 'amount_minor', form: 'payment_out', path: `/api/sessions/${session}/entries`, method: 'POST', amount: '9223372036854775808', message: 'Amount: enter 9223372036854775807 minor units or less.' },
  { field: 'amount_minor', form: 'payment_out', path: `/api/sessions/${session}/entries`, method: 'POST', amount: '0', message: 'Enter an amount above zero. Only a cash-out may be zero.' },
  { field: 'replacement_amount_minor', form: 'correction', path: `/api/sessions/${session}/entries/entry/void`, method: 'POST', amount: '$1250', message: 'Replacement amount: use digits only, without decimal points, commas or currency symbols.' },
  { field: 'replacement_amount_minor', form: 'correction', path: `/api/sessions/${session}/entries/entry/void`, method: 'POST', amount: '9223372036854775808', message: 'Replacement amount: enter 9223372036854775807 minor units or less.' },
  { field: 'big_blind_minor', form: 'settings', path: `/api/sessions/${session}`, method: 'PATCH', amount: '1,250', message: 'Big blind: use digits only, without decimal points, commas or currency symbols.' },
  { field: 'big_blind_minor', form: 'settings', path: `/api/sessions/${session}`, method: 'PATCH', amount: '9223372036854775808', message: 'Big blind: enter 9223372036854775807 minor units or less.' },
  { field: 'big_blind_minor', form: 'settings', path: `/api/sessions/${session}`, method: 'PATCH', amount: '0', message: 'Enter a big blind above zero.' },
])('preserves a raw recovered $field draft and sends nothing for $amount', async ({ field, form, path, method, amount, message }) => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, form);
  const body = { op_id: 'old', [field]: '5000', ...(form === 'payment_out' ? { kind: 'payment_out', player_id: 'player', method: 'cash', occurred_at: null } : {}) };
  const value = { op_id: 'fresh', [field]: amount, note: 'Keep this note', ...(form === 'payment_out' ? { kind: 'payment_out', method: 'cash', __recovery_raw_amount: true } : {}), __operation_conflict: 'Review', __recovery_request: { path, method, body } };
  await data.writeDraft(key, value);
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovery.request).toBeUndefined();
  expect(recovery.request_error).toBe(message);
  await expect(data.editRecoveredDraft(recovery, recovery.value, 'submit')).rejects.toThrow(message);
  expect(await data.readDraft(key)).toEqual(value);
  expect(await data.listSubmittedDrafts(owner)).toEqual([]);
  expect(await data.listOutbox(owner)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves an unset blind and a derived signed discrepancy beyond the per-entry maximum', async () => {
  const data = await import('../src/client/data');
  for (const operation of [
    { form: 'settings', path: `/api/sessions/${session}`, method: 'PATCH', body: { big_blind_minor: null } },
    { form: 'close', path: `/api/sessions/${session}/close`, method: 'POST', body: { expected_revision: '7', accept_discrepancy_minor: '-18446744073709551614' } },
  ]) {
    const request = { path: operation.path, method: operation.method, body: { ...operation.body, op_id: 'old' } };
    await data.writeDraft(data.draftKey(owner, session, operation.form), { op_id: 'fresh', ...operation.body, __operation_conflict: 'Review', __recovery_request: request });
  }
  const recoveries = await data.listRecoveredDrafts(owner);
  expect(recoveries).toHaveLength(2);
  expect(recoveries.find(recovery => recovery.key.includes('/settings'))?.request?.body).toMatchObject({ big_blind_minor: null });
  expect(recoveries.find(recovery => recovery.key.includes('/close'))?.request?.body).toMatchObject({ accept_discrepancy_minor: '-18446744073709551614' });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not fall back to a previous amount when the decimal amount was cleared', async () => {
  const data = await import('../src/client/data');
  const request = { path: `/api/sessions/${session}/entries`, method: 'POST', body: { op_id: 'old', kind: 'payment_out', amount_minor: '5000', method: 'cash' } };
  await data.writeDraft(data.draftKey(owner, session, 'payment_out'), { op_id: 'fresh', amount: '', kind: 'payment_out', __recovery_currency: 'USD', __operation_conflict: 'Review', __recovery_request: request });
  const recovered = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovered.request).toBeUndefined();
  expect(recovered.request_error).toMatch(/enter an amount/i);
});

it('uses the original session currency for an ordinary settings patch', async () => {
  const data = await import('../src/client/data');
  const request = { path: `/api/sessions/${session}`, method: 'PATCH', body: { op_id: 'old', big_blind_minor: '100' } };
  await data.writeDraft(data.draftKey(owner, session, 'settings'), { op_id: 'fresh', blind: '1', currency: 'JPY', __recovery_currency: 'USD', __operation_conflict: 'Review', __recovery_request: request });
  expect((await data.listRecoveredDrafts(owner))[0]!.request?.body).toMatchObject({ big_blind_minor: '100' });
});

it('does not infer the attempted request from a conflicting historical operation binding', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'correction');
  await data.writeDraft(`${owner}/_operations/requests/old`, { request: { path: `/api/sessions/${session}/entries/entry/void`, method: 'POST', body: { op_id: 'old', replacement_amount_minor: '1000' } }, source: { key, value: { op_id: 'old', amount: '10' } } });
  await data.writeDraft(key, { op_id: 'fresh', amount: '50', __recovery_currency: 'USD', __operation_conflict: 'Review' });
  const recovered = (await data.listRecoveredDrafts(owner)).find(item => item.key === key)!;
  expect(recovered.request).toBeUndefined();
  expect(recovered.uncertain).toBe(true);
});


it('blocks stale continued typing until the banker explicitly reviews the adopted draft', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'payment_out', 'player');
  const original = { op_id: 'fresh', amount: '50.00' };
  await data.writeDraft(key, original);
  const begin = source.indexOf('function draftForm(');
  const end = source.indexOf("\nit.each([false, true])('adopts", begin);
  const code = ts.transpileModule(source.slice(begin, end).replace('const form = useDraft(formKey, initial);', 'const form = useDraft(formKey, initial, { requireConflictReview: true });') + '\nreturn draftForm;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const create = Function('ts', 'readFileSync', 'runInNewContext', 'window', 'crypto', 'structuredClone', 'Event', 'CustomEvent', code)(ts, readFileSync, runInNewContext, window, crypto, structuredClone, Event, CustomEvent);
  const harness = create(data, key, original) as { render: () => { ready: boolean; value: typeof original; update: (value: typeof original) => void; reviewRequired?: boolean; acknowledgeReview?: () => void; withSnapshot: (action: () => Promise<unknown>) => Promise<unknown> }; close: () => void };
  let form = harness.render();
  try {
    await vi.waitFor(() => { form = harness.render(); expect(form.ready).toBe(true); });
    vi.resetModules();
    const other = await import('../src/client/data');
    await other.writeDraft(key, { ...original, amount: '75.00' });
    form.update({ ...original, amount: '' });
    await vi.waitFor(() => { form = harness.render(); expect(form.value.amount).toBe('75.00'); expect(form.reviewRequired).toBe(true); });
    form.update({ ...form.value, amount: '75.0025.00' });
    await data.flushDraftWrites();
    expect((await other.readDraft<typeof original>(key))?.amount).toBe('75.00');
    const action = vi.fn(async () => undefined);
    await expect(form.withSnapshot(action)).rejects.toThrow(/review/i);
    expect(action).not.toHaveBeenCalled();
    form.acknowledgeReview!();
    form = harness.render();
    expect(form.reviewRequired).toBe(false);
    form.update({ ...form.value, amount: '80.00' });
    await data.flushDraftWrites();
    expect((await other.readDraft<typeof original>(key))?.amount).toBe('80.00');
  } finally { harness.close(); }
});

it.each(['save', 'discard', 'submit'] as const)('refuses recovered %s after another tab freezes the same unchanged value', async action => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'reopen');
  const value = { op_id: 'fresh', reason: 'Recovered reason', __operation_conflict: 'Review', __recovery_request: { path: `/api/sessions/${session}/reopen`, method: 'POST', body: { op_id: 'old', reason: 'Recovered reason' } } };
  await data.writeDraft(key, value);
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  vi.resetModules();
  const other = await import('../src/client/data');
  const request = { path: `/api/sessions/${session}/reopen`, method: 'POST', body: { op_id: value.op_id, reason: value.reason } };
  await other.prepareDraftSubmission(key, value, request);
  await expect(data.editRecoveredDraft(recovery, recovery.value, action)).rejects.toThrow(/submitted|saved result/i);
  expect((await other.listSubmittedDrafts(owner))[0]?.request).toEqual(request);
  expect(fetch).not.toHaveBeenCalled();
});

it('exposes the chosen existing player as an editable selection rather than an ignored search string', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'add-player');
  const value = { op_id: 'fresh', search: 'Justin' };
  const request = { path: `/api/sessions/${session}/players`, method: 'POST', body: { op_id: value.op_id, player_id: 'justin' } };
  await data.writeDraft(key, value);
  await data.prepareDraftSubmission(key, value, request);
  await expect(data.replaySubmittedDraft(key)).rejects.toMatchObject({ code: 'idempotency_mismatch' });
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovery.value).toMatchObject({ player_id: 'justin' });
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/auth/me' ? { banker: { id: owner, username: owner } } : { ok: true }, { headers: { 'X-PB-Banker-ID': owner } })));
  await data.editRecoveredDraft(recovery, { ...(recovery.value as object), player_id: 'alex' }, 'submit');
  const sent = vi.mocked(fetch).mock.calls.find(([path]) => path !== '/api/auth/me')!;
  expect(JSON.parse(String(sent[1]?.body))).toMatchObject({ player_id: 'alex' });
  expect(JSON.parse(String(sent[1]?.body))).not.toHaveProperty('new_player_name');
});


it.each([
  { form: 'rename', path: '/api/players/player', method: 'PATCH', value: { name: 'Justin' }, body: { display_name: 'Justin' }, raw: 'display_name' },
  { form: 'timing', path: `/api/sessions/${session}/timing`, method: 'PATCH', value: { start: '2026-11-11T12:00:00', end: '' }, body: { started_at: '2026-11-11T12:00:00.000Z', ended_at: null }, raw: 'started_at' },
  { form: 'settings', path: `/api/sessions/${session}`, method: 'PATCH', value: { blind: '1', currency: 'USD' }, body: { big_blind_minor: '100' }, raw: 'big_blind_minor' },
  { form: 'correction', path: `/api/sessions/${session}/entries/entry/void`, method: 'POST', value: { amount: '50', method: 'cash', time: '' }, body: { replacement_amount_minor: '5000' }, raw: 'replacement_amount_minor' },
])('does not add a nonauthoritative raw field to an ordinary recovered $form', async operation => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, operation.form);
  const value = { op_id: crypto.randomUUID(), ...operation.value };
  const request = { path: operation.path, method: operation.method, body: { op_id: value.op_id, ...operation.body } };
  await data.writeDraft(key, value);
  await data.prepareDraftSubmission(key, value, request);
  await expect(data.replaySubmittedDraft(key)).rejects.toMatchObject({ code: 'idempotency_mismatch' });
  const recovered = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovered.value).toMatchObject(operation.value);
  expect(recovered.value).not.toHaveProperty(operation.raw);
});

it('keeps each physical edit beside a frozen request until replay releases the complete later value', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'add-player');
  const initial = { op_id: 'original', amount: 'Justin' };
  const request = { path: `/api/sessions/${session}/players`, method: 'POST', body: { op_id: initial.op_id, new_player_name: 'Justin' } };
  await data.writeDraft(key, initial);
  const begin = source.indexOf('function draftForm(');
  const end = source.indexOf("\nit.each([false, true])('adopts", begin);
  const code = ts.transpileModule(source.slice(begin, end) + '\nreturn draftForm;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const create = Function('ts', 'readFileSync', 'runInNewContext', 'window', 'crypto', 'structuredClone', 'Event', 'CustomEvent', code)(ts, readFileSync, runInNewContext, window, crypto, structuredClone, Event, CustomEvent);
  const harness = create(data, key, initial) as { render: () => { ready: boolean; value: typeof initial; update: (value: typeof initial) => void; error: string; submitted: boolean; submit: (path: string, body: object) => Promise<unknown> }; close: () => void };
  let form = harness.render();
  try {
    await vi.waitFor(() => { form = harness.render(); expect(form.ready).toBe(true); });
    vi.resetModules();
    const other = await import('../src/client/data');
    await other.readDraft(key);
    await other.prepareDraftSubmission(key, initial, request);
    for (const amount of ['', 'A', 'Alex']) {
      form.update({ ...form.value, amount });
      await data.flushDraftWrites();
      await vi.waitFor(() => { form = harness.render(); expect(form.value.amount).toBe(amount); expect(form.submitted).toBe(false); expect(form.error).toMatch(/submitted.*another tab/i); });
    }
    expect(form.error).toMatch(/submitted.*another tab/i);
    await expect(form.submit(request.path, { op_id: initial.op_id, new_player_name: 'Alex' })).rejects.toThrow(/submitted.*another tab/i);
    expect(fetch).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/auth/me' ? { banker: { id: owner, username: owner } } : { ok: true }, { headers: { 'X-PB-Banker-ID': owner } })));
    await other.replaySubmittedDraft(key);
    await vi.waitFor(() => { form = harness.render(); expect(form.value.amount).toBe('Alex'); expect(form.value.op_id).not.toBe(initial.op_id); });
    expect((await data.readDraft<typeof initial>(key))?.amount).toBe('Alex');
  } finally { harness.close(); }
});

it('reads the draft and operation claim from one snapshot while another tab freezes the form', async () => {
  const fixture = storage() as unknown as { state: () => Map<string, Map<string, { next_value?: unknown }>> };
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, session, 'add-player');
  const value = { op_id: 'original', amount: 'Alex' };
  const request = { path: `/api/sessions/${session}/players`, method: 'POST', body: { op_id: value.op_id, new_player_name: 'Alex' } };
  await data.writeDraft(key, value);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open('poker-banker');
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  const transaction = db.transaction.bind(db);
  let armed = true;
  db.transaction = (names: string | string[], mode?: IDBTransactionMode) => {
    const tx = transaction(names, mode);
    const objectStore = tx.objectStore.bind(tx);
    tx.objectStore = name => {
      const store = objectStore(name);
      const get = store.get.bind(store);
      store.get = query => {
        const result = get(query);
        if (armed && mode !== 'readwrite' && query === key) {
          let success: ((event: Event) => void) | undefined;
          Object.defineProperty(result, 'onsuccess', {
            get: () => (event: Event) => {
              if (armed) {
                armed = false;
                const freeze = transaction('drafts', 'readwrite').objectStore('drafts');
                freeze.put({ key, banker_id: owner, value: { ...value, __submitted: request }, updated_at: 1 });
                freeze.put({ key: `${owner}/_operations/requests/${value.op_id}`, banker_id: owner, kind: 'operation_request', value: { request, source: { key, value } }, updated_at: 1 });
              }
              success?.(event);
            },
            set: (callback: (event: Event) => void) => { success = callback; },
            configurable: true,
          });
        }
        return result;
      };
      return store;
    };
    return tx;
  };
  const cursor: import('../src/client/data').DraftCursor = {};
  const returned = await data.readDraft<typeof value & { __submitted?: DraftRequest }>(key, cursor, { includeNext: true });
  expect(armed).toBe(false);
  expect(returned).toEqual(value);
  expect(cursor.submitted).toBeUndefined();
  expect(await data.readDraft(key, cursor, { includeNext: true })).toEqual({ ...value, __submitted: request });
  expect(fixture.state().get('drafts')!.get(key)!.next_value).toBeUndefined();
  expect(data.draftConflictNotice(key)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/auth/me' ? { banker: { id: owner, username: owner } } : { ok: true }, { headers: { 'X-PB-Banker-ID': owner } })));
  await expect(data.replaySubmittedDraft(key, () => true, cursor)).resolves.toEqual({ ok: true });
  expect(await data.readDraft(key)).toBeUndefined();
  expect(data.hasPendingLocalWrites()).toBe(false);
});

it('permits submission after multiple earlier keystroke writes finish in the same tab', async () => {
  const fixture = storage() as unknown as { holdNextWrite: () => { started: Promise<void>; release: () => void } };
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, 'new', 'new-session');
  const cursor: import('../src/client/data').DraftCursor = {};
  const initial = { op_id: 'fresh', name: 'Game', played_on: '2026-11-11' };
  const intermediate = { ...initial, played_on: '' };
  const final = { ...initial, played_on: '2026-11-10' };
  await data.writeDraft(key, initial, cursor);
  const held = fixture.holdNextWrite();
  const firstWrite = data.writeDraft(key, intermediate, cursor);
  await held.started;
  const lastWrite = data.writeDraft(key, final, cursor);
  const preparing = data.prepareDraftSubmission(key, final, { path: '/api/sessions', method: 'POST', body: { ...final, currency: 'USD' } }, () => true, cursor);
  held.release();
  await Promise.all([firstWrite, lastWrite]);
  const prepared = await preparing;
  expect(prepared.previouslyConfirmed).toBe(false);
  expect(prepared.value).toMatchObject({ ...final, __submitted: { body: { ...final, currency: 'USD' } } });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['submit', 'edit'] as const)('keeps an observation of a queued own edit bound to its writer (%s)', async action => {
  const fixture = storage() as unknown as { holdNextWrite: () => { started: Promise<void>; release: () => void } };
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, 'new', 'new-session');
  const writer: import('../src/client/data').DraftCursor = {};
  const initial = { op_id: 'fresh', name: 'Game', played_on: '2026-11-11' };
  const intermediate = { ...initial, played_on: '' };
  const final = { ...initial, played_on: '2026-11-10' };
  await data.writeDraft(key, initial, writer);
  const firstHold = fixture.holdNextWrite();
  const firstWrite = data.writeDraft(key, intermediate, writer);
  await firstHold.started;
  const observer: import('../src/client/data').DraftCursor = {};
  const reading = data.readDraft<typeof final>(key, observer);
  const lastHold = fixture.holdNextWrite();
  const lastWrite = data.writeDraft(key, final, writer);
  firstHold.release();
  const observed = await reading;
  await lastHold.started;
  expect(observed).toEqual(final);
  if (action === 'submit') {
    const preparing = data.prepareDraftSubmission(key, observed!, { path: '/api/sessions', method: 'POST', body: { ...final, currency: 'USD' } }, () => true, observer);
    lastHold.release();
    await Promise.all([firstWrite, lastWrite]);
    expect((await preparing).previouslyConfirmed).toBe(false);
  } else {
    const successor = { ...final, played_on: '2026-11-12' };
    const nextWrite = data.writeDraft(key, successor, observer);
    lastHold.release();
    await Promise.all([firstWrite, lastWrite, nextWrite]);
    expect(await data.readDraft(key)).toEqual(successor);
  }
});

// Intent (POB-37): recovered new-session drafts preserve selected roster_ids and new_players in POST /api/sessions.
it('maps recovered new-session roster_ids and selected new_players into player_ids and new_player_names', async () => {
  const data = await import('../src/client/data');
  const key = data.draftKey(owner, 'new', 'new-session');
  const p1 = crypto.randomUUID();
  const originalRequest: DraftRequest = {
    path: '/api/sessions', method: 'POST',
    body: { op_id: 'old', name: 'Old', played_on: '2026-11-10', currency: 'USD', player_ids: [p1], new_player_names: ['Nora'] },
  };
  await data.writeDraft(key, {
    op_id: 'fresh', name: 'Recovered 9P', played_on: '2026-11-14', currency: 'USD', location: '', game: '', blind: '',
    roster_ids: [p1], new_players: [{ temp_id: 't1', name: 'Nora', selected: true }, { temp_id: 't2', name: 'Skipped', selected: false }],
    __operation_conflict: 'Review', __recovery_request: originalRequest,
  });
  const recovery = (await data.listRecoveredDrafts(owner))[0]!;
  expect(recovery.request?.body).toMatchObject({ name: 'Recovered 9P', player_ids: [p1], new_player_names: ['Nora'] });
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/auth/me' ? { banker: { id: owner, username: owner } } : { ok: true }, { headers: { 'X-PB-Banker-ID': owner } })));
  await data.editRecoveredDraft(recovery, { ...(recovery.value as object), roster_ids: [], new_players: [{ temp_id: 't1', name: 'Sam', selected: true }] }, 'submit');
  const sent = vi.mocked(fetch).mock.calls.filter(([path]) => path !== '/api/auth/me');
  expect(sent).toHaveLength(1);
  const body = JSON.parse(String(sent[0]![1]?.body)) as Record<string, unknown>;
  expect(body.player_ids).toBeUndefined();
  expect(body.new_player_names).toEqual(['Sam']);
});
