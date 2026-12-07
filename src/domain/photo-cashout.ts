import { MAX_MINOR, currencyExponent, parseMoney } from './money.js';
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
  | 'no_layers'
  | 'invalid_count';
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
  countText: string;
  countError: string | null;
  denomination: string;
  denominationText: string;
  denominationError: string | null;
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
  currency: string;
  completenessConfirmed: boolean;
  error: string | null;
  photoSeq: number;
  loadingPhoto: boolean;
};
export const MAX_STACK_COUNT = 999;
export const QUICK_DENOMINATIONS = [1, 5, 25, 100] as const;

export const UNSUPPORTED_COUNT_FLAGS: readonly StackFlag[] = ['unseparated', 'occluded', 'edge_cut', 'sparse_fill', 'top_down', 'reflection', 'pitch_mismatch', 'no_layers', 'low_contrast', 'dark_stripes', 'invalid_count'];

const UNSUPPORTED_FLAG_LABELS: Record<StackFlag, string> = {
  unseparated: 'touching another stack',
  occluded: 'partly hidden',
  edge_cut: 'cut off by the frame',
  sparse_fill: 'fills only part of its outline',
  top_down: 'top-down view',
  reflection: 'glare or reflection',
  pitch_mismatch: 'uneven layer spacing',
  no_layers: 'no clear chip layers',
  low_contrast: 'low contrast against the table',
  dark_stripes: 'dark body with light stripes',
  invalid_count: 'an unusable photo count',
  mixed_colors: 'mixed colors',
  tilted: 'tilted view',
};

export function stackCountInvalid(stack: DetectedStack): boolean {
  return !Number.isFinite(stack.rawCount) || !Number.isInteger(stack.rawCount) || stack.rawCount < 1 || stack.rawCount > MAX_STACK_COUNT;
}

export function stackCountUnsupported(stack: DetectedStack): boolean {
  return stackCountInvalid(stack) || stack.confidence === 'low' || stack.flags.some(flag => UNSUPPORTED_COUNT_FLAGS.includes(flag));
}

export function countUnsupportedReason(stack: DetectedStack): string | null {
  if (!stackCountUnsupported(stack)) return null;
  const labels = [...new Set(stack.flags.filter(flag => UNSUPPORTED_COUNT_FLAGS.includes(flag)).map(flag => UNSUPPORTED_FLAG_LABELS[flag]))];
  return labels.length ? labels.join(', ') : 'not enough detail to read every chip';
}

export function countUnsupportedError(stack: DetectedStack, suffix = ''): string {
  if (stack.flags.includes('unseparated')) return `This region has an undecidable stack boundary. Inspect the photo and enter the chip count, or add separate stacks by hand${suffix}`;
  if (stack.flags.includes('occluded')) return `This stack is partly hidden. Inspect the photo and enter the chip count, or add separate stacks by hand${suffix}`;
  if (stackCountInvalid(stack)) return `The photo count is not a whole number of chips from 1 to ${MAX_STACK_COUNT}. Inspect the photo and enter the count${suffix}`;
  return `The photo cannot support a count for this stack (${countUnsupportedReason(stack)}). Inspect the photo and enter the chip count, or add separate stacks by hand${suffix}`;
}

function unsupportedLinesIn(lines: readonly PhotoCashoutLine[], detections: readonly DetectedStack[]): DetectedStack[] {
  return lines.filter(lineCountInvalid).map(line => detections.find(stack => stack.id === line.stackId)).filter((stack): stack is DetectedStack => Boolean(stack && stackCountUnsupported(stack)));
}

export function scaleDenomination(unit: number, currency: string): string {
  return String(BigInt(unit) * 10n ** BigInt(currencyExponent(currency)));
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

export type CountCheck = { count: number | null; error: string | null };
export function parseCountInput(text: string): CountCheck {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return { count: null, error: `Enter a whole number of chips from 1 to ${MAX_STACK_COUNT}.` };
  const count = BigInt(trimmed);
  if (count < 1n) return { count: null, error: 'Enter at least one chip.' };
  if (count > BigInt(MAX_STACK_COUNT)) return { count: null, error: `Enter ${MAX_STACK_COUNT} chips or fewer.` };
  return { count: Number(count), error: null };
}

export function lineCountInvalid(line: PhotoCashoutLine): boolean {
  return Boolean(line.countError) || line.count < 1 || line.count > MAX_STACK_COUNT || !Number.isInteger(line.count);
}

export function invalidCountCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(lineCountInvalid).length;
}

export function normalizeDenomination(value: string): string {
  if (!/^\d+$/.test(value)) return '0';
  const minor = BigInt(value);
  return minor > MAX_MINOR ? String(MAX_MINOR) : String(minor);
}

export type DenominationCheck = { minor: bigint | null; error: string | null };
export function parseDenominationInput(text: string, currency: string): DenominationCheck {
  if (!text.trim()) return { minor: null, error: 'Enter the value of one chip.' };
  let minor: bigint;
  try {
    minor = parseMoney(text, currency);
  } catch (problem) {
    return { minor: null, error: problem instanceof Error ? problem.message : `Enter a valid ${currency} chip value.` };
  }
  if (minor <= 0n) return { minor: null, error: 'Enter a chip value above zero.' };
  if (minor > MAX_MINOR) return { minor: null, error: `Enter a chip value of ${MAX_MINOR} minor units or less.` };
  return { minor, error: null };
}

export function lineValueInvalid(line: PhotoCashoutLine): boolean {
  let minor = 0n;
  try {
    minor = BigInt(line.denomination);
  } catch {
    minor = 0n;
  }
  return Boolean(line.denominationError) || minor <= 0n;
}

export function invalidValueCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(lineValueInvalid).length;
}

export function lineComplete(line: PhotoCashoutLine): boolean {
  return !lineCountInvalid(line) && !lineValueInvalid(line);
}

export function completeLineCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(lineComplete).length;
}

export function lineTotal(line: PhotoCashoutLine): bigint {
  if (lineCountInvalid(line) || lineValueInvalid(line)) return 0n;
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
    result.push({ ...line });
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
    currency,
    completenessConfirmed: false,
    error: null,
    photoSeq: 0,
    loadingPhoto: false,
  };
}

export function linesFromDetections(detections: readonly DetectedStack[], currency: string): PhotoCashoutLine[] {
  return detections.map((stack, index) => {
    const invalidCount = stackCountInvalid(stack);
    const ambiguous = stack.flags.includes('unseparated');
    const occluded = stack.flags.includes('occluded');
    const unresolved = stackCountUnsupported(stack);
    const uncertain = true;
    const count = unresolved ? 0 : Math.max(1, normalizeCount(stack.rawCount));
    return {
      id: `detected-${index + 1}`,
      stackId: stack.id,
      label: stack.label || `Stack ${index + 1}`,
      colorFamily: stack.colorFamily,
      count,
      countText: unresolved ? '' : String(count),
      countError: ambiguous ? 'Undecidable stack boundary. Inspect the photo and enter the chip count, or add separate stacks by hand.' : occluded ? 'Partly hidden stack. Inspect the photo and enter the chip count, or add separate stacks by hand.' : invalidCount ? `Photo count is not a whole number from 1 to ${MAX_STACK_COUNT}. Enter the count.` : unresolved ? `The photo cannot support a count for this stack (${countUnsupportedReason(stack)}). Inspect the photo and enter the chip count, or add separate stacks by hand.` : null,
      denomination: '0',
      denominationText: '',
      denominationError: parseDenominationInput('', currency).error,
      confidence: stack.confidence,
      flags: invalidCount ? [...new Set([...stack.flags, 'invalid_count' as StackFlag])] : [...stack.flags],
      needsVerification: uncertain,
      countConfirmed: false,
      denominationConfirmed: false,
      source: 'detected' as PhotoLineSource,
    };
  });
}

export function lineNeedsAction(line: PhotoCashoutLine): boolean {
  return !line.countConfirmed || !line.denominationConfirmed;
}

export function unconfirmedCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(lineNeedsAction).length;
}

export function unconfirmedCountCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(line => !line.countConfirmed && !lineCountInvalid(line)).length;
}

export function unconfirmedValueCount(lines: readonly PhotoCashoutLine[]): number {
  return lines.filter(line => !line.denominationConfirmed && !lineValueInvalid(line)).length;
}

export function confirmableLines(lines: readonly PhotoCashoutLine[]): PhotoCashoutLine[] {
  return lines.filter(line => !lineNeedsAction(line) && !lineValueInvalid(line) && !lineCountInvalid(line));
}

export function confirmableTotalText(lines: readonly PhotoCashoutLine[]): string {
  return cashoutTotalText(confirmableLines(lines));
}

export function lineProvenance(line: PhotoCashoutLine): 'Photo estimate' | 'Verified' | 'Edited' | 'Added by hand' {
  if (line.source === 'manual') return 'Added by hand';
  if (line.source === 'verified') return 'Verified';
  if (line.source === 'edited') return 'Edited';
  return 'Photo estimate';
}

export function lineFollowsColor(line: PhotoCashoutLine): boolean {
  return line.source !== 'manual' && line.colorFamily !== 'unknown';
}

export function detectedState(state: PhotoCashoutState, detections: readonly DetectedStack[], currency: string, photo: { width: number; height: number }): PhotoCashoutState {
  return {
    ...state,
    phase: 'review',
    detections: [...detections],
    lines: linesFromDetections(detections, currency),
    photo,
    manualSeq: 0,
    currency,
    completenessConfirmed: false,
    error: null,
    loadingPhoto: false,
  };
}

function applyLine(lines: readonly PhotoCashoutLine[], id: string, change: (line: PhotoCashoutLine) => PhotoCashoutLine): PhotoCashoutLine[] {
  return lines.map(line => (line.id === id ? change(line) : line));
}

function applyDenominationText(line: PhotoCashoutLine, text: string, currency: string): PhotoCashoutLine {
  const check = parseDenominationInput(text, currency);
  return {
    ...line,
    denomination: check.minor === null ? '0' : String(check.minor),
    denominationText: text,
    denominationError: check.error,
    denominationConfirmed: check.minor !== null,
    source: line.source,
  };
}

function applyCountText(line: PhotoCashoutLine, text: string): PhotoCashoutLine {
  const check = parseCountInput(text);
  return {
    ...line,
    count: check.count ?? 0,
    countText: text,
    countError: check.error,
    countConfirmed: check.count !== null,
    flags: check.count === null ? line.flags : line.flags.filter(flag => flag !== 'invalid_count'),
    source: line.source === 'manual' ? 'manual' : 'edited',
  };
}

function applyColor(state: PhotoCashoutState, color: ColorFamily, text: string): PhotoCashoutLine[] {
  return state.lines.map(line => (lineFollowsColor(line) && line.colorFamily === color ? {
    ...applyDenominationText(line, text, state.currency),
  } : line));
}

function manualLine(seq: number): PhotoCashoutLine {
  return {
    id: `manual-${seq}`,
    stackId: null,
    label: `Missed stack ${seq}`,
    colorFamily: 'unknown',
    count: 1,
    countText: '1',
    countError: null,
    denomination: '0',
    denominationText: '',
    denominationError: 'Enter the value of one chip.',
    confidence: 'low',
    flags: [],
    needsVerification: true,
    countConfirmed: false,
    denominationConfirmed: false,
    source: 'manual',
  };
}

export type PhotoCashoutAction =
  | { type: 'beginPhoto'; requestId: number }
  | { type: 'detections'; detections: DetectedStack[]; currency: string; photo: { width: number; height: number }; requestId?: number }
  | { type: 'unsupported'; message: string; requestId?: number }
  | { type: 'noDetections'; message: string; photo: { width: number; height: number } | null; requestId?: number }
  | { type: 'hand' }
  | { type: 'mode'; mode: AssignmentMode }
  | { type: 'count'; id: string; count: string }
  | { type: 'confirmCount'; id: string }
  | { type: 'denomination'; id: string; denomination: string }
  | { type: 'colorDenomination'; color: ColorFamily; denomination: string }
  | { type: 'assign'; denomination: string }
  | { type: 'completeness'; confirmed: boolean }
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

export function hugeTotal(lines: readonly PhotoCashoutLine[]): boolean {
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
    case 'beginPhoto':
      if (action.requestId < state.photoSeq) return state;
      return { ...state, phase: 'capture', loadingPhoto: true, detections: [], lines: [], photo: null, manualSeq: 0, completenessConfirmed: false, frozen: false, error: null, photoSeq: action.requestId };
    case 'detections':
      if (action.requestId !== undefined && action.requestId !== state.photoSeq) return state;
      return detectedState(state, action.detections, action.currency, action.photo);
    case 'noDetections':
      if (action.requestId !== undefined && action.requestId !== state.photoSeq) return state;
      return { ...state, phase: 'capture', loadingPhoto: false, detections: [], lines: [], photo: action.photo, manualSeq: 0, completenessConfirmed: false, error: action.message };
    case 'hand': {
      if (state.loadingPhoto || !state.photo) return state;
      const line = manualLine(1);
      return { ...state, phase: 'review', loadingPhoto: false, detections: [], lines: [line], manualSeq: 1, completenessConfirmed: false, error: null };
    }
    case 'unsupported': {
      if (action.requestId !== undefined && action.requestId < state.photoSeq) return state;
      return { ...state, phase: 'capture', loadingPhoto: false, detections: [], lines: [], photo: null, manualSeq: 0, completenessConfirmed: false, error: action.message, photoSeq: action.requestId ?? state.photoSeq + 1 };
    }
    case 'mode':
      return { ...state, mode: action.mode, error: null };
    case 'count': {
      const lines = applyLine(state.lines, action.id, line => applyCountText(line, action.count));
      return { ...state, lines, error: hugeTotal(lines) ? 'The cash-out total is too large' : null };
    }
    case 'confirmCount': {
      const target = state.lines.find(line => line.id === action.id);
      if (!target || lineCountInvalid(target)) {
        const stack = target ? state.detections.find(item => item.id === target.stackId) : undefined;
        return { ...state, error: stack && stackCountUnsupported(stack) ? countUnsupportedError(stack) : `Enter a whole number of chips from 1 to ${MAX_STACK_COUNT} before confirming the count` };
      }
      const lines = applyLine(state.lines, action.id, line => ({ ...line, countConfirmed: true, source: line.source === 'manual' ? 'manual' : 'verified' }));
      return { ...state, lines, error: null };
    }
    case 'denomination': {
      const lines = applyLine(state.lines, action.id, line => applyDenominationText(line, action.denomination, state.currency));
      return { ...state, lines, error: null };
    }
    case 'colorDenomination': {
      const lines = applyColor(state, action.color, action.denomination);
      return { ...state, lines, error: null };
    }
    case 'assign': {
      if (!state.lines.length) return state;
      const target = state.lines[0]!;
      const lines = state.mode === 'color' && lineFollowsColor(target) ? applyColor(state, target.colorFamily, action.denomination) : applyLine(state.lines, target.id, line => applyDenominationText(line, action.denomination, state.currency));
      return { ...state, lines, error: null };
    }
    case 'completeness':
      return { ...state, completenessConfirmed: action.confirmed, error: null };
    case 'label':
      return { ...state, lines: applyLine(state.lines, action.id, line => ({ ...line, label: action.label.slice(0, 40) || line.label })) };
    case 'add': {
      const seq = state.manualSeq + 1;
      const line = manualLine(seq);
      return { ...state, manualSeq: seq, lines: [...state.lines, line], completenessConfirmed: false, error: null };
    }
    case 'remove': {
      return { ...state, lines: state.lines.filter(line => line.id !== action.id), completenessConfirmed: false, error: null };
    }
    case 'payment':
      return { ...state, paidNow: action.paidNow, method: action.method ?? state.method, error: null };
    case 'note':
      return { ...state, note: action.note.slice(0, 500) };
    case 'occurredAt':
      return { ...state, occurredAt: action.occurredAt };
    case 'review': {
      if (state.loadingPhoto) return { ...state, error: 'Wait for the photo to finish loading before review' };
      const lines = normalizeLines(state.lines);
      if (!lines.length) return { ...state, error: 'Add at least one stack before reviewing' };
      const invalidCount = invalidCountCount(lines);
      const unsupported = unsupportedLinesIn(lines, state.detections);
      const undecided = unsupported.filter(stack => stack.flags.includes('unseparated')).length;
      if (invalidCount) return { ...state, lines, error: unsupported.length ? undecided === unsupported.length ? `${undecided === 1 ? 'A stack has' : `${undecided} stacks have`} an undecidable boundary. Inspect the photo and enter the chip count, or add separate stacks by hand, before review` : `${unsupported.length === 1 ? 'A stack has' : `${unsupported.length} stacks have`} a photo count the chips do not support (${[...new Set(unsupported.map(countUnsupportedReason))].join('; ')}). Inspect the photo and enter the chip count, or add separate stacks by hand, before review` : `${invalidCount === 1 ? 'A stack needs' : `${invalidCount} stacks need`} a whole number of chips from 1 to ${MAX_STACK_COUNT}. Fix the count or remove the stack before review` };
      const invalid = invalidValueCount(lines);
      if (invalid) return { ...state, lines, error: `${invalid === 1 ? 'A stack needs' : `${invalid} stacks need`} a chip value above zero. Enter a value or remove the stack before review` };
      const pending = unconfirmedCount(lines);
      if (pending) return { ...state, lines, error: `${pending === 1 ? 'A stack needs' : `${pending} stacks need`} an explicit count and value confirmation, or removal, before review` };
      if (!state.completenessConfirmed) return { ...state, lines, error: 'Confirm that every chip stack is accounted for, including hidden ones, before review' };
      if (hugeTotal(lines)) return { ...state, lines, error: 'The cash-out total is too large' };
      return { ...state, phase: 'confirm', lines, error: null };
    }
    case 'back':
      return { ...state, phase: 'review', error: null };
    case 'freeze': {
      if (state.loadingPhoto) return { ...state, error: 'Wait for the photo to finish loading before confirming' };
      const invalidCount = invalidCountCount(state.lines);
      if (invalidCount) {
        const unsupported = unsupportedLinesIn(state.lines, state.detections);
        return { ...state, error: unsupported.length ? countUnsupportedError(unsupported[0]!) : `Enter a whole number of chips from 1 to ${MAX_STACK_COUNT} for every stack, or remove the stack` };
      }
      if (invalidValueCount(state.lines)) return { ...state, error: 'Enter a chip value above zero for every stack, or remove the stack' };
      if (unconfirmedCount(state.lines)) return { ...state, error: 'Confirm the count and value of every stack, or remove it' };
      if (!state.completenessConfirmed) return { ...state, error: 'Confirm that every chip stack is accounted for before confirming' };
      return { ...state, frozen: true, phase: 'confirm', error: null };
    }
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
  if (state.loadingPhoto) return { ok: false, error: 'Wait for the photo to finish loading before confirming' };
  const problem = checkBinding(state.binding, session);
  if (problem) return { ok: false, error: bindingMessage(problem, session) };
  if (!state.lines.length) return { ok: false, error: 'Add at least one stack before confirming' };
  if (invalidCountCount(state.lines)) {
    const unsupported = unsupportedLinesIn(state.lines, state.detections);
    return { ok: false, error: unsupported.length ? countUnsupportedError(unsupported[0]!) : `Enter a whole number of chips from 1 to ${MAX_STACK_COUNT} for every stack, or remove the stack` };
  }
  if (invalidValueCount(state.lines)) return { ok: false, error: 'Enter a chip value above zero for every stack, or remove the stack' };
  if (unconfirmedCount(state.lines)) return { ok: false, error: 'Confirm the count and value of every stack, or remove it' };
  if (!state.completenessConfirmed) return { ok: false, error: 'Confirm that every chip stack is accounted for before confirming' };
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
