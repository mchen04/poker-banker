import { describe, expect, it } from 'vitest';
import {
  MAX_STACK_COUNT,
  bindPhotoCashout,
  cashoutTotal,
  cashoutTotalText,
  checkBinding,
  completeLineCount,
  confirmableLines,
  confirmableTotalText,
  initialPhotoCashout,
  invalidCountCount,
  invalidValueCount,
  lineCountInvalid,
  lineComplete,
  lineFollowsColor,
  lineNeedsAction,
  lineProvenance,
  lineTotal,
  lineValueInvalid,
  linesFromDetections,
  stackCountUnsupported,
  unconfirmedCount,
  normalizeCount,
  normalizeDenomination,
  parseDenominationInput,
  parseCountInput,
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
function enter(state: PhotoCashoutState, id: string, text: string): PhotoCashoutState {
  return photoCashoutReducer(state, { type: 'denomination', id, denomination: text });
}
function priceAll(state: PhotoCashoutState, text = '5'): PhotoCashoutState {
  return state.lines.reduce((current, line) => enter(current, line.id, text), state);
}
function confirmAllCounts(state: PhotoCashoutState): PhotoCashoutState {
  return state.lines.reduce((current, line) => {
    const stack = current.detections.find(item => item.id === line.stackId);
    const count = stack && !stackCountUnsupported(stack) ? stack.rawCount : Math.max(1, line.count);
    return photoCashoutReducer(current, { type: 'count', id: line.id, count: String(count) });
  }, state);
}
function complete(state: PhotoCashoutState, confirmed = true): PhotoCashoutState {
  return photoCashoutReducer(state, { type: 'completeness', confirmed });
}
function ready(state: PhotoCashoutState): PhotoCashoutState {
  return complete(confirmAllCounts(priceAll(state)));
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
function pricedFlagged(): PhotoCashoutState {
  let state = enter(flaggedReview(), 'detected-1', '5');
  state = enter(state, 'detected-2', '1.25');
  state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '20' });
  state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '10' });
  return complete(state);
}

describe('photo cash-out exact money', () => {
  it('starts every detected stack unsupplied instead of assuming a value from chip color', () => {
    const lines = linesFromDetections([stack('a', 'red', { x: 0, y: 0, width: 1, height: 1 }, 15), stack('b', 'white', { x: 0, y: 0, width: 1, height: 1 }, 20)], currency);
    expect(lines.map(line => line.denominationText)).toEqual(['', '']);
    expect(lines.map(line => line.denomination)).toEqual(['0', '0']);
    expect(lines.every(line => line.denominationConfirmed)).toBe(false);
    expect(lines.every(line => Boolean(line.denominationError))).toBe(true);
    expect(cashoutTotal(lines)).toBe(0n);
  });

  it('counts only lines with a valid count and denomination as complete', () => {
    let state = review();
    expect(state.lines.map(lineComplete)).toEqual([false, false, false]);
    expect(completeLineCount(state.lines)).toBe(0);
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '15' });
    state = enter(state, 'detected-1', '5');
    expect(completeLineCount(state.lines)).toBe(1);
    expect(lineComplete(state.lines[0]!)).toBe(true);
    expect(lineComplete(state.lines[1]!)).toBe(false);
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '0' });
    expect(completeLineCount(state.lines)).toBe(1);
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '4' });
    state = enter(state, 'detected-2', '5');
    expect(completeLineCount(state.lines)).toBe(2);
    expect(lineComplete(state.lines[2]!)).toBe(false);
    expect(completeLineCount([])).toBe(0);
  });

  it('multiplies counts and denominations in minor units without floating point', () => {
    let state = review();
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '15' });
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '8' });
    state = enter(state, 'detected-1', '5');
    state = enter(state, 'detected-2', '1');
    expect(state.lines[0]!.denomination).toBe(scaleDenomination(5, currency));
    expect(lineTotal(state.lines[0]!)).toBe(7500n);
    expect(cashoutTotal(state.lines)).toBe(7500n + 800n);
  });

  it('keeps cent precision and formats large totals as exact BigInt minor units', () => {
    const state = enter(photoCashoutReducer(review(), { type: 'count', id: 'detected-1', count: '15' }), 'detected-1', '12.50');
    expect(lineTotal(state.lines[0]!)).toBe(18750n);
    expect(cashoutTotal(state.lines)).toBe(18750n);
  });

  it('rejects totals above the ledger maximum instead of overflowing', () => {
    let state = ready(review());
    state = enter(state, 'detected-1', '92233720368547758.07');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '999' });
    expect(state.error).toBe('The cash-out total is too large');
    expect(state.lines[0]!.denomination).toBe(String(MAX_MINOR));
    const blocked = photoCashoutReducer(state, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toBe('The cash-out total is too large');
  });

  it('normalizes machine detection counts without normalizing banker count input', () => {
    expect(normalizeCount(-4)).toBe(0);
    expect(normalizeCount(Number.NaN)).toBe(0);
    expect(normalizeCount(MAX_STACK_COUNT + 10)).toBe(MAX_STACK_COUNT);
    expect(normalizeDenomination('abc')).toBe('0');
    expect(normalizeDenomination('0005')).toBe('5');
    expect(normalizeDenomination(String(MAX_MINOR + 1n))).toBe(String(MAX_MINOR));
    expect(parseCountInput('1.5').count).toBeNull();
    expect(parseCountInput(`0${MAX_STACK_COUNT + 1}`).count).toBeNull();
  });

  it('blocks unassigned denominations at confirmation', () => {
    let state = ready(review());
    state = photoCashoutReducer(state, { type: 'denomination', id: 'detected-2', denomination: '0' });
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toBe('Enter a chip value above zero for every stack, or remove the stack');
  });
});

describe('photo cash-out assignment', () => {
  it('assigns a denomination to one stack in stack mode', () => {
    const state = review();
    expect(state.mode).toBe('stack');
    const changed = enter(state, 'detected-1', '25');
    expect(changed.lines.map(line => line.denomination)).toEqual(['2500', '0', '0']);
    expect(changed.lines[0]!.denominationText).toBe('25');
  });

  it('assigns by color to every matching stack and leaves other colors unsupplied', () => {
    const state = review();
    const byColor = photoCashoutReducer(state, { type: 'colorDenomination', color: 'red', denomination: '10' });
    expect(byColor.lines.filter(line => line.colorFamily === 'red').map(line => line.denomination)).toEqual(['1000', '1000']);
    expect(byColor.lines.find(line => line.colorFamily === 'green')!.denomination).toBe('0');
    expect(byColor.lines.find(line => line.colorFamily === 'green')!.denominationText).toBe('');
  });

  it('applies the active color mode when assigning from a line', () => {
    const colorMode = photoCashoutReducer(review(), { type: 'mode', mode: 'color' });
    const assigned = photoCashoutReducer(colorMode, { type: 'colorDenomination', color: 'red', denomination: '50' });
    expect(assigned.lines.filter(line => line.colorFamily === 'red').every(line => line.denomination === '5000')).toBe(true);
  });

  it('keeps hand-added and unknown-color stacks independent in by-color mode', () => {
    let state = photoCashoutReducer(review(), { type: 'mode', mode: 'color' });
    state = photoCashoutReducer(state, { type: 'add' });
    state = photoCashoutReducer(state, { type: 'add' });
    const first = state.lines[3]!, second = state.lines[4]!;
    expect(first.source).toBe('manual');
    expect(second.source).toBe('manual');
    expect(first.colorFamily).toBe('unknown');
    expect(lineFollowsColor(first)).toBe(false);
    expect(lineFollowsColor(second)).toBe(false);
    expect(lineFollowsColor(state.lines[0]!)).toBe(true);
    const changed = photoCashoutReducer(state, { type: 'denomination', id: first.id, denomination: '25' });
    expect(changed.lines[3]!.denomination).toBe('2500');
    expect(changed.lines[4]!.denomination).toBe('0');
    const grouped = photoCashoutReducer(changed, { type: 'colorDenomination', color: 'unknown', denomination: '100' });
    expect(grouped.lines[3]!.denomination).toBe('2500');
    expect(grouped.lines[4]!.denomination).toBe('0');
    const red = photoCashoutReducer(grouped, { type: 'colorDenomination', color: 'red', denomination: '10' });
    expect(red.lines.filter(line => line.colorFamily === 'red').every(line => line.denomination === '1000')).toBe(true);
    expect(red.lines[3]!.denomination).toBe('2500');
    expect(red.lines[4]!.denomination).toBe('0');
  });

  it('leaves detected unknown-color stacks out of color grouping', () => {
    const state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), {
      type: 'detections',
      currency,
      photo: { width: 300, height: 200 },
      detections: [stack('a', 'unknown', { x: 10, y: 10, width: 40, height: 80 }, 10), stack('b', 'unknown', { x: 60, y: 20, width: 40, height: 60 }, 8)],
    });
    const grouped = photoCashoutReducer(photoCashoutReducer(state, { type: 'mode', mode: 'color' }), { type: 'colorDenomination', color: 'unknown', denomination: '25' });
    expect(grouped.lines.map(line => line.denomination)).toEqual(['0', '0']);
    const single = photoCashoutReducer(grouped, { type: 'denomination', id: 'detected-1', denomination: '25' });
    expect(single.lines.map(line => line.denomination)).toEqual(['2500', '0']);
  });

  it('offers standard and big-blind quick denominations sorted ascending', () => {
    expect(quickDenominations('USD', null)).toEqual(['100', '500', '2500', '10000']);
    expect(quickDenominations('USD', '200')).toEqual(['100', '200', '500', '2000', '2500', '10000', '20000']);
  });
});

describe('photo cash-out denomination validation', () => {
  it('excludes a stale value as soon as the field is cleared and blocks review and save', () => {
    const priced = pricedFlagged();
    expect(photoCashoutReducer(priced, { type: 'review' }).phase).toBe('confirm');
    expect(cashoutTotal(priced.lines)).toBe(7500n);
    const cleared = enter(priced, 'detected-2', '');
    expect(cleared.lines[1]).toMatchObject({ denomination: '0', denominationText: '', denominationConfirmed: false });
    expect(cleared.lines[1]!.denominationError).toBe('Enter the value of one chip.');
    expect(lineValueInvalid(cleared.lines[1]!)).toBe(true);
    expect(cashoutTotal(cleared.lines)).toBe(5000n);
    expect(cashoutTotalText(cleared.lines)).toBe('5000');
    expect(confirmableTotalText(cleared.lines)).toBe('5000');
    const blocked = photoCashoutReducer(cleared, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toContain('chip value above zero');
    const plan = planCashout(cleared, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('chip value above zero');
  });

  it('treats too-precise, invalid, zero, negative and out-of-range values as unset in both modes', () => {
    for (const mode of ['stack', 'color'] as const) {
      for (const value of ['1.257', 'abc', '0', '0.00', '-5', '92233720368547758.08']) {
        let state = photoCashoutReducer(pricedFlagged(), { type: 'mode', mode });
        state = mode === 'color'
          ? photoCashoutReducer(state, { type: 'colorDenomination', color: 'white', denomination: value })
          : enter(state, 'detected-2', value);
        const line = state.lines[1]!;
        expect(line.denomination, `${mode} ${value}`).toBe('0');
        expect(line.denominationText).toBe(value);
        expect(line.denominationConfirmed).toBe(false);
        expect(line.denominationError, `${mode} ${value}`).toBeTruthy();
        expect(lineValueInvalid(line)).toBe(true);
        expect(cashoutTotal(state.lines)).toBe(5000n);
        expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
        expect(planCashout(state, table()).ok).toBe(false);
        const switched = photoCashoutReducer(photoCashoutReducer(state, { type: 'mode', mode: mode === 'stack' ? 'color' : 'stack' }), { type: 'mode', mode });
        expect(switched.lines[1]).toMatchObject({ denomination: '0', denominationText: value, denominationConfirmed: false });
        expect(switched.lines[1]!.denominationError).toBe(line.denominationError);
      }
    }
  });

  it('reports the precise validation reason for each invalid input', () => {
    expect(parseDenominationInput('', currency).error).toBe('Enter the value of one chip.');
    expect(parseDenominationInput('1.257', currency).error).toContain('no more than 2 decimal places');
    expect(parseDenominationInput('abc', currency).error).toContain('Enter a USD amount');
    expect(parseDenominationInput('0', currency).error).toBe('Enter a chip value above zero.');
    expect(parseDenominationInput('-5', currency).error).toContain('positive amount');
    expect(parseDenominationInput('92233720368547758.08', currency).error).toContain('or less');
  });

  it('keeps raw text and validation across stack and color modes and Back', () => {
    let state = ready(review());
    state = enter(state, 'detected-1', '12.50');
    state = photoCashoutReducer(state, { type: 'mode', mode: 'color' });
    const switched = photoCashoutReducer(state, { type: 'mode', mode: 'stack' });
    expect(switched.lines[0]).toMatchObject({ denominationText: '12.50', denomination: '1250', denominationConfirmed: true });
    expect(switched.lines[0]!.denominationError).toBeNull();

    const confirm = photoCashoutReducer(switched, { type: 'review' });
    expect(confirm.phase).toBe('confirm');
    const back = photoCashoutReducer(confirm, { type: 'back' });
    const invalid = enter(back, 'detected-1', '1.257');
    expect(invalid.lines[0]).toMatchObject({ denominationText: '1.257', denomination: '0', denominationConfirmed: false });
    expect(invalid.lines[0]!.denominationError).toContain('no more than 2 decimal places');
    const blocked = photoCashoutReducer(invalid, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toContain('chip value above zero');
  });

  it('distinguishes machine guesses, verified or edited lines, and hand-added lines', () => {
    let state = flaggedReview();
    expect(lineProvenance(state.lines[0]!)).toBe('Photo estimate');
    expect(lineProvenance(state.lines[1]!)).toBe('Photo estimate');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '20' });
    expect(lineProvenance(state.lines[1]!)).toBe('Edited');
    state = enter(state, 'detected-2', '5');
    expect(lineProvenance(state.lines[1]!)).toBe('Edited');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '25' });
    expect(lineProvenance(state.lines[1]!)).toBe('Edited');
    state = photoCashoutReducer(state, { type: 'add' });
    expect(lineProvenance(state.lines[state.lines.length - 1]!)).toBe('Added by hand');
  });
});

describe('photo cash-out impossible detection counts', () => {
  it('flags non-finite, fractional and out-of-range photo counts for correction', () => {
    for (const rawCount of [NaN, Infinity, 0, -4, 1e9, 2.7]) {
      const [line] = linesFromDetections([stack('a', 'red', { x: 0, y: 0, width: 10, height: 10 }, rawCount)], currency);
      const label = String(rawCount);
      expect(line!.needsVerification, label).toBe(true);
      expect(line!.countError, label).toBeTruthy();
      expect(line!.flags, label).toContain('invalid_count');
      expect(line!.countText, label).toBe('');
      expect(line!.countConfirmed, label).toBe(false);
      expect(lineCountInvalid(line!), label).toBe(true);
      const capture = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), { type: 'detections', currency, photo: { width: 30, height: 30 }, detections: [stack('a', 'red', { x: 0, y: 0, width: 10, height: 10 }, rawCount)] });
      const blocked = photoCashoutReducer(capture, { type: 'count', id: 'detected-1', count: '' });
      expect(blocked.lines[0]!.countConfirmed, label).toBe(false);
      expect(lineCountInvalid(blocked.lines[0]!), label).toBe(true);
    }
  });

  it('reports the invalid count, not an undecidable boundary, when the unseparated row is reconciled', () => {
    const detections = [
      { ...stack('a', 'red', { x: 0, y: 0, width: 60, height: 80 }, 12), confidence: 'low' as const, flags: ['unseparated' as const] },
      stack('b', 'white', { x: 80, y: 0, width: 60, height: 80 }, 8),
    ];
    let state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), { type: 'detections', currency, photo: { width: 300, height: 200 }, detections });
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '12' });
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: 'x' });
    const attempted = photoCashoutReducer(state, { type: 'review' });
    expect(attempted.phase).toBe('review');
    expect(attempted.error).toContain('whole number');
    expect(attempted.error).not.toContain('undecidable');
  });

  it('starts a partly hidden line non-payable until the banker reconciles it', () => {
    const hidden = (): DetectedStack => ({ ...stack('a', 'red', { x: 0, y: 0, width: 120, height: 160 }, 6), confidence: 'low', flags: ['occluded'] });
    const [line] = linesFromDetections([hidden()], currency);
    expect(line!.count).toBe(0);
    expect(line!.countText).toBe('');
    expect(line!.countError).toContain('Partly hidden');
    expect(lineTotal(line!)).toBe(0n);
    let state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), { type: 'detections', currency, photo: { width: 300, height: 200 }, detections: [hidden()] });
    expect(state.lines[0]!.countConfirmed).toBe(false);
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '6' });
    expect(state.lines[0]!.count).toBe(6);
    expect(state.lines[0]!.countError).toBeNull();
    state = photoCashoutReducer(state, { type: 'denomination', id: 'detected-1', denomination: '5' });
    expect(state.lines[0]!.countConfirmed).toBe(true);
    state = complete(state);
    const reviewed = photoCashoutReducer(state, { type: 'review' });
    expect(reviewed.phase).toBe('confirm');
    const plan = planCashout(reviewed, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe(String(6n * BigInt(state.lines[0]!.denomination)));
  });

  it('starts an undecidable boundary line non-payable until the banker reconciles it', () => {
    const ambiguous = (): DetectedStack => ({ ...stack('a', 'red', { x: 0, y: 0, width: 60, height: 80 }, 12), confidence: 'low', flags: ['unseparated'] });
    const [line] = linesFromDetections([ambiguous()], currency);
    expect(line!.count).toBe(0);
    expect(line!.countText).toBe('');
    expect(line!.countError).toContain('Undecidable');
    expect(line!.countConfirmed).toBe(false);
    expect(lineTotal(line!)).toBe(0n);
    let state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), { type: 'detections', currency, photo: { width: 300, height: 200 }, detections: [ambiguous()] });
    expect(state.lines[0]!.countConfirmed).toBe(false);
    const blockedReview = photoCashoutReducer(state, { type: 'review' });
    expect(blockedReview.phase).toBe('review');
    expect(blockedReview.error).toContain('undecidable');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '12' });
    expect(state.lines[0]!.count).toBe(12);
    expect(state.lines[0]!.countError).toBeNull();
    state = photoCashoutReducer(state, { type: 'denomination', id: 'detected-1', denomination: '5' });
    const minor = BigInt(state.lines[0]!.denomination);
    expect(lineTotal(state.lines[0]!)).toBe(12n * minor);
    expect(planCashout(state, table()).ok).toBe(false);
    expect(state.lines[0]!.countConfirmed).toBe(true);
    state = complete(state);
    const reviewed = photoCashoutReducer(state, { type: 'review' });
    expect(reviewed.phase).toBe('confirm');
    const plan = planCashout(reviewed, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe(String(12n * minor));
  });

  it('keeps valid photo counts as estimates that always need verification', () => {
    for (const rawCount of [1, 25, MAX_STACK_COUNT]) {
      const [line] = linesFromDetections([stack('a', 'red', { x: 0, y: 0, width: 10, height: 10 }, rawCount)], currency);
      expect(line!.needsVerification, String(rawCount)).toBe(true);
      expect(line!.countConfirmed, String(rawCount)).toBe(false);
      expect(line!.countError, String(rawCount)).toBe('Enter the chip count for this stack.');
      expect(line!.flags, String(rawCount)).not.toContain('invalid_count');
      expect(line!.count, String(rawCount)).toBe(0);
      expect(line!.countText, String(rawCount)).toBe('');
      expect(lineCountInvalid(line!), String(rawCount)).toBe(true);
    }
  });

  it('clears the invalid photo count once the banker enters a whole count', () => {
    const state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), {
      type: 'detections', currency, photo: { width: 30, height: 30 },
      detections: [stack('a', 'red', { x: 0, y: 0, width: 10, height: 10 }, 2.7)],
    });
    expect(state.lines[0]!.flags).toContain('invalid_count');
    const corrected = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '5' });
    expect(corrected.lines[0]!.count).toBe(5);
    expect(corrected.lines[0]!.countError).toBeNull();
    expect(corrected.lines[0]!.flags).not.toContain('invalid_count');
    expect(corrected.lines[0]!.countConfirmed).toBe(true);
  });
});

describe('photo cash-out whole-chip count validation', () => {
  it('rejects malformed, blank, zero and above-limit counts without coercing or retaining a payable count', () => {
    for (const value of ['1.5', '-5', '1e2', '12a', 'abc', '', '   ', '0', '1000']) {
      const state = photoCashoutReducer(ready(review()), { type: 'count', id: 'detected-1', count: value });
      const line = state.lines[0]!;
      expect(line.count, value).toBe(0);
      expect(line.countText).toBe(value);
      expect(line.countError, value).toBeTruthy();
      expect(line.countConfirmed).toBe(false);
      expect(lineCountInvalid(line)).toBe(true);
      expect(invalidCountCount(state.lines)).toBe(1);
      expect(lineTotal(line)).toBe(0n);
      expect(cashoutTotal(state.lines)).toBe(6000n);
      expect(confirmableTotalText(state.lines)).toBe('6000');
      const confirmAttempt = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: value });
      expect(confirmAttempt.lines[0]!.countConfirmed).toBe(false);
      const blockedReview = photoCashoutReducer(state, { type: 'review' });
      expect(blockedReview.phase).toBe('review');
      expect(blockedReview.error).toContain('whole number of chips');
      const plan = planCashout(state, table());
      expect(plan.ok).toBe(false);
      if (!plan.ok) expect(plan.error).toContain('whole number of chips');
      const freeze = photoCashoutReducer(state, { type: 'freeze', currency });
      expect(freeze.frozen).toBe(false);
      expect(freeze.error).toContain('whole number of chips');
    }
  });

  it('restores exact totals after correcting an invalid count and keeps validity across modes and Back', () => {
    let state = ready(review());
    const confirm = photoCashoutReducer(state, { type: 'review' });
    const back = photoCashoutReducer(confirm, { type: 'back' });
    const invalid = photoCashoutReducer(back, { type: 'count', id: 'detected-1', count: '1.5' });
    const byColor = photoCashoutReducer(invalid, { type: 'mode', mode: 'color' });
    const byStack = photoCashoutReducer(byColor, { type: 'mode', mode: 'stack' });
    expect(byStack.lines[0]).toMatchObject({ count: 0, countText: '1.5', countConfirmed: false });
    expect(byStack.lines[0]!.countError).toBe(invalid.lines[0]!.countError);
    expect(photoCashoutReducer(byStack, { type: 'review' }).phase).toBe('review');

    state = photoCashoutReducer(byStack, { type: 'count', id: 'detected-1', count: '20' });
    expect(state.lines[0]).toMatchObject({ count: 20, countText: '20', countError: null, countConfirmed: true });
    expect(lineTotal(state.lines[0]!)).toBe(10000n);
    expect(confirmableTotalText(state.lines)).toBe('16000');
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('confirm');
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe('16000');
  });

  it('resets completeness when a row is added or removed', () => {
    const certified = complete(ready(review()));
    expect(certified.completenessConfirmed).toBe(true);
    const added = photoCashoutReducer(certified, { type: 'add' });
    expect(added.completenessConfirmed).toBe(false);
    expect(photoCashoutReducer(added, { type: 'review' }).phase).toBe('review');
    const addedId = added.lines[3]!.id;
    const pricedAdded = enter(photoCashoutReducer(added, { type: 'count', id: addedId, count: '1' }), addedId, '5');
    expect(photoCashoutReducer(pricedAdded, { type: 'review' }).error).toContain('every chip stack is accounted for');
    const removed = photoCashoutReducer(certified, { type: 'remove', id: 'detected-1' });
    expect(removed.completenessConfirmed).toBe(false);
    expect(photoCashoutReducer(removed, { type: 'review' }).phase).toBe('review');
    const recertified = complete(removed);
    expect(photoCashoutReducer(recertified, { type: 'review' }).phase).toBe('confirm');
  });
});

describe('photo cash-out state machine', () => {
  it('moves capture to review to confirm and back', () => {
    const capture = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
    expect(capture.phase).toBe('capture');
    const reviewState = ready(review());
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
    expect(unsupported.completenessConfirmed).toBe(false);
    expect(unsupported.error).toBe('That file is not an image');
  });

  it('adds missed stacks and removes lines', () => {
    const added = photoCashoutReducer(review(), { type: 'add' });
    expect(added.lines).toHaveLength(4);
    expect(added.lines[3]).toMatchObject({ source: 'manual', stackId: null, count: 0, countText: '', denomination: '0', denominationText: '', countConfirmed: false });
    expect(added.lines[3]!.denominationError).toBeTruthy();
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
    state = enter(state, 'detected-1', '5');
    state = enter(state, 'detected-2', '5');
    state = enter(state, 'detected-3', '25');
    state = photoCashoutReducer(state, { type: 'count', id: 'manual-2', count: '2' });
    state = enter(state, 'manual-2', '5');
    state = photoCashoutReducer(state, { type: 'count', id: 'manual-3', count: '3' });
    state = enter(state, 'manual-3', '25');
    state = confirmAllCounts(state);
    state = complete(state);
    const confirm = photoCashoutReducer(state, { type: 'review' });
    expect(confirm.phase).toBe('confirm');
    expect(confirm.lines.map(line => line.id)).toEqual(['detected-1', 'detected-2', 'detected-3', 'manual-2', 'manual-3']);
    expect(new Set(confirm.lines.map(line => line.id)).size).toBe(confirm.lines.length);
    expect(cashoutTotal(confirm.lines)).toBe(30000n);
  });

  it('freezes the flow once confirmed and refuses further edits', () => {
    const confirm = photoCashoutReducer(ready(review()), { type: 'review' });
    const frozen = photoCashoutReducer(confirm, { type: 'freeze', currency });
    expect(frozen.frozen).toBe(true);
    const edit = photoCashoutReducer(frozen, { type: 'count', id: 'detected-1', count: '1' });
    expect(edit).toBe(frozen);
    expect(photoCashoutReducer(frozen, { type: 'thaw' }).frozen).toBe(false);
  });
});

describe('photo cash-out completeness check', () => {
  it('blocks review and save until the banker confirms every physical stack is accounted for', () => {
    const priced = confirmAllCounts(priceAll(review()));
    expect(unconfirmedCount(priced.lines)).toBe(0);
    expect(invalidValueCount(priced.lines)).toBe(0);
    const blocked = photoCashoutReducer(priced, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toContain('every chip stack is accounted for');
    const plan = planCashout(priced, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('every chip stack is accounted for');
    const confirmed = complete(priced);
    expect(photoCashoutReducer(confirmed, { type: 'review' }).phase).toBe('confirm');
    expect(planCashout(confirmed, table()).ok).toBe(true);
  });

  it('resets the check when a new photo is loaded', () => {
    const confirmed = complete(ready(review()));
    expect(confirmed.completenessConfirmed).toBe(true);
    const replaced = photoCashoutReducer(confirmed, {
      type: 'detections',
      currency,
      photo: { width: 200, height: 100 },
      detections: [stack('x', 'black', { x: 0, y: 0, width: 20, height: 40 }, 6)],
    });
    expect(replaced.completenessConfirmed).toBe(false);
  });

  it('retains a no-detection photo and opens review with a hand-added stack ready for entry', () => {
    const capture = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
    const empty = photoCashoutReducer(capture, { type: 'noDetections', message: 'No chip stacks were found', photo: { width: 320, height: 240 } });
    expect(empty.phase).toBe('capture');
    expect(empty.photo).toEqual({ width: 320, height: 240 });
    expect(empty.lines).toEqual([]);
    const hand = photoCashoutReducer(empty, { type: 'hand' });
    expect(hand.phase).toBe('review');
    expect(hand.photo).toEqual({ width: 320, height: 240 });
    expect(hand.lines).toHaveLength(1);
    expect(hand.lines[0]).toMatchObject({ id: 'manual-1', source: 'manual', count: 0, countText: '', denomination: '0', denominationText: '', countConfirmed: false });
    expect(hand.lines[0]!.denominationError).toBeTruthy();
    const priced = complete(photoCashoutReducer(enter(hand, 'manual-1', '5'), { type: 'count', id: 'manual-1', count: '3' }));
    const plan = planCashout(priced, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe('1500');
  });
});

describe('photo cash-out line verification', () => {
  it('requires explicit confirmation even for a high-confidence stack with no flags', () => {
    const capture = review();
    expect(capture.lines[0]).toMatchObject({ confidence: 'high', flags: [], countConfirmed: false });
    expect(unconfirmedCount(capture.lines)).toBe(3);
    expect(confirmableLines(capture.lines)).toEqual([]);
    expect(confirmableTotalText(capture.lines)).toBe('0');
    let state = priceAll(capture);
    expect(lineNeedsAction(state.lines[0]!)).toBe(true);
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
    expect(photoCashoutReducer(state, { type: 'review' }).error).toContain('whole number of chips');
    expect(planCashout(state, table()).ok).toBe(false);
    expect(photoCashoutReducer(state, { type: 'freeze', currency }).frozen).toBe(false);
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '15' });
    expect(confirmableTotalText(state.lines)).toBe('7500');
    expect(confirmableLines(state.lines)).toHaveLength(1);
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '9' });
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-3', count: '4' });
    expect(unconfirmedCount(state.lines)).toBe(0);
    expect(confirmableTotalText(state.lines)).toBe('14000');
    state = complete(state);
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('confirm');
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe('14000');
  });

  it('excludes unverified lines from the confirmable total and blocks review and plan', () => {
    let state = enter(flaggedReview(), 'detected-1', '5');
    state = enter(state, 'detected-2', '1');
    expect(unconfirmedCount(state.lines)).toBe(2);
    expect(confirmableTotalText(state.lines)).toBe('0');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '10' });
    expect(unconfirmedCount(state.lines)).toBe(1);
    expect(confirmableTotalText(state.lines)).toBe('5000');
    expect(cashoutTotalText(state.lines)).toBe('5000');
    const blocked = photoCashoutReducer(state, { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error).toContain('photo count the chips do not support');
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('cannot support a count');
  });

  it('still blocks after only the count or only the denomination is verified', () => {
    let state = photoCashoutReducer(flaggedReview(), { type: 'count', id: 'detected-2', count: '21' });
    expect(state.lines[1]).toMatchObject({ countConfirmed: true, denominationConfirmed: false, source: 'edited' });
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
    expect(planCashout(state, table()).ok).toBe(false);
    state = enter(flaggedReview(), 'detected-2', '1');
    expect(state.lines[1]).toMatchObject({ countConfirmed: false, denominationConfirmed: true, source: 'detected' });
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
    expect(planCashout(state, table()).ok).toBe(false);
  });

  it('passes once the count and value are explicitly verified or the flagged line is removed', () => {
    let state = enter(flaggedReview(), 'detected-1', '5');
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-2', count: '20' });
    state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '10' });
    state = enter(state, 'detected-2', '1');
    expect(state.lines[1]).toMatchObject({ countConfirmed: true, denominationConfirmed: true, source: 'edited' });
    expect(unconfirmedCount(state.lines)).toBe(0);
    state = complete(state);
    const confirm = photoCashoutReducer(state, { type: 'review' });
    expect(confirm.phase).toBe('confirm');
    expect(cashoutTotal(confirm.lines)).toBe(7000n);
    const plan = planCashout(confirm, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe('7000');
    let removed = photoCashoutReducer(flaggedReview(), { type: 'remove', id: 'detected-2' });
    removed = complete(confirmAllCounts(priceAll(removed)));
    expect(photoCashoutReducer(removed, { type: 'review' }).phase).toBe('confirm');
  });

  it('preserves unresolved and resolved verification through mode switches and back to stacks', () => {
    const unresolved = photoCashoutReducer(photoCashoutReducer(flaggedReview(), { type: 'mode', mode: 'color' }), { type: 'mode', mode: 'stack' });
    expect(unresolved.lines[1]).toMatchObject({ needsVerification: true, countConfirmed: false, denominationConfirmed: false, confidence: 'low', flags: ['no_layers'] });
    let state = photoCashoutReducer(flaggedReview(), { type: 'count', id: 'detected-2', count: '20' });
    state = enter(state, 'detected-2', '1');
    state = photoCashoutReducer(photoCashoutReducer(state, { type: 'mode', mode: 'color' }), { type: 'mode', mode: 'stack' });
    expect(state.lines[1]).toMatchObject({ needsVerification: true, countConfirmed: true, denominationConfirmed: true, source: 'edited' });
    const valid = complete(photoCashoutReducer(enter(state, 'detected-1', '5'), { type: 'count', id: 'detected-1', count: '10' }));
    const back = photoCashoutReducer(photoCashoutReducer(valid, { type: 'review' }), { type: 'back' });
    expect(back.phase).toBe('review');
    expect(back.lines[1]).toMatchObject({ countConfirmed: true, denominationConfirmed: true, source: 'edited' });
  });

  it('confirms a denomination by color without confirming the counts of those lines', () => {
    const state = photoCashoutReducer(photoCashoutReducer(flaggedReview(), { type: 'mode', mode: 'color' }), { type: 'colorDenomination', color: 'white', denomination: '5' });
    expect(state.lines[1]).toMatchObject({ denominationConfirmed: true, countConfirmed: false, source: 'detected' });
    expect(photoCashoutReducer(state, { type: 'review' }).phase).toBe('review');
  });
});

describe('photo cash-out player binding guard', () => {
  it('refuses to post when the player is no longer at the table', () => {
    const bound = bindPhotoCashout(table(), 'p1', 'op-1');
    const confirm = photoCashoutReducer(ready(review()), { type: 'review' });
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
    const plan = planCashout(photoCashoutReducer(ready(review()), { type: 'review' }), closed);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('closed');
  });

  it('binds the player name and operation id into the plan', () => {
    const bound = bindPhotoCashout(table(), 'p1', 'op-9');
    expect(bound).toEqual({ sessionId: 'session-1', playerId: 'p1', playerName: 'Ada', opId: 'op-9' });
    const confirm = photoCashoutReducer(ready(review()), { type: 'review' });
    const plan = planCashout(confirm, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry).toEqual({ amount_minor: '13500', paid_now: false });
  });

  it('records the payment choice and note only when provided', () => {
    let state = photoCashoutReducer(ready(review()), { type: 'review' });
    state = photoCashoutReducer(state, { type: 'payment', paidNow: true, method: 'venmo' });
    state = photoCashoutReducer(state, { type: 'note', note: '  chips counted at the table  ' });
    const plan = planCashout(state, table());
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry).toEqual({ amount_minor: '13500', paid_now: true, method: 'venmo', note: 'chips counted at the table' });
  });
});

describe('photo cash-out replacement generation', () => {
  it('clears the verified draft immediately and blocks review, freeze and save while the next photo loads', () => {
    const confirmed = photoCashoutReducer(ready(review()), { type: 'review' });
    expect(planCashout(confirmed, table()).ok).toBe(true);
    const loading = photoCashoutReducer(confirmed, { type: 'beginPhoto', requestId: 1 });
    expect(loading).toMatchObject({ phase: 'capture', loadingPhoto: true, photoSeq: 1, detections: [], lines: [], photo: null, manualSeq: 0, completenessConfirmed: false });
    const blockedReview = photoCashoutReducer(loading, { type: 'review' });
    expect(blockedReview.phase).toBe('capture');
    expect(blockedReview.error).toContain('finish loading');
    const blockedFreeze = photoCashoutReducer(loading, { type: 'freeze', currency });
    expect(blockedFreeze.frozen).toBe(false);
    expect(blockedFreeze.phase).toBe('capture');
    expect(blockedFreeze.error).toContain('finish loading');
    const plan = planCashout(loading, table());
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('finish loading');
  });

  it('keeps failed replacements cleared and unconfirmable', () => {
    const verified = photoCashoutReducer(ready(review()), { type: 'review' });
    const loading = photoCashoutReducer(verified, { type: 'beginPhoto', requestId: 2 });
    const unsupported = photoCashoutReducer(loading, { type: 'unsupported', message: 'That file is not an image.', requestId: 2 });
    expect(unsupported).toMatchObject({ phase: 'capture', loadingPhoto: false, detections: [], lines: [], photo: null, completenessConfirmed: false, error: 'That file is not an image.' });
    expect(photoCashoutReducer(unsupported, { type: 'review' }).phase).toBe('capture');
    expect(planCashout(unsupported, table()).ok).toBe(false);
    const empty = photoCashoutReducer(photoCashoutReducer(verified, { type: 'beginPhoto', requestId: 3 }), { type: 'noDetections', message: 'No stacks found', photo: { width: 10, height: 10 }, requestId: 3 });
    expect(empty).toMatchObject({ phase: 'capture', loadingPhoto: false, detections: [], lines: [], completenessConfirmed: false, error: 'No stacks found' });
    expect(photoCashoutReducer(empty, { type: 'review' }).phase).toBe('capture');
    expect(planCashout(empty, table()).ok).toBe(false);
  });

  it('ignores late or out-of-order results from a superseded photo', () => {
    const loading = photoCashoutReducer(review(), { type: 'beginPhoto', requestId: 5 });
    const current = photoCashoutReducer(loading, { type: 'detections', requestId: 5, currency, photo: { width: 200, height: 100 }, detections: [stack('z', 'green', { x: 10, y: 10, width: 30, height: 40 }, 6)] });
    expect(current.lines).toHaveLength(1);
    expect(current.photoSeq).toBe(5);
    expect(photoCashoutReducer(current, { type: 'beginPhoto', requestId: 4 })).toBe(current);
    expect(photoCashoutReducer(current, { type: 'detections', requestId: 4, currency, photo: { width: 300, height: 200 }, detections: [stack('a', 'red', { x: 10, y: 10, width: 40, height: 80 }, 15), stack('b', 'red', { x: 60, y: 20, width: 40, height: 60 }, 8)] })).toBe(current);
    expect(photoCashoutReducer(current, { type: 'noDetections', requestId: 4, message: 'stale', photo: null })).toBe(current);
    expect(photoCashoutReducer(current, { type: 'unsupported', requestId: 4, message: 'stale' })).toBe(current);
    expect(current.lines[0]).toMatchObject({ count: 0, countText: '', countConfirmed: false, denomination: '0', denominationConfirmed: false });
  });

  it('lets a newer failed selection supersede an older in-flight decode', () => {
    const loading = photoCashoutReducer(ready(review()), { type: 'beginPhoto', requestId: 6 });
    const unsupported = photoCashoutReducer(loading, { type: 'unsupported', message: 'That file is not an image.', requestId: 7 });
    expect(unsupported).toMatchObject({ phase: 'capture', loadingPhoto: false, photoSeq: 7, lines: [], detections: [], photo: null });
    expect(photoCashoutReducer(unsupported, { type: 'detections', requestId: 6, currency, photo: { width: 200, height: 100 }, detections: [stack('z', 'green', { x: 10, y: 10, width: 30, height: 40 }, 6)] })).toBe(unsupported);
  });

  it('starts a successful replacement with unconfirmed counts, unset values and unchecked completeness', () => {
    const verified = photoCashoutReducer(ready(review()), { type: 'review' });
    const loading = photoCashoutReducer(verified, { type: 'beginPhoto', requestId: 8 });
    const replacement = photoCashoutReducer(loading, { type: 'detections', requestId: 8, currency, photo: { width: 200, height: 100 }, detections: [stack('z', 'green', { x: 10, y: 10, width: 30, height: 40 }, 6)] });
    expect(replacement).toMatchObject({ phase: 'review', loadingPhoto: false, photoSeq: 8, completenessConfirmed: false });
    expect(replacement.lines).toHaveLength(1);
    expect(replacement.lines[0]).toMatchObject({ count: 0, countText: '', countConfirmed: false, denomination: '0', denominationText: '', denominationConfirmed: false, source: 'detected' });
    expect(photoCashoutReducer(replacement, { type: 'review' }).phase).toBe('review');
    expect(planCashout(replacement, table()).ok).toBe(false);
  });

  it('refuses hand entry while a photo is loading or before one is decoded', () => {
    const loading = photoCashoutReducer(review(), { type: 'beginPhoto', requestId: 9 });
    expect(photoCashoutReducer(loading, { type: 'hand' })).toBe(loading);
    const fresh = initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency);
    expect(photoCashoutReducer(fresh, { type: 'hand' })).toBe(fresh);
  });
});

describe('photo cash-out unsupported silhouette regions', () => {
  function silhouetteState(): PhotoCashoutState {
    const unresolved: DetectedStack = { ...stack('a', 'red', { x: 10, y: 10, width: 120, height: 80 }, 14), confidence: 'low', flags: ['unseparated'] };
    const clean = stack('b', 'red', { x: 160, y: 10, width: 60, height: 60 }, 9);
    return photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), {
      type: 'detections', currency, photo: { width: 300, height: 200 }, detections: [unresolved, clean],
    });
  }

  it('keeps an unseparated region non-payable in stack and colour modes', () => {
    let state = silhouetteState();
    const [unresolved, clean] = state.lines;
    expect(unresolved!.count).toBe(0);
    expect(unresolved!.countText).toBe('');
    expect(unresolved!.countError).toBeTruthy();
    expect(lineTotal(unresolved!)).toBe(0n);
    expect(clean!.count).toBe(0);
    expect(clean!.countText).toBe('');
    expect(clean!.countError).toContain('Enter the chip count');
    state = photoCashoutReducer(state, { type: 'mode', mode: 'color' });
    state = photoCashoutReducer(state, { type: 'colorDenomination', color: 'red', denomination: '25' });
    const priced = state.lines.find(line => line.stackId === 'a')!;
    const pricedClean = state.lines.find(line => line.stackId === 'b')!;
    expect(priced.count).toBe(0);
    expect(lineTotal(priced)).toBe(0n);
    expect(lineTotal(pricedClean)).toBe(0n);
    expect(cashoutTotalText(state.lines)).toBe('0');
    const blocked = photoCashoutReducer(photoCashoutReducer(state, { type: 'completeness', confirmed: true }), { type: 'review' });
    expect(blocked.phase).toBe('review');
    expect(blocked.error ?? '').not.toBe('');
    const reconciled = photoCashoutReducer(photoCashoutReducer(state, { type: 'count', id: priced.id, count: '14' }), { type: 'count', id: pricedClean.id, count: '9' });
    const settled = reconciled.lines.find(line => line.stackId === 'a')!;
    expect(settled.count).toBe(14);
    expect(lineTotal(settled)).toBe(35000n);
    expect(cashoutTotalText(reconciled.lines)).toBe('57500');
  });
});

describe('photo cash-out unsupported count evidence', () => {
  const unsupported = (flags: DetectedStack['flags'], rawCount = 27): DetectedStack => ({ ...stack('a', 'black', { x: 20, y: 30, width: 240, height: 200 }, rawCount), confidence: 'low', flags });
  const begin = (detections: DetectedStack[], mode: 'stack' | 'color' = 'stack'): PhotoCashoutState => {
    const state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), { type: 'detections', currency, photo: { width: 600, height: 400 }, detections });
    return mode === 'color' ? photoCashoutReducer(state, { type: 'mode', mode }) : state;
  };

  it('keeps a black_three 600px dimmer pitch mismatch blank and non-payable in both modes', () => {
    for (const mode of ['stack', 'color'] as const) {
      const [line] = linesFromDetections([unsupported(['pitch_mismatch', 'top_down'])], currency);
      expect(line, mode).toMatchObject({ count: 0, countText: '', countConfirmed: false, needsVerification: true, confidence: 'low' });
      expect(line!.countError, mode).toContain('uneven layer spacing');
      expect(line!.countError, mode).toContain('top-down view');
      expect(lineTotal(line!), mode).toBe(0n);
      let state = photoCashoutReducer(begin([unsupported(['pitch_mismatch', 'top_down'])], mode), { type: 'denomination', id: 'detected-1', denomination: '1' });
      expect(state.lines[0]!.denominationConfirmed, mode).toBe(true);
      expect(confirmableTotalText(state.lines), mode).toBe('0');
      const confirmed = state;
      expect(confirmed.lines[0]!.countConfirmed, mode).toBe(false);
      const certified = complete(confirmed);
      expect(certified.completenessConfirmed, mode).toBe(true);
      expect(confirmableTotalText(certified.lines), mode).toBe('0');
      expect(cashoutTotalText(certified.lines), mode).toBe('0');
      const blockedReview = photoCashoutReducer(certified, { type: 'review' });
      expect(blockedReview.phase, mode).toBe('review');
      expect(blockedReview.error, mode).toContain('uneven layer spacing');
      const freeze = photoCashoutReducer(certified, { type: 'freeze', currency });
      expect(freeze.frozen, mode).toBe(false);
      expect(freeze.error, mode).toContain('uneven layer spacing');
      const blockedPlan = planCashout(certified, table());
      expect(blockedPlan.ok, mode).toBe(false);
      if (!blockedPlan.ok) expect(blockedPlan.error, mode).toContain('uneven layer spacing');
      const entered = photoCashoutReducer(certified, { type: 'count', id: 'detected-1', count: '3' });
      expect(entered.lines[0], mode).toMatchObject({ count: 3, countText: '3', countError: null, countConfirmed: true });
      expect(lineTotal(entered.lines[0]!), mode).toBe(300n);
      expect(confirmableTotalText(entered.lines), mode).toBe('300');
      const reviewed = photoCashoutReducer(entered, { type: 'review' });
      expect(reviewed.phase, mode).toBe('confirm');
      const paid = planCashout(reviewed, table());
      expect(paid.ok, mode).toBe(true);
      if (paid.ok) expect(paid.entry.amount_minor, mode).toBe('300');
    }
  });

  it('treats every unsupported flag family as non-payable until the banker enters the count', () => {
    const families: DetectedStack['flags'][] = [['edge_cut'], ['top_down'], ['pitch_mismatch'], ['no_layers'], ['low_contrast'], ['reflection'], ['sparse_fill'], ['dark_stripes']];
    for (const flags of families) {
      const detection = unsupported(flags, 9);
      expect(stackCountUnsupported(detection), flags.join()).toBe(true);
      const [line] = linesFromDetections([detection], currency);
      expect(line!.count, flags.join()).toBe(0);
      expect(line!.countText, flags.join()).toBe('');
      expect(line!.countError, flags.join()).toBeTruthy();
      expect(lineTotal(line!), flags.join()).toBe(0n);
      let state = photoCashoutReducer(begin([detection]), { type: 'denomination', id: 'detected-1', denomination: '1' });
      expect(state.lines[0]!.countConfirmed, flags.join()).toBe(false);
      expect(confirmableTotalText(state.lines), flags.join()).toBe('0');
      expect(photoCashoutReducer(complete(state), { type: 'review' }).phase, flags.join()).toBe('review');
      const entered = photoCashoutReducer(complete(photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: '4' })), { type: 'review' });
      expect(lineTotal(entered.lines[0]!), flags.join()).toBe(400n);
      expect(confirmableTotalText(entered.lines), flags.join()).toBe('400');
      expect(entered.phase, flags.join()).toBe('confirm');
      const paid = planCashout(entered, table());
      expect(paid.ok, flags.join()).toBe(true);
      if (paid.ok) expect(paid.entry.amount_minor, flags.join()).toBe('400');
    }
  });

  it('starts clear medium-confidence suggestions blank and only pays after explicit entry', () => {
    for (const rawCount of [4, 15, 20]) {
      const clear: DetectedStack = { ...stack('a', 'red', { x: 0, y: 0, width: 10, height: 10 }, rawCount), confidence: 'medium', flags: [] };
      expect(stackCountUnsupported(clear), String(rawCount)).toBe(false);
      const [line] = linesFromDetections([clear], currency);
      expect(line, String(rawCount)).toMatchObject({ count: 0, countText: '', countError: 'Enter the chip count for this stack.', countConfirmed: false });
      expect(lineCountInvalid(line!), String(rawCount)).toBe(true);
      let state = photoCashoutReducer(begin([clear]), { type: 'denomination', id: 'detected-1', denomination: '1' });
      expect(confirmableTotalText(state.lines), String(rawCount)).toBe('0');
      state = photoCashoutReducer(state, { type: 'count', id: 'detected-1', count: String(rawCount) });
      expect(state.lines[0]!).toMatchObject({ count: rawCount, countConfirmed: true, source: 'verified' });
      expect(confirmableTotalText(state.lines), String(rawCount)).toBe(String(rawCount * 100));
    }
  });
});

describe('photo cash-out advisory-only suggestions', () => {
  const staggered = (): DetectedStack => ({ ...stack('a', 'red', { x: 60, y: 40, width: 200, height: 120 }, 10), confidence: 'medium', flags: [] });
  const begin = (mode: 'stack' | 'color'): PhotoCashoutState => {
    const state = photoCashoutReducer(initialPhotoCashout(bindPhotoCashout(table(), 'p1', 'op-1'), currency), { type: 'detections', currency, photo: { width: 420, height: 340 }, detections: [staggered()] });
    return photoCashoutReducer(state, { type: 'mode', mode });
  };
  const price = (state: PhotoCashoutState, mode: 'stack' | 'color'): PhotoCashoutState => mode === 'color'
    ? photoCashoutReducer(state, { type: 'colorDenomination', color: 'red', denomination: '1' })
    : photoCashoutReducer(state, { type: 'denomination', id: 'detected-1', denomination: '1' });

  it('keeps a staggered-pair suggestion out of the payout in both modes until the banker enters counts', () => {
    for (const mode of ['stack', 'color'] as const) {
      const [line] = linesFromDetections([staggered()], currency);
      expect(line, mode).toMatchObject({ count: 0, countText: '', countConfirmed: false, source: 'detected' });
      expect(line!.countError, mode).toBe('Enter the chip count for this stack.');
      const priced = price(begin(mode), mode);
      expect(priced.lines[0]!.denominationConfirmed, mode).toBe(true);
      expect(confirmableTotalText(priced.lines), mode).toBe('0');
      const certified = complete(priced);
      expect(confirmableTotalText(certified.lines), mode).toBe('0');
      expect(photoCashoutReducer(certified, { type: 'review' }).phase, mode).toBe('review');
      expect(planCashout(certified, table()).ok, mode).toBe(false);
    }
  });

  it('pays exact cents once the banker enters 10 plus a hand-added 4, or 14 directly', () => {
    for (const mode of ['stack', 'color'] as const) {
      let split = complete(photoCashoutReducer(price(begin(mode), mode), { type: 'count', id: 'detected-1', count: '10' }));
      expect(photoCashoutReducer(split, { type: 'review' }).phase, mode).toBe('confirm');
      const paidSplit = planCashout(photoCashoutReducer(split, { type: 'review' }), table());
      expect(paidSplit.ok, mode).toBe(true);
      if (paidSplit.ok) expect(paidSplit.entry.amount_minor, mode).toBe('1000');
      split = photoCashoutReducer(split, { type: 'add' });
      const manual = split.lines[split.lines.length - 1]!;
      expect(manual).toMatchObject({ source: 'manual', count: 0, countText: '' });
      split = photoCashoutReducer(split, { type: 'count', id: manual.id, count: '4' });
      split = photoCashoutReducer(split, { type: 'denomination', id: manual.id, denomination: '1' });
      split = complete(split);
      const paidRows = planCashout(photoCashoutReducer(split, { type: 'review' }), table());
      expect(paidRows.ok, mode).toBe(true);
      if (paidRows.ok) expect(paidRows.entry.amount_minor, mode).toBe('1400');
      const direct = complete(photoCashoutReducer(price(begin(mode), mode), { type: 'count', id: 'detected-1', count: '14' }));
      const paidDirect = planCashout(photoCashoutReducer(direct, { type: 'review' }), table());
      expect(paidDirect.ok, mode).toBe(true);
      if (paidDirect.ok) expect(paidDirect.entry.amount_minor, mode).toBe('1400');
    }
  });
});
