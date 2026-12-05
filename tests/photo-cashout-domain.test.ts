import { describe, expect, it } from 'vitest';
import {
  MAX_STACK_COUNT,
  bindPhotoCashout,
  cashoutTotal,
  cashoutTotalText,
  checkBinding,
  confirmableTotalText,
  defaultDenomination,
  initialPhotoCashout,
  lineProvenance,
  lineTotal,
  linesFromDetections,
  needsVerificationCount,
  normalizeCount,
  normalizeDenomination,
  photoCashoutReducer,
  planCashout,
  quickDenominations,
  scaleDenomination,
  type DetectedStack,
  type PhotoCashoutState,
} from '../src/domain/photo-cashout';
import { MAX_MINOR } from '../src/domain/money';
import { deriveSession, type SessionSettings } from '../src/domain/session';

const currency = 'USD';
const sessionSettings: SessionSettings = {
  id: 'session-1', name: 'Friday', played_on: '2026-12-05', currency, status: 'open', location: null, game: null,
  big_blind_minor: '200', started_at: '2026-12-05T18:00:00.000Z', ended_at: null, closed_balanced: null, closed_at: null,
  share_token: null, created_at: '2026-12-05T18:00:00.000Z', updated_at: '2026-12-05T18:00:00.000Z',
};
function table(players = [{ id: 'p1', display_name: 'Ada' }]) {
  return deriveSession(sessionSettings, '1', players, [], [], '2026-12-05T20:00:00.000Z');
}
function stack(id: string, color: DetectedStack['colorFamily'], bbox: DetectedStack['bbox'], rawCount: number): DetectedStack {
  return { id, label: `Stack ${id}`, colorFamily: color, swatchHex: '#ff0000', bbox, seamYs: [], rawCount, confidence: 'high', flags: [] };
}
function flaggedStack(id: string, color: DetectedStack['colorFamily'], bbox: DetectedStack['bbox'], rawCount: number): DetectedStack {
  return { id, label: `Stack ${id}`, colorFamily: color, swatchHex: '#ffffff', bbox, seamYs: [10], rawCount, confidence: 'low', flags: ['no_layers'] };
}
function review(): PhotoCashoutState {
  const state = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
  return photoCashoutReducer(state, {
    type: 'detections',
    currency,
    photo: { width: 300, height: 200 },
    detections: [stack('a', 'red', { x: 10, y: 10, width: 40, height: 80 }, 15), stack('b', 'red', { x: 60, y: 20, width: 40, height: 60 }, 8), stack('c', 'green', { x: 110, y: 15, width: 30, height: 40 }, 4)],
  });
}
function flaggedReview(): PhotoCashoutState {
  const state = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
  return photoCashoutReducer(state, {
    type: 'detections',
    currency,
    photo: { width: 300, height: 200 },
    detections: [stack('a', 'red', { x: 10, y: 10, width: 40, height: 80 }, 10), flaggedStack('b', 'white', { x: 60, y: 20, width: 40, height: 60 }, 20)],
  });
}

describe('photo cash-out exact money', () => {
  it('multiplies counts and denominations in minor units without floating point', () => {
    const lines = linesFromDetections([stack('a', 'red', { x: 0, y: 0, width: 1, height: 1 }, 15), stack('b', 'white', { x: 0, y: 0, width: 1, height: 1 }, 20)], currency);
    expect(lines[0]!.denomination).toBe(scaleDenomination(5, currency));
    expect(lineTotal(lines[0]!)).toBe(7500n);
    expect(cashoutTotal(lines)).toBe(7500n + 2000n);
  });

  it('keeps cent precision and formats large totals as exact BigInt minor units', () => {
    const state = review();
    const withCents = photoCashoutReducer(state, { type: 'denomination', id: 'detected-1', denomination: '1250' });
    expect(lineTotal(withCents.lines[0]!)).toBe(18750n);
    expect(cashoutTotal(withCents.lines)).toBe(18750n + 4000n + 10000n);
  });

  it('rejects totals above the ledger maximum instead of overflowing', () => {
    const state = review();
    const huge = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: 999 });
    const overflow = photoCashoutReducer(huge, { type: 'denomination', id: 'detected-1', denomination: String(MAX_MINOR) });
    expect(overflow.error).toBe('The cash-out total is too large');
    expect(overflow.lines[0]!.denomination).toBe(String(MAX_MINOR));
    const blocked = photoCashoutReducer(overflow, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toBe('The cash-out total is too large');
  });

  it('clamps counts to safe bounds and normalizes denominations', () => {
    expect(normalizeCount(-4)).toBe(0);
    expect(normalizeCount(Number.NaN)).toBe(0);
    expect(normalizeCount(MAX_STACK_COUNT + 10)).toBe(MAX_STACK_COUNT);
    expect(normalizeDenomination('abc')).toBe('0');
    expect(normalizeDenomination('0005')).toBe('5');
    expect(normalizeDenomination(String(MAX_MINOR + 1n))).toBe(String(MAX_MINOR));
  });

  it('allows a zero cash-out and blocks unassigned denominations at confirmation', () => {
    const state = review();
    const zero = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: 0 });
    expect(cashoutTotal(zero.lines)).toBe(0n + 4000n + 10000n);
    const unassigned = photoCashoutReducer(zero, { type: 'denomination', id: 'detected-2', denomination: '0' });
    const plan = planCashout(unassigned, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toBe('Choose a denomination for every stack');
  });
});

describe('photo cash-out assignment', () => {
  it('assigns a denomination to one stack in stack mode', () => {
    const state = review();
    expect(state.mode).toBe('stack');
    const changed = photoCashoutReducer(state, { type: 'denomination', id: 'detected-1', denomination: '2500' });
    expect(changed.lines.map(line => line.denomination)).toEqual(['2500', state.lines[1]!.denomination, state.lines[2]!.denomination]);
  });

  it('assigns by color to every matching stack and leaves other colors alone', () => {
    const state = review();
    const byColor = photoCashoutReducer(state, { type: 'colorDenomination', color: 'red', denomination: '1000' });
    expect(byColor.lines.filter(line => line.colorFamily === 'red').map(line => line.denomination)).toEqual(['1000', '1000']);
    expect(byColor.lines.find(line => line.colorFamily === 'green')!.denomination).toBe(defaultDenomination('green', currency));
  });

  it('applies the active color mode when assigning from a line', () => {
    const colorMode = photoCashoutReducer(review(), { type: 'mode', mode: 'color' });
    const assigned = photoCashoutReducer(colorMode, { type: 'colorDenomination', color: 'red', denomination: '5000' });
    expect(assigned.lines.filter(line => line.colorFamily === 'red').every(line => line.denomination === '5000')).toBe(true);
  });

  it('offers standard and big-blind quick denominations sorted ascending', () => {
    expect(quickDenominations('USD', null)).toEqual(['100', '500', '2500', '10000']);
    expect(quickDenominations('USD', '200')).toEqual(['100', '200', '500', '2000', '2500', '10000', '20000']);
  });
});

describe('photo cash-out state machine', () => {
  it('moves capture to review to confirm and back', () => {
    const capture = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
    expect(capture.phase).toBe('capture');
    const reviewState = review();
    expect(reviewState.phase).toBe('review');
    const confirm = photoCashoutReducer(reviewState, { type: 'review' });
    expect(confirm.phase).toBe('confirm');
    const back = photoCashoutReducer(confirm, { type: 'back' });
    expect(back.phase).toBe('review');
  });

  it('requires at least one line and flags unsupported images without leaving capture', () => {
    const capture = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
    const empty = photoCashoutReducer(capture, { type: 'review' });
    expect(empty.phase).toBe('capture');
    expect(empty.error).toBe('Add at least one stack before reviewing');
    const unsupported = photoCashoutReducer(review(), { type: 'unsupported', message: 'That file is not an image' });
    expect(unsupported.phase).toBe('capture');
    expect(unsupported.lines).toEqual([]);
    expect(unsupported.error).toBe('That file is not an image');
  });

  it('adds missed stacks and removes lines', () => {
    const added = photoCashoutReducer(review(), { type: 'add' });
    expect(added.lines).toHaveLength(4);
    expect(added.lines[3]).toMatchObject({ source: 'manual', stackId: null, count: 1, denomination: '0' });
    const removed = photoCashoutReducer(added, { type: 'remove', id: 'detected-1' });
    expect(removed.lines.map(line => line.id)).toEqual(['detected-2', 'detected-3', 'manual-1']);
  });

  it('keeps manual ids monotonic and preserves every surviving row through review', () => {
    let state = photoCashoutReducer(review(), { type: 'add' });
    state = photoCashoutReducer(state, { type: 'add' });
    expect(state.lines.map(line => line.id)).toEqual(['detected-1', 'detected-2', 'detected-3', 'manual-1', 'manual-2']);
    state = photoCashoutReducer(state, { type: 'remove', id: 'manual-1' });
    state = photoCashoutReducer(state, { type: 'add' });
    expect(state.lines.map(line => line.id)).toEqual(['detected-1', 'detected-2', 'detected-3', 'manual-2', 'manual-3']);
    expect(state.lines.find(line => line.id === 'manual-2')).toMatchObject({ label: 'Missed stack 2', source: 'manual' });
    expect(state.lines.find(line => line.id === 'manual-3')).toMatchObject({ label: 'Missed stack 3', source: 'manual' });
    state = photoCashoutReducer(state, { type: 'count', id: 'manual-2', count: 2 });
    state = photoCashoutReducer(state, { type: 'denomination', id: 'manual-2', denomination: '500' });
    state = photoCashoutReducer(state, { type: 'count', id: 'manual-3', count: 3 });
    state = photoCashoutReducer(state, { type: 'denomination', id: 'manual-3', denomination: '2500' });
    const confirm = photoCashoutReducer(state, { type: 'review' });
    expect(confirm.phase).toBe('confirm');
    expect(confirm.lines.map(line => line.id)).toEqual(['detected-1', 'detected-2', 'detected-3', 'manual-2', 'manual-3']);
    expect(new Set(confirm.lines.map(line => line.id)).size).toBe(confirm.lines.length);
    expect(cashoutTotal(confirm.lines)).toBe(30000n);
  });

  it('freezes the flow once confirmed and refuses further edits', () => {
    const confirm = photoCashoutReducer(review(), { type: 'review' });
    const frozen = photoCashoutReducer(confirm, { type: 'freeze', currency });
    expect(frozen.frozen).toBe(true);
    const edit = photoCashoutReducer(frozen, { type: 'count', id: 'detected-1', count: 1 });
    expect(edit).toBe(frozen);
    expect(photoCashoutReducer(frozen, { type: 'thaw' }).frozen).toBe(false);
  });
});

describe('photo cash-out line verification', () => {
  it('excludes unverified lines from the confirmable total and blocks review and plan', () => {
    const state = flaggedReview();
    expect(needsVerificationCount(state.lines)).toBe(1);
    expect(confirmableTotalText(state.lines)).toBe('5000');
    expect(cashoutTotalText(state.lines)).toBe('7000');
    const blocked = photoCashoutReducer(state, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toContain('flagged stack');
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('flagged stack');
  });

  it('still blocks after only the count or only the denomination is verified', () => {
    let state = photoCashoutReducer(flaggedReview(), { type: 'count', id: 'detected-2', count: 21 });
    expect(state.lines[1]).toMatchObject({ countConfirmed: true, denominationConfirmed: false, source: 'edited' });
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
    expect(planCashout(state, table()).ok).toBe(false);
    state = photoCashoutReducer(flaggedReview(), { type: 'denomination', id: 'detected-2', denomination: '100' });
    expect(state.lines[1]).toMatchObject({ countConfirmed: false, denominationConfirmed: true, source: 'edited' });
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
    expect(planCashout(state, table()).ok).toBe(false);
  });

  it('passes once the count and value are explicitly verified or the flagged line is removed', () => {
    let state = photoCashoutReducer(flaggedReview(), { type: 'confirmCount', id: 'detected-2' });
    state = photoCashoutReducer(state, { type: 'denomination', id: 'detected-2', denomination: '100' });
    expect(state.lines[1]).toMatchObject({ countConfirmed: true, denominationConfirmed: true, source: 'verified' });
    expect(needsVerificationCount(state.lines)).toBe(0);
    const confirm = photoCashoutReducer(state, { type: 'review' });
    expect(confirm.phase).toBe('confirm');
    expect(cashoutTotal(confirm.lines)).toBe(7000n);
    const plan = planCashout(confirm, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe('7000');
    const removed = photoCashoutReducer(flaggedReview(), { type: 'remove', id: 'detected-2' });
    expect(photoCashoutReducer(removed, { type: 'review' }).phase).toBe('confirm');
  });

  it('preserves unresolved and resolved verification through mode switches and back to stacks', () => {
    const unresolved = photoCashoutReducer(photoCashoutReducer(flaggedReview(), { type: 'mode', mode: 'color' }), { type: 'mode', mode: 'stack' });
    expect(unresolved.lines[1]).toMatchObject({ needsVerification: true, countConfirmed: false, denominationConfirmed: false, confidence: 'low', flags: ['no_layers'] });
    let state = photoCashoutReducer(flaggedReview(), { type: 'confirmCount', id: 'detected-2' });
    state = photoCashoutReducer(state, { type: 'denomination', id: 'detected-2', denomination: '100' });
    state = photoCashoutReducer(photoCashoutReducer(state, { type: 'mode', mode: 'color' }), { type: 'mode', mode: 'stack' });
    expect(state.lines[1]).toMatchObject({ needsVerification: true, countConfirmed: true, denominationConfirmed: true, source: 'verified' });
    const back = photoCashoutReducer(photoCashoutReducer(state, { type: 'review' }), { type: 'back' });
    expect(back.phase).toBe('review');
    expect(back.lines[1]).toMatchObject({ countConfirmed: true, denominationConfirmed: true, source: 'verified' });
  });

  it('distinguishes machine guesses, verified or edited lines, and hand-added lines', () => {
    let state = flaggedReview();
    expect(lineProvenance(state.lines[0]!)).toBe('Photo count');
    expect(lineProvenance(state.lines[1]!)).toBe('Photo guess');
    state = photoCashoutReducer(state, { type: 'confirmCount', id: 'detected-2' });
    expect(lineProvenance(state.lines[1]!)).toBe('Verified');
    state = photoCashoutReducer(state, { type: 'denomination', id: 'detected-2', denomination: '500' });
    expect(lineProvenance(state.lines[1]!)).toBe('Verified');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: 25 });
    expect(lineProvenance(state.lines[1]!)).toBe('Edited');
    state = photoCashoutReducer(state, { type: 'add' });
    expect(lineProvenance(state.lines[state.lines.length - 1]!)).toBe('Added by hand');
  });

  it('confirms a denomination by color without confirming the counts of those lines', () => {
    const state = photoCashoutReducer(photoCashoutReducer(flaggedReview(), { type: 'mode', mode: 'color' }), { type: 'colorDenomination', color: 'white', denomination: '500' });
    expect(state.lines[1]).toMatchObject({ denominationConfirmed: true, countConfirmed: false, source: 'edited' });
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
  });
});

describe('photo cash-out player binding guard', () => {
  it('refuses to post when the player is no longer at the table', () => {
    const bound = bindPhotoCashout(table(), 'p1', 'op-1');
    const confirm = photoCashoutReducer(review(), { type: 'review' });
    const renamed = table([{ id: 'p1', display_name: 'Ada Lovelace' }]);
    expect(checkBinding(bound, renamed)).toBeNull();
    const removed = table([{ id: 'p2', display_name: 'Grace' }]);
    expect(checkBinding(bound, removed)).toBe('player_missing');
    const plan = planCashout(confirm, removed);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('no longer at this table');
  });

  it('refuses a different or closed session', () => {
    const bound = bindPhotoCashout(table(), 'p1', 'op-1');
    const elsewhere = deriveSession({ ...sessionSettings, id: 'session-2' }, '1', [{ id: 'p1', display_name: 'Ada' }], []);
    expect(checkBinding(bound, elsewhere)).toBe('session_changed');
    const closed = deriveSession({ ...sessionSettings, status: 'closed' }, '1', [{ id: 'p1', display_name: 'Ada' }], []);
    expect(checkBinding(bound, closed)).toBe('session_closed');
    const plan = planCashout(photoCashoutReducer(review(), { type: 'review' }), closed);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('closed');
  });

  it('binds the player name and operation id into the plan', () => {
    const bound = bindPhotoCashout(table(), 'p1', 'op-9');
    expect(bound).toEqual({ sessionId: 'session-1', playerId: 'p1', playerName: 'Ada', opId: 'op-9' });
    const confirm = photoCashoutReducer(review(), { type: 'review' });
    const plan = planCashout(confirm, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry).toEqual({ amount_minor: '21500', paid_now: false });
  });

  it('records the payment choice and note only when provided', () => {
    let state = photoCashoutReducer(review(), { type: 'review' });
    state = photoCashoutReducer(state, { type: 'payment', paidNow: true, method: 'venmo' });
    state = photoCashoutReducer(state, { type: 'note', note: '  chips counted at the table  ' });
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry).toEqual({ amount_minor: '21500', paid_now: true, method: 'venmo', note: 'chips counted at the table' });
  });
});
