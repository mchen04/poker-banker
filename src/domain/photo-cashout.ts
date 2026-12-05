import { MAX_MINOR, currencyExponent } from './money.js';
import type { PaymentMethod, SessionState } from './session.js';

export type ColorFamily = 'white' | 'red' | 'green' | 'blue' | 'black' | 'yellow' | 'mixed' | 'unknown';
export type StackConfidence = 'high' | 'medium' | 'low';
export type StackFlag =
  | 'occluded'
  | 'mixed_colors'
  | 'low_contrast'
  | 'tilted'
  | 'reflection'
  | 'pitch_mismatch'
  | 'edge_cut'
  | 'top_down'
  | 'unseparated'
  | 'dark_stripes'
  | 'sparse_fill'
  | 'no_layers';
export type StackBox = { x: number; y: number; width: number; height: number };
export type DetectedStack = {
  id: string;
  label: string;
  colorFamily: ColorFamily;
  swatchHex: string;
  bbox: StackBox;
  seamYs: number[];
  rawCount: number;
  confidence: StackConfidence;
  flags: StackFlag[];
};
export type AssignmentMode = 'stack' | 'color';
export type PhotoLineSource = 'detected' | 'verified' | 'edited' | 'manual';
export type PhotoCashoutLine = {
  id: string;
  stackId: string | null;
  label: string;
  colorFamily: ColorFamily;
  count: number;
  denomination: string;
  confidence: StackConfidence;
  flags: StackFlag[];
  needsVerification: boolean;
  countConfirmed: boolean;
  denominationConfirmed: boolean;
  source: PhotoLineSource;
};
export type PhotoCashoutBinding = {
  sessionId: string;
  playerId: string;
  playerName: string;
  opId: string;
};
export type PhotoCashoutPhase = 'capture' | 'review' | 'confirm';
export type PhotoCashoutState = {
  phase: PhotoCashoutPhase;
  binding: PhotoCashoutBinding;
  mode: AssignmentMode;
  lines: PhotoCashoutLine[];
  detections: DetectedStack[];
  photo: { width: number; height: number } | null;
  paidNow: boolean;
  method: PaymentMethod;
  note: string;
  occurredAt: string;
  frozen: boolean;
  manualSeq: number;
  error: string | null;
};
export const MAX_STACK_COUNT = 999;
export const QUICK_DENOMINATIONS = [1, 5, 25, 100] as const;

const COLOR_DENOMINATIONS: Record<ColorFamily, [number, number]> = {
  white: [1, 1],
  red: [5, 5],
  green: [25, 25],
  blue: [50, 50],
  black: [100, 100],
  yellow: [1000, 1000],
  mixed: [1, 1],
  unknown: [1, 1],
};

export function scaleDenomination(unit: number, currency: string): string {
  return String(BigInt(unit) * 10n ** BigInt(currencyExponent(currency)));
}

export function defaultDenomination(color: ColorFamily, currency: string): string {
  return scaleDenomination(COLOR_DENOMINATIONS[color][0], currency);
}

export function quickDenominations(currency: string, bigBlindMinor: string | null): string[] {
  const values = new Set(QUICK_DENOMINATIONS.map(unit => scaleDenomination(unit, currency)));
  if (bigBlindMinor) {
    const blind = BigInt(bigBlindMinor);
    if (blind > 0n && blind <= MAX_MINOR) {
      values.add(String(blind));
      if (blind * 10n <= MAX_MINOR) values.add(String(blind * 10n));
      if (blind * 100n <= MAX_MINOR) values.add(String(blind * 100n));
    }
  }
  return [...values].filter(value => BigInt(value) > 0n).sort((left, right) => (BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0));
}

export function normalizeCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_STACK_COUNT, Math.trunc(value)));
}

export function normalizeDenomination(value: string): string {
  if (!/^\d+$/.test(value)) return '0';
  const minor = BigInt(value);
  return minor > MAX_MINOR ? String(MAX_MINOR) : String(minor);
}

export function lineTotal(line: PhotoCashoutLine): bigint {
  return BigInt(line.count) * BigInt(line.denomination);
}

export function cashoutTotal(lines: readonly PhotoCashoutLine[]): bigint {
  let total = 0n;
  for (const line of lines) {
    total += lineTotal(line);
    if (total > MAX_MINOR) throw new Error('The cash-out total is too large');
  }
  return total;
}

export function cashoutTotalText(lines: readonly PhotoCashoutLine[]): string {
  try {
    return String(cashoutTotal(lines));
  } catch {
    return String(MAX_MINOR);
  }
}

export function bindPhotoCashout(session: SessionState, playerId: string, opId: string): PhotoCashoutBinding {
  const player = session.players.find(candidate => candidate.id === playerId);
  if (!player) throw new Error('The selected player is no longer at this table');
  return { sessionId: session.session.id, playerId, playerName: player.display_name, opId };
}

export type BindingProblem = 'session_changed' | 'session_closed' | 'player_missing';
export function checkBinding(binding: PhotoCashoutBinding, session: SessionState): BindingProblem | null {
  if (session.session.id !== binding.sessionId) return 'session_changed';
  if (session.session.status !== 'open') return 'session_closed';
  if (!session.players.some(player => player.id === binding.playerId)) return 'player_missing';
  return null;
}

export function bindingMessage(problem: BindingProblem, session: SessionState): string {
  if (problem === 'session_changed') return `This cash-out belongs to another session. Open ${session.session.name} before confirming.`;
  if (problem === 'session_closed') return 'This session is closed. Reopen it before confirming a cash-out.';
  return 'The selected player is no longer at this table. Close this sheet without saving.';
}

export function normalizeLines(lines: readonly PhotoCashoutLine[]): PhotoCashoutLine[] {
  const seen = new Set<string>();
  const result: PhotoCashoutLine[] = [];
  for (const line of lines) {
    if (seen.has(line.id)) continue;
    seen.add(line.id);
    result.push({ ...line, count: normalizeCount(line.count), denomination: normalizeDenomination(line.denomination) });
  }
  return result;
}

export function initialPhotoCashout(binding: PhotoCashoutBinding, currency: string): PhotoCashoutState {
  return {
    phase: 'capture',
    binding,
    mode: 'stack',
    lines: [],
    detections: [],
    photo: null,
    paidNow: false,
    method: 'cash',
    note: '',
    occurredAt: '',
    frozen: false,
    manualSeq: 0,
    error: null,
  };
}

export function linesFromDetections(detections: readonly DetectedStack[], currency: string): PhotoCashoutLine[] {
  return detections.map((stack, index) => {
    const uncertain = stack.confidence !== 'high' || stack.flags.length > 0;
    return {
      id: `detected-${index + 1}`,
      stackId: stack.id,
      label: stack.label || `Stack ${index + 1}`,
      colorFamily: stack.colorFamily,
      count: Math.max(1, normalizeCount(stack.rawCount)),
      denomination: defaultDenomination(stack.colorFamily, currency),
      confidence: stack.confidence,
      flags: [...stack.flags],
      needsVerification: uncertain,
      countConfirmed: !uncertain,
      denominationConfirmed: !uncertain,
      source: 'detected' as PhotoLineSource,
    };
  });
}

export function lineNeedsAction(line: PhotoCashoutLine): boolean {
  return line.needsVerification && (!line.countConfirmed || !line.denominationConfirmed);
}

export function needsVerificationCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(lineNeedsAction).length;
}

export function confirmableLines(lines: readonly PhotoCashoutLine[]): PhotoCashoutLine[] {
  return lines.filter(line => !lineNeedsAction(line));
}

export function confirmableTotalText(lines: readonly PhotoCashoutLine[]): string {
  return cashoutTotalText(confirmableLines(lines));
}

export function lineProvenance(line: PhotoCashoutLine): 'Photo guess' | 'Photo count' | 'Verified' | 'Edited' | 'Added by hand' {
  if (line.source === 'manual') return 'Added by hand';
  if (line.source === 'verified') return 'Verified';
  if (line.source === 'edited') return 'Edited';
  return line.needsVerification ? 'Photo guess' : 'Photo count';
}

export function detectedState(state: PhotoCashoutState, detections: readonly DetectedStack[], currency: string, photo: { width: number; height: number }): PhotoCashoutState {
  return {
    ...state,
    phase: 'review',
    detections: [...detections],
    lines: linesFromDetections(detections, currency),
    photo,
    manualSeq: 0,
    error: null,
  };
}

function applyLine(lines: readonly PhotoCashoutLine[], id: string, change: (line: PhotoCashoutLine) => PhotoCashoutLine): PhotoCashoutLine[] {
  return lines.map(line => (line.id === id ? change(line) : line));
}

function applyColor(state: PhotoCashoutState, color: ColorFamily, denomination: string): PhotoCashoutLine[] {
  const normalized = normalizeDenomination(denomination);
  return state.lines.map(line => (line.colorFamily === color ? {
    ...line,
    denomination: normalized,
    denominationConfirmed: BigInt(normalized) > 0n,
    source: line.source === 'manual' ? 'manual' as PhotoLineSource : line.source === 'verified' ? 'verified' as PhotoLineSource : 'edited' as PhotoLineSource,
  } : line));
}

export type PhotoCashoutAction =
  | { type: 'detections'; detections: DetectedStack[]; currency: string; photo: { width: number; height: number } }
  | { type: 'unsupported'; message: string }
  | { type: 'mode'; mode: AssignmentMode }
  | { type: 'count'; id: string; count: number }
  | { type: 'confirmCount'; id: string }
  | { type: 'denomination'; id: string; denomination: string }
  | { type: 'colorDenomination'; color: ColorFamily; denomination: string }
  | { type: 'assign'; denomination: string }
  | { type: 'label'; id: string; label: string }
  | { type: 'add' }
  | { type: 'remove'; id: string }
  | { type: 'payment'; paidNow: boolean; method?: PaymentMethod }
  | { type: 'note'; note: string }
  | { type: 'occurredAt'; occurredAt: string }
  | { type: 'review' }
  | { type: 'back' }
  | { type: 'freeze'; currency: string }
  | { type: 'thaw' }
  | { type: 'fail'; message: string };

function hugeTotal(lines: readonly PhotoCashoutLine[]): boolean {
  try {
    cashoutTotal(lines);
    return false;
  } catch {
    return true;
  }
}

export function photoCashoutReducer(state: PhotoCashoutState, action: PhotoCashoutAction): PhotoCashoutState {
  if (state.frozen && !['thaw', 'fail'].includes(action.type)) return state;
  switch (action.type) {
    case 'detections':
      return detectedState(state, action.detections, action.currency, action.photo);
    case 'unsupported':
      return { ...state, phase: 'capture', detections: [], lines: [], photo: null, error: action.message };
    case 'mode':
      return { ...state, mode: action.mode, error: null };
    case 'count': {
      const lines = applyLine(state.lines, action.id, line => ({ ...line, count: normalizeCount(action.count), countConfirmed: true, source: line.source === 'manual' ? 'manual' : 'edited' }));
      return { ...state, lines, error: hugeTotal(lines) ? 'The cash-out total is too large' : null };
    }
    case 'confirmCount': {
      const lines = applyLine(state.lines, action.id, line => ({ ...line, countConfirmed: true, source: line.source === 'manual' ? 'manual' : 'verified' }));
      return { ...state, lines, error: null };
    }
    case 'denomination': {
      const normalized = normalizeDenomination(action.denomination);
      const lines = applyLine(state.lines, action.id, line => ({ ...line, denomination: normalized, denominationConfirmed: BigInt(normalized) > 0n, source: line.source === 'manual' ? 'manual' : line.source === 'verified' ? 'verified' : 'edited' }));
      return { ...state, lines, error: hugeTotal(lines) ? 'The cash-out total is too large' : null };
    }
    case 'colorDenomination': {
      const lines = applyColor(state, action.color, action.denomination);
      return { ...state, lines, error: hugeTotal(lines) ? 'The cash-out total is too large' : null };
    }
    case 'assign': {
      if (!state.lines.length) return state;
      const denomination = normalizeDenomination(action.denomination);
      const target = state.lines[0]!;
      const lines = state.mode === 'color' ? applyColor(state, target.colorFamily, denomination) : applyLine(state.lines, target.id, line => ({ ...line, denomination, denominationConfirmed: BigInt(denomination) > 0n, source: line.source === 'manual' ? 'manual' : line.source === 'verified' ? 'verified' : 'edited' }));
      return { ...state, lines, error: hugeTotal(lines) ? 'The cash-out total is too large' : null };
    }
    case 'label':
      return { ...state, lines: applyLine(state.lines, action.id, line => ({ ...line, label: action.label.slice(0, 40) || line.label })) };
    case 'add': {
      const seq = state.manualSeq + 1;
      const line: PhotoCashoutLine = {
        id: `manual-${seq}`,
        stackId: null,
        label: `Missed stack ${seq}`,
        colorFamily: 'unknown',
        count: 1,
        denomination: '0',
        confidence: 'low',
        flags: [],
        needsVerification: true,
        countConfirmed: false,
        denominationConfirmed: false,
        source: 'manual',
      };
      return { ...state, manualSeq: seq, lines: [...state.lines, line], error: null };
    }
    case 'remove': {
      return { ...state, lines: state.lines.filter(line => line.id !== action.id), error: null };
    }
    case 'payment':
      return { ...state, paidNow: action.paidNow, method: action.method ?? state.method, error: null };
    case 'note':
      return { ...state, note: action.note.slice(0, 500) };
    case 'occurredAt':
      return { ...state, occurredAt: action.occurredAt };
    case 'review': {
      const lines = normalizeLines(state.lines);
      if (!lines.length) return { ...state, error: 'Add at least one stack before reviewing' };
      const pending = needsVerificationCount(lines);
      if (pending) return { ...state, lines, error: `${pending === 1 ? 'A flagged stack needs' : `${pending} flagged stacks need`} a confirmed count and value, or removal, before review` };
      if (hugeTotal(lines)) return { ...state, lines, error: 'The cash-out total is too large' };
      return { ...state, phase: 'confirm', lines, error: null };
    }
    case 'back':
      return { ...state, phase: 'review', error: null };
    case 'freeze':
      return { ...state, frozen: true, phase: 'confirm', error: null };
    case 'thaw':
      return { ...state, frozen: false };
    case 'fail':
      return { ...state, error: action.message };
    default:
      return state;
  }
}

export type CashoutEntry = { amount_minor: string; paid_now: boolean; method?: PaymentMethod; note?: string };
export type CashoutPlan = { ok: true; entry: CashoutEntry } | { ok: false; error: string };
export function planCashout(state: PhotoCashoutState, session: SessionState): CashoutPlan {
  const problem = checkBinding(state.binding, session);
  if (problem) return { ok: false, error: bindingMessage(problem, session) };
  if (!state.lines.length) return { ok: false, error: 'Add at least one stack before confirming' };
  if (needsVerificationCount(state.lines)) return { ok: false, error: 'Confirm the count and value of every flagged stack, or remove it' };
  if (state.lines.some(line => BigInt(line.denomination) <= 0n)) return { ok: false, error: 'Choose a denomination for every stack' };
  let total: bigint;
  try {
    total = cashoutTotal(state.lines);
  } catch (problem) {
    return { ok: false, error: problem instanceof Error ? problem.message : 'The cash-out total is too large' };
  }
  return {
    ok: true,
    entry: {
      amount_minor: String(total),
      paid_now: state.paidNow,
      ...(state.paidNow ? { method: state.method } : {}),
      ...(state.note.trim() ? { note: state.note.trim() } : {}),
    },
  };
}
