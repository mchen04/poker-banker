import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import type { Banker, BankerClient, OutboxItem } from '../data';
import { beginDraftSubmission, deleteDraft, dismissDraftConflict, DraftConflictError, draftConflict, draftConflictNotice, draftConflictNotices, draftSaveFailed, hasRetainedDraft, enqueue, flushDraftWrites, peekDraft, peekRecoveredDrafts, prepareDraftSubmission, readDraft, replaySubmittedDraft, writeDraft, type DraftCursor, type DraftRequest, type RecoveredDraft, listRecoveredDrafts, resolveRecoveredDraft, editRecoveredDraft } from '../data';
import type { LedgerEntry, SessionState } from '../../domain/session';
import { currencyExponent, formatMoney } from '../../domain/money';
import { formatRational, formatSquareRoot, type Rational } from '../../domain/rational';
import { CloseIcon, FieldGroup, ReadingField } from './ui';
import { beginSheetSession, endSheetSession, tableScroll } from '../scroll';
import type { FocusRequest } from './Destructive';

export type SheetState = { kind: string; player?: string; entry?: string; amount?: string; suggestion?: { id: string; display_name: string; session: string } } | null;
export type RestoreUndo = { path: string; done: string; sessionId: string | null; reopen?: string };
export type ClientState = {
  banker: Banker | null;
  client: BankerClient | null;
  state: SessionState | null;
  online: boolean;
  pending: OutboxItem[];
  open: (sheet: SheetState) => void;
  openSessions: () => void;
  update: (state: SessionState) => void;
  notify: (text: string, target?: { playerId?: string; entryId?: string }, scrollY?: number) => void;
  updateBanner?: ReactNode;
  formBusy: boolean;
  setFormBusy: (busy: boolean) => void;
  isCurrent?: () => boolean;
  mutate: (path: string, body: Record<string, unknown>, method?: string) => Promise<SessionState>;
  offerUndo: (text: string, undo: RestoreUndo) => void;
  choose: (id: string | null, notice?: string) => void;
  recoverFocus?: (request: FocusRequest) => void;
};
export type ClientActions = Pick<
  ClientState,
  'banker' | 'client' | 'open' | 'openSessions' | 'update' | 'notify' | 'mutate' | 'offerUndo' | 'choose' | 'recoverFocus' | 'setFormBusy' | 'isCurrent'
>;
export const ClientContext = createContext<ClientState | null>(null);
export const ClientActionsContext = createContext<ClientActions | null>(null);
export const ClientOnlineContext = createContext<boolean | null>(null);
export const ClientPendingVoidsContext = createContext<ReadonlySet<string> | null>(null);
export const EMPTY_VOID_SET: ReadonlySet<string> = new Set();

export function useClient() {
  const value = useContext(ClientContext);
  if (!value) throw new Error('Table is unavailable');
  return value;
}
export function useClientActions(): ClientActions {
  const actions = useContext(ClientActionsContext);
  if (actions) return actions;
  const value = useContext(ClientContext);
  if (!value) throw new Error('Table is unavailable');
  return value;
}
export function useClientOnline(): boolean {
  const online = useContext(ClientOnlineContext);
  if (online !== null) return online;
  const value = useContext(ClientContext);
  if (!value) throw new Error('Table is unavailable');
  return value.online;
}
export function useClientPendingVoids(sessionId: string): ReadonlySet<string> {
  const voids = useContext(ClientPendingVoidsContext);
  if (voids !== null) return voids;
  const value = useContext(ClientContext);
  if (!value || !value.pending.length) return EMPTY_VOID_SET;
  const ids = new Set<string>();
  for (const item of value.pending) {
    if (item.session_id !== sessionId) continue;
    const match = /\/entries\/([^/]+)\/void$/.exec(item.path);
    if (match) ids.add(match[1]!);
  }
  return ids.size ? ids : EMPTY_VOID_SET;
}
export function money(value: string, currency: string) { return formatMoney(BigInt(value), currency); }
export function amountPlaceholder(currency: string) { const exponent = currencyExponent(currency); return exponent === 0 ? '0' : `0.${'0'.repeat(exponent)}`; }
export function useEntryTime(stored: string, fallback: string, store: (value: string) => void) {
  const [typed, setTyped] = useState<string | null>(null);
  const current = typed !== null && stored === typed;
  return { value: current ? typed : stored || fallback, onChange: (event: ChangeEvent<HTMLInputElement>) => { setTyped(event.target.value); store(event.target.value); } };
}
export function revealField(id: string) {
  requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
}
export function useRevealError(id: string, error: string) {
  useEffect(() => { if (error) revealField(id); }, [id, error]);
}
export function useFocusRefresh(enabled: boolean, onRefresh: () => void, cooldownMs = 250) {
  const callback = useRef(onRefresh);
  callback.current = onRefresh;
  useEffect(() => {
    if (!enabled) return;
    let lastTrigger = -Infinity;
    const trigger = () => {
      if (document.visibilityState === 'hidden' || !navigator.onLine) return;
      const now = Date.now();
      if (now - lastTrigger < cooldownMs) return;
      lastTrigger = now;
      callback.current();
    };
    const resetCooldown = () => { lastTrigger = -Infinity; };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') resetCooldown();
      else trigger();
    };
    for (const type of ['focus', 'pageshow', 'online']) window.addEventListener(type, trigger);
    window.addEventListener('blur', resetCooldown);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      for (const type of ['focus', 'pageshow', 'online']) window.removeEventListener(type, trigger);
      window.removeEventListener('blur', resetCooldown);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, cooldownMs]);
}
export function resultMoney(value: string, currency: string) {
  const amount = BigInt(value);
  return amount === 0n ? 'Even' : `${amount > 0n ? '+' : ''}${money(value, currency)}`;
}
export function resultCurrencyDecimal(value: Rational, currency: string) {
  return resultMoney(formatRational(value, 0).replace('−', '-'), currency);
}
export function resultNumber(value: Rational) {
  const text = formatRational(value);
  return /^0(?:\.0+)?$/.test(text) ? 'Even' : `${text.startsWith('−') ? '' : '+'}${text}`;
}
export function decimal(value: string, currency: string) {
  const exponent = currencyExponent(currency);
  const amount = BigInt(value);
  const scale = 10n ** BigInt(exponent);
  return `${amount / scale}${exponent ? `.${String(amount % scale).padStart(exponent, '0')}` : ''}`;
}
export function currencyDecimal(value: Rational, currency: string, squareRoot = false) {
  const exponent = currencyExponent(currency);
  const scale = 10n ** BigInt(exponent);
  const scaled = { numerator: value.numerator, denominator: String(BigInt(value.denominator) * (squareRoot ? scale * scale : scale)) };
  const text = squareRoot ? formatSquareRoot(scaled, exponent) : formatRational(scaled, exponent);
  return money(text.replace('−', '-').replace('.', ''), currency);
}
export function duration(value: string | null, showSeconds = false) {
  if (value === null) return 'No time recorded';
  const seconds = BigInt(value) / 1000n;
  const hours = seconds / 3600n;
  const minutes = (seconds % 3600n) / 60n;
  const remainder = seconds % 60n;
  if (showSeconds) return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  return hours > 0n ? `${hours} h ${String(minutes).padStart(2, '0')} min` : `${minutes} min`;
}
const sessionDateFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
export function sessionLabel(session: { played_on: string; name: string }) {
  return `${sessionDateFormat.format(new Date(`${session.played_on}T12:00:00`))} · ${session.name}`;
}
export const entryLabels: Record<LedgerEntry['kind'], string> = { buy_in: 'Buy-in', cash_out: 'Cash-out', payment_in: 'Player paid bank', payment_out: 'Bank paid player', expense: 'Tips and meals' };
export const entryNouns: Record<LedgerEntry['kind'], string> = { buy_in: 'buy-in', cash_out: 'cash-out', payment_in: 'payment', payment_out: 'payout', expense: 'tips and meals' };
export function methodLabel(method: string | null) { return method ? method.charAt(0).toUpperCase() + method.slice(1) : ''; }
export function useDraft<T extends object>(key: string, initial: T, options: { requireConflictReview?: boolean } = {}) {
  const client = useContext(ClientContext);
  type Value = T & { __submitted?: DraftRequest };
  const boot = useRef<{ key: string; value: Value; cursor: DraftCursor; ready: boolean; error: string; notice: DraftConflictError | null } | null>(null);
  if (!boot.current || boot.current.key !== key) {
    const observation: DraftCursor = {};
    const peeked = typeof peekDraft === 'function' ? peekDraft<Value>(key, observation) : { hit: false as const };
    const notice = peeked.hit && typeof draftConflictNotice === 'function' ? draftConflictNotice(key) ?? null : null;
    const failed = peeked.hit && typeof draftSaveFailed === 'function' && draftSaveFailed(key);
    const resolved = peeked.hit ? (peeked.value ?? initial) : initial;
    boot.current = {
      key,
      value: resolved,
      cursor: peeked.hit ? observation : {},
      ready: peeked.hit,
      error: notice ? notice.message : failed ? 'Not saved on this device' : '',
      notice,
    };
  }
  const [value, setValue] = useState<Value>(boot.current.value);
  const latestValue = useRef<Value>(boot.current.value);
  const cursor = useRef<DraftCursor>(boot.current.cursor);
  const [ready, setReady] = useState(boot.current.ready);
  const [error, setError] = useState(boot.current.error);
  const [reviewRequired, setReviewRequired] = useState(false);
  const reviewBlocked = useRef(false);
  const [shownNotice, setShownNotice] = useState<DraftConflictError | null>(boot.current.notice);
  const initialValue = useRef(initial);
  const previousKey = useRef(key);
  const hydratedKey = useRef<string | null>(boot.current.ready ? key : null);
  const submitted = useRef<DraftRequest | undefined>(boot.current.ready ? boot.current.value.__submitted : undefined);
  const retainedEdit = useRef(false);
  const retainedEditMessage = 'This form was submitted in another tab. Your later edit is kept. Check the saved result before submitting it.';
  const inFlight = useRef<symbol | undefined>(undefined);
  const scope = useRef({ active: true, version: 0 });
  if (previousKey.current !== key) {
    scope.current.active = false;
    scope.current = { active: true, version: 0 };
    initialValue.current = initial; previousKey.current = key; inFlight.current = undefined; reviewBlocked.current = false;
    hydratedKey.current = null;
    if (boot.current.ready) {
      latestValue.current = boot.current.value;
      cursor.current = boot.current.cursor;
      submitted.current = boot.current.value.__submitted;
      retainedEdit.current = false;
    } else {
      submitted.current = undefined;
      cursor.current = {};
    }
  }
  const owner = scope.current;
  const current = () => scope.current === owner && owner.active && (!client || (client.banker?.id === key.split('/')[0] && client.isCurrent?.() !== false));
  const capture = () => { const version = owner.version; return () => current() && owner.version === version; };
  function adopt(next: Value) { latestValue.current = next; submitted.current = next.__submitted; retainedEdit.current = false; setValue(next); }
  function adoptObserved(next: Value, observation: DraftCursor) {
    const waiting = retainedEdit.current;
    adopt(next);
    if (observation.submitted) { submitted.current = observation.submitted; retainedEdit.current = true; setError(retainedEditMessage); }
    else if (waiting) setError(previous => previous === retainedEditMessage ? '' : previous);
  }
  function requireReview() { if (options.requireConflictReview) { reviewBlocked.current = true; setReviewRequired(true); } }
  function acknowledgeReview() {
    if (!current() || !reviewBlocked.current) return;
    reviewBlocked.current = false; setReviewRequired(false); setError('');
  }
  function refreshConflict(problem: { value: unknown; version: string | null; message: string }) {
    requireReview();
    const next = problem.value as Value | undefined;
    cursor.current.version = problem.version;
    setShownNotice(problem instanceof DraftConflictError ? problem : draftConflictNotice(key) ?? null);
    if (next) adopt(next);
    else freshValue(current);
    setError(problem.message);
  }
  useEffect(() => {
    owner.active = true;
    const isCurrent = capture();
    if (hydratedKey.current === key) {
      return () => { owner.active = false; owner.version++; };
    }
    const syncObservation: DraftCursor = {};
    const peeked = typeof peekDraft === 'function' ? peekDraft<Value>(key, syncObservation) : { hit: false as const };
    if (peeked.hit) {
      hydratedKey.current = key;
      reviewBlocked.current = false; setReviewRequired(false);
      cursor.current = syncObservation;
      adopt(peeked.value ?? initialValue.current);
      const notice = typeof draftConflictNotice === 'function' ? draftConflictNotice(key) : undefined;
      const failed = typeof draftSaveFailed === 'function' && draftSaveFailed(key);
      setShownNotice(notice ?? null);
      setError(notice ? notice.message : failed ? 'Not saved on this device' : '');
      setReady(true);
      return () => { owner.active = false; owner.version++; };
    }
    setReady(false);
    setError(''); setShownNotice(null); reviewBlocked.current = false; setReviewRequired(false);
    const observation: DraftCursor = {};
    void readDraft<Value>(key, observation).then(saved => {
      if (!isCurrent()) return;
      cursor.current = observation; adopt(saved ?? initialValue.current);
      const notice = draftConflictNotice(key);
      if (notice) { setShownNotice(notice); setError(notice.message); }
      setReady(true);
    }).catch(problem => { if (isCurrent()) { const message = problem instanceof Error ? problem.message : 'Could not restore the draft'; setError(message); storageFailure(problem); } });
    return () => { owner.active = false; owner.version++; };
  }, [key]);
  useLayoutEffect(() => {
    if (!shownNotice || shownNotice.key !== key || !ready || !current() || error !== shownNotice.message) return;
    dismissDraftConflict(shownNotice);
    setShownNotice(previous => previous === shownNotice ? null : previous);
  }, [key, ready, error, shownNotice]);
  useEffect(() => {
    const refresh = () => {
      if (!current()) return;
      const conflict = draftConflict(key, cursor.current, latestValue.current);
      if (conflict && !inFlight.current) { refreshConflict(conflict); return; }
      setError(previous => draftSaveFailed(key) ? 'Not saved on this device' : previous === 'Not saved on this device' ? '' : previous);
      if (!submitted.current || inFlight.current || draftSaveFailed(key)) return;
      const isCurrent = capture();
      const previous = latestValue.current;
      const observation: DraftCursor = {};
      void readDraft<Value>(key, observation, { includeNext: retainedEdit.current }).then(saved => {
        if (!isCurrent() || latestValue.current !== previous || inFlight.current || draftSaveFailed(key)) return;
        cursor.current = observation;
        if (saved) adoptObserved(saved, observation);
        else freshValue(isCurrent);
      }).catch(problem => { if (isCurrent()) storageFailure(problem); });
    };
    const refreshSaved = () => {
      if (!current() || inFlight.current) return;
      const isCurrent = capture();
      const previous = latestValue.current;
      const observation: DraftCursor = {};
      void readDraft<Value>(key, observation, { includeNext: retainedEdit.current }).then(saved => {
        if (!isCurrent() || latestValue.current !== previous || inFlight.current || draftSaveFailed(key)) return;
        const edited = saved === undefined ? observation.version !== cursor.current.version : JSON.stringify(saved) !== JSON.stringify(previous);
        if (edited) requireReview();
        cursor.current = observation;
        if (saved) adoptObserved(saved, observation);
        else if (edited) freshValue(isCurrent);
        if (edited) setError('This draft was edited in another tab. Review the latest draft and submit again.');
        else setError(previous => previous === 'Not saved on this device' ? '' : previous);
      }).catch(problem => { if (isCurrent()) storageFailure(problem); });
    };
    refresh(); window.addEventListener('pb-draft', refresh); window.addEventListener('pb-storage-saved', refreshSaved);
    return () => { window.removeEventListener('pb-draft', refresh); window.removeEventListener('pb-storage-saved', refreshSaved); };
  }, [key]);
  function update(next: T) {
    if (!ready || cursor.current.version === undefined || !current() || (submitted.current && !retainedEdit.current) || inFlight.current || reviewBlocked.current) return;
    const isCurrent = capture();
    const earlier = retainedEdit.current ? submitted.current : undefined;
    adopt(next);
    if (earlier) { submitted.current = earlier; retainedEdit.current = true; }
    void writeDraft(key, next, cursor.current).then(() => {
      if (!isCurrent() || latestValue.current !== next || draftSaveFailed(key)) return;
      if (cursor.current.submitted) {
        submitted.current = cursor.current.submitted;
        retainedEdit.current = true;
        setError(retainedEditMessage);
      } else {
        if (retainedEdit.current) {
          submitted.current = undefined;
          retainedEdit.current = false;
        }
        setError('');
      }
    }).catch(problem => { if (isCurrent() && latestValue.current === next) { if (problem instanceof DraftConflictError) refreshConflict(problem); else { setError('Not saved on this device'); storageFailure(problem); } } });
  }
  function freshValue(isCurrent: () => boolean) {
    if (!isCurrent()) return;
    submitted.current = undefined;
    const fresh = { ...initialValue.current, ...('op_id' in initialValue.current ? { op_id: crypto.randomUUID() } : {}) };
    adopt(fresh);
  }
  async function clear() {
    if (retainedEdit.current) throw new Error(retainedEditMessage);
    if (!ready || cursor.current.version === undefined) throw new Error('Restoring draft. Wait before changing this form.');
    const isCurrent = capture();
    if (!isCurrent()) return;
    const previous = latestValue.current;
    const message = 'This draft changed while discarding. Review your latest edit before discarding again.';
    try { await deleteDraft(key, isCurrent, cursor.current); }
    catch (problem) {
      if (isCurrent()) {
        if (problem instanceof DraftConflictError) {
          if (latestValue.current !== previous) setError(message);
          else refreshConflict(problem);
        } else storageFailure(problem);
      }
      throw problem;
    }
    if (!isCurrent()) return;
    if (latestValue.current !== previous) { setError(message); throw new Error(message); }
    freshValue(isCurrent);
  }
  function discardOnClose() {
    if (retainedEdit.current || !ready || cursor.current.version === undefined || !current() || inFlight.current) return;
    // Account-scoped guard lets cleanup finish after unmount without blocking Cancel on contended IndexedDB writes.
    const ownerId = key.split('/')[0];
    const stillOwned = () => !client || (client.banker?.id === ownerId && client.isCurrent?.() !== false);
    void deleteDraft(key, stillOwned, cursor.current).catch(problem => {
      if (!stillOwned() || problem instanceof DraftConflictError) return;
      storageFailure(problem);
    });
  }
  async function queue(input: Parameters<typeof enqueue>[0]) {
    if (retainedEdit.current) throw new Error(retainedEditMessage);
    if (!ready || cursor.current.version === undefined) throw new Error('Restoring draft. Wait before changing this form.');
    const isCurrent = capture();
    if (!isCurrent()) throw new Error('Account changed or this form is no longer open. Check your saved work.');
    if (inFlight.current) throw new Error('Wait for this entry to finish saving');
    const flight = Symbol();
    inFlight.current = flight;
    setError('');
    try {
      const result = await enqueue({ ...input, draft_key: key, draft_cursor: cursor.current, draft_value: latestValue.current });
      if (!isCurrent()) throw new Error('Account changed or this form is no longer open. Check your saved work.');
      if ('draft_conflict' in result) { refreshConflict(result); throw new Error(result.message); }
      return result;
    } catch (problem) { if (isCurrent() && problem instanceof DraftConflictError) refreshConflict(problem); throw problem; }
    finally { if (inFlight.current === flight) inFlight.current = undefined; }
  }
  async function perform<R>(request: DraftRequest, first: boolean): Promise<R> {
    if (!ready || cursor.current.version === undefined) throw new Error('Restoring draft. Wait before changing this form.');
    const isCurrent = capture();
    const ensureCurrent = () => { if (!isCurrent()) throw new Error('Account changed or this form is no longer open. Check your saved work.'); };
    ensureCurrent();
    if (inFlight.current) throw new Error('Wait for this saved result to finish checking');
    const flight = Symbol();
    inFlight.current = flight;
    const finishSubmission = typeof beginDraftSubmission === 'function' ? beginDraftSubmission(key) : () => {};
    setError('');
    try {
      if (first) {
        const prepared = await prepareDraftSubmission(key, value, request, isCurrent, cursor.current);
        ensureCurrent();
        if (prepared.previouslyConfirmed) {
          const message = 'This draft was edited in another tab. Review the latest draft and submit again.';
          refreshConflict({ value: prepared.value, version: cursor.current.version ?? null, message });
          throw new Error(message);
        }
        adopt(prepared.value);
      }
      let result: R;
      try { result = await replaySubmittedDraft<R>(key, isCurrent, cursor.current); }
      catch (problem) {
        ensureCurrent();
        if (problem instanceof DraftConflictError) throw problem;
        const observation: DraftCursor = {};
        const restored = await readDraft<Value>(key, observation);
        ensureCurrent();
        if (restored && !restored.__submitted) {
          cursor.current = observation;
          adopt(restored);
        }
        throw problem;
      }
      ensureCurrent();
      const observation: DraftCursor = {};
      const retained = await readDraft<Value>(key, observation);
      ensureCurrent();
      cursor.current = observation;
      if (retained) adopt(retained);
      else freshValue(isCurrent);
      if (result && typeof result === 'object' && 'session' in result) client?.update(result as unknown as SessionState);
      return result;
    } catch (problem) { if (isCurrent() && problem instanceof DraftConflictError) refreshConflict(problem); throw problem; }
    finally {
      if (inFlight.current === flight) inFlight.current = undefined;
      finishSubmission();
    }
  }
  async function submit<R>(path: string, body: Record<string, unknown>, method = 'POST') {
    if (retainedEdit.current) throw new Error(retainedEditMessage);
    const request = submitted.current ?? { path, body: structuredClone(body), method };
    return perform<R>(request, !submitted.current);
  }
  async function reconcile<R>() {
    if (!submitted.current) throw new Error('There is no submitted form to check');
    return perform<R>(submitted.current, false);
  }
  async function withSnapshot<R>(action: (value: Value, observation: DraftCursor) => Promise<R>, allowReviewRequired = false): Promise<R> {
    if (!ready || cursor.current.version === undefined) throw new Error('Restoring draft. Wait before changing this form.');
    const isCurrent = capture();
    if (!isCurrent()) throw new Error('Account changed or this form is no longer open. Check your saved work.');
    if (retainedEdit.current) throw new Error(retainedEditMessage);
    if (inFlight.current) throw new Error('Wait for this draft to finish saving');
    if (reviewBlocked.current && !allowReviewRequired) throw new Error('Review the saved draft before changing or resubmitting it.');
    const flight = Symbol();
    const expected = JSON.stringify(latestValue.current);
    inFlight.current = flight;
    try {
      await flushDraftWrites();
      if (!isCurrent()) throw new Error('Account changed or this form is no longer open. Check your saved work.');
      if (JSON.stringify(latestValue.current) !== expected) { requireReview(); throw new Error('This draft was edited in another tab. Review the latest draft and submit again.'); }
      if (reviewBlocked.current && !allowReviewRequired) throw new Error('Review the saved draft before changing or resubmitting it.');
      const result = await action(latestValue.current, { version: cursor.current.version });
      if (isCurrent()) {
        const observation: DraftCursor = {};
        const saved = await readDraft<Value>(key, observation);
        if (isCurrent() && saved) { cursor.current = observation; adopt(saved); }
      }
      return result;
    } catch (problem) {
      if (isCurrent() && problem instanceof DraftConflictError) refreshConflict(problem);
      throw problem;
    } finally { if (inFlight.current === flight) inFlight.current = undefined; }
  }
  async function keep() {
    const previous = latestValue.current;
    const isCurrent = capture();
    const canRetain = () => isCurrent() && ready && cursor.current.version !== undefined && !retainedEdit.current && !inFlight.current && !reviewBlocked.current && latestValue.current === previous;
    if (canRetain() && hasRetainedDraft(key, previous)) return;
    try { await withSnapshot((value, observation) => writeDraft(key, value, observation)); }
    catch (problem) {
      if (problem instanceof DraftConflictError || !canRetain() || !hasRetainedDraft(key, previous)) throw problem;
    }
  }
  return { value, update, ready, clear, discardOnClose, keep, error, submit, reconcile, queue, withSnapshot, reviewRequired, acknowledgeReview, submitted: !!value.__submitted };
}
export function DraftRecovery<T>({ recover, recovered, pending = false, notice = '' }: { recover: () => Promise<T>; recovered: (value: T) => void; pending?: boolean; notice?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useFormBusy(busy || pending);
  return <StatusPanel tone="warning" title="May already be saved" heading="p" summary="This form was submitted here or in another tab and may already have been saved. Check the saved result before editing it or starting another." className="draft-recovery">
    <ErrorText text={notice} />
    <ErrorText text={error === notice ? '' : error} />
    <button type="button" className="primary wide" disabled={busy || pending} onClick={() => { if (busy || pending) return; setBusy(true); setError(''); void recover().then(recovered).catch(problem => { setError(problem instanceof Error ? problem.message : 'Could not check the saved result'); setBusy(false); }); }}>{busy ? 'Checking saved result…' : 'Check saved result'}</button>
  </StatusPanel>;
}
export function useFormBusy(busy: boolean) {
  const setBusy = useClientActions().setFormBusy;
  useLayoutEffect(() => { setBusy(busy); return () => setBusy(false); }, [busy, setBusy]);
}
export type StatusSurface = 'shell' | 'workspace' | 'sheet' | 'auth';
let pressedTarget: Element | null = null;
let pressReleaseTimer = 0;
const pressListeners = new Set<() => void>();
let lastStorageError = '';

function notifyPressListeners() {
  for (const listener of [...pressListeners]) listener();
}
function clearPressedTarget() {
  pressReleaseTimer = 0;
  if (!pressedTarget) return;
  pressedTarget = null;
  notifyPressListeners();
}
function schedulePressedRelease() {
  if (!pressedTarget || pressReleaseTimer) return;
  pressReleaseTimer = window.setTimeout(clearPressedTarget, 0);
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const targetElement = (target: EventTarget | null) =>
    target instanceof Element ? target : target instanceof Node ? target.parentElement : document.documentElement;
  window.addEventListener('pointerdown', event => {
    if (pressReleaseTimer) { window.clearTimeout(pressReleaseTimer); pressReleaseTimer = 0; }
    pressedTarget = targetElement(event.target);
  }, true);
  window.addEventListener('touchstart', event => {
    if (pressReleaseTimer) { window.clearTimeout(pressReleaseTimer); pressReleaseTimer = 0; }
    if (!pressedTarget) pressedTarget = targetElement(event.target);
  }, true);
  for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) {
    window.addEventListener(type, schedulePressedRelease, true);
  }
  window.addEventListener('blur', clearPressedTarget);
  window.addEventListener('pb-storage-error', event => {
    lastStorageError = (event as CustomEvent<string>).detail || 'Local storage is unavailable.';
  });
  window.addEventListener('pb-storage-saved', () => { lastStorageError = ''; });
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') clearPressedTarget(); });
  }
}
export function isPointerPressed(): boolean {
  if (pressedTarget && !pressedTarget.isConnected) {
    pressedTarget = null;
    if (!pressReleaseTimer && typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      pressReleaseTimer = window.setTimeout(() => { pressReleaseTimer = 0; notifyPressListeners(); }, 0);
    }
  }
  return pressedTarget !== null;
}
// Hold in-flow status changes above a pressed control until pointerup/click finishes so an async notice never shifts the target under a tap.
export function useHoldOutsidePress<T>(surface: StatusSurface, value: T): T {
  const shown = useRef(value);
  const deferred = useRef(false);
  const [, setTick] = useState(0);
  const holding = isPointerPressed() && !pressedTarget?.closest(`[data-status-surface="${surface}"]`);
  if (!holding) {
    shown.current = value;
    deferred.current = false;
  } else {
    deferred.current = true;
  }
  useEffect(() => {
    const flush = () => {
      if (!deferred.current) return;
      deferred.current = false;
      setTick(value => value + 1);
    };
    pressListeners.add(flush);
    return () => { pressListeners.delete(flush); };
  }, []);
  return shown.current;
}
export function StatusPanel({
  tone = 'warning',
  title,
  heading = 'h2',
  summary,
  role,
  ariaLive,
  ariaLabel,
  testId,
  className = '',
  children,
}: {
  tone?: 'warning' | 'danger' | 'accent';
  title?: string;
  heading?: 'h1' | 'h2' | 'h3' | 'p';
  summary?: ReactNode;
  role?: 'status' | 'alert';
  ariaLive?: 'polite' | 'assertive';
  ariaLabel?: string;
  testId?: string;
  className?: string;
  children?: ReactNode;
}) {
  const Heading = heading;
  const content = <>
    {title && <Heading className="status-panel-title">{title}</Heading>}
    {summary && <p className="status-panel-summary">{summary}</p>}
    {children}
  </>;
  const props = {
    className: `status-panel ${className}`.trim(),
    'data-tone': tone,
    role,
    'aria-live': ariaLive,
    'aria-label': ariaLabel,
    'data-testid': testId,
  };
  return ariaLabel ? <section {...props}>{content}</section> : <div {...props}>{content}</div>;
}
export function storageFailure(problem: unknown) { window.dispatchEvent(new CustomEvent('pb-storage-error', { detail: problem instanceof Error ? problem.message : 'Local storage is unavailable' })); }
const recoveryFieldLabels: Record<string, string> = { amount: 'Amount', amount_minor: 'Amount in minor units', player_id: 'Player ID', player_ids: 'Seated player IDs', new_player_names: 'New player names', roster_ids: 'Selected roster players', new_players: 'New players', name: 'Name', display_name: 'Player name', new_player_name: 'New player name', search: 'Player search', played_on: 'Session date', currency: 'Currency', location: 'Location', game: 'Game', blind: 'Big blind', big_blind_minor: 'Big blind in minor units', reason: 'Reason', start: 'Started at', end: 'Ended at', started_at: 'Started at', ended_at: 'Ended at', time: 'Entry time', occurred_at: 'Entry time', method: 'Payment method', paid_now: 'Paid now', note: 'Note', kind: 'Entry kind', action: 'Sharing action', expected_revision: 'Expected session revision', accept_discrepancy_minor: 'Accepted discrepancy in minor units', replacement_amount_minor: 'Replacement amount in minor units', replacement_method: 'Replacement method', replacement_occurred_at: 'Replacement entry time' };
function recoveryFields(value: unknown): [string, unknown][] {
  if (!value || typeof value !== 'object') return [];
  const fields = value as Record<string, unknown>;
  return Object.entries(fields).filter(([key]) => !(key === 'amount' && fields.__recovery_raw_amount === true) && key !== 'op_id' && !key.startsWith('__') && !(key === 'amount_minor' && typeof fields.amount === 'string' && fields.amount.trim()));
}
const recoveryValueLabels: Record<string, string> = { buy_in: 'Buy-in', cash_out: 'Cash out', payment_in: 'Payment in', payment_out: 'Payment out', expense: 'Expense', cash: 'Cash', venmo: 'Venmo', zelle: 'Zelle' };
const recoveryKindOptions = ['buy_in', 'cash_out', 'payment_in', 'payment_out', 'expense'];
const recoveryMethodOptions = ['cash', 'venmo', 'zelle'];
function RecoveredDraftFields({ value }: { value: unknown }) {
  const fields = recoveryFields(value);
  return fields.length ? <dl className="recovered-fields">{fields.map(([key, value]) => <div key={key}><dt>{recoveryFieldLabels[key] ?? key.replaceAll('_', ' ')}</dt><dd>{typeof value === 'boolean' ? value ? 'Yes' : 'No' : typeof value === 'object' && value !== null ? JSON.stringify(value) : typeof value === 'string' && (key === 'kind' || key === 'method' || key === 'replacement_method') && recoveryValueLabels[value] ? recoveryValueLabels[value] : String(value ?? '') || 'Not recorded'}</dd></div>)}</dl> : <p>No saved draft.</p>;
}
type RecoverySnapshot = (action: (value: Record<string, unknown>, observation: DraftCursor) => Promise<unknown>, allowReviewRequired?: boolean) => Promise<unknown>;
function recoveredFieldsValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : { saved_value: value };
}
function RecoveredDraftEditor({ recovery, busy, act }: { recovery: RecoveredDraft; busy: boolean; act: (recovery: RecoveredDraft, action: 'save' | 'discard' | 'submit', acceptUncertainDiscard: boolean, observe: RecoverySnapshot) => Promise<void> }) {
  const account = useClient();
  const [roster, setRoster] = useState<{ id: string; display_name: string }[]>([]);
  const [rosterError, setRosterError] = useState('');
  const draft = useDraft<Record<string, unknown>>(recovery.key, recoveredFieldsValue(recovery.value), { requireConflictReview: true });
  const value = recoveredFieldsValue(draft.value);
  const json = value.__recovery_json as Record<string, string> | undefined;
  const existingPlayer = /^\/api\/sessions\/[^/]+\/players$/.test(recovery.request?.path ?? '') && typeof value.player_id === 'string';
  useEffect(() => {
    let active = true;
    const client = account.client;
    if (existingPlayer && client) void client.api<{ players: { id: string; display_name: string }[] }>('/api/players?minimal=1').then(result => { if (active && client.isCurrent()) { setRoster(result.players); setRosterError(''); } }).catch(problem => { if (active && client.isCurrent()) setRosterError(problem instanceof Error ? problem.message : 'Could not load players'); });
    return () => { active = false; };
  }, [account.client, existingPlayer]);
  const fields = recoveryFields(value).filter(([key]) => !(existingPlayer && key === 'search') && !(key === 'new_player_name' && typeof value.search === 'string') && !(recovery.request?.method === 'PATCH' && /^\/api\/sessions\/[^/]+$/.test(recovery.request.path) && key === 'currency'));
  function run(action: 'save' | 'discard' | 'submit') {
    const accepted = action !== 'discard' || !recovery.uncertain || window.confirm('This operation may already exist on the server. Discarding this draft does not undo a saved operation. Re-entering it may record it twice. Discard anyway?');
    if (accepted) void act(recovery, action, accepted, draft.withSnapshot);
  }
  return <details className="recovered-item recovered-editor" data-testid="recovered-draft"><summary>Review recovered edit</summary><h3 className="recovered-title">{recovery.label}</h3><p className="status-panel-summary">Check the game for an earlier save before resubmitting. Your edits are saved on this device as you type.</p><FieldGroup>{fields.map(([key, field]) => {
    const label = recoveryFieldLabels[key] ?? key.replaceAll('_', ' ');
    const change = (next: unknown) => draft.update({ ...value, [key]: next });
    const disabled = busy || !draft.ready || draft.submitted || draft.reviewRequired;
    if (existingPlayer && key === 'player_id') return <ReadingField key={key} label="Player"><select value={String(field)} onChange={event => change(event.target.value)} disabled={disabled}>{!roster.some(player => player.id === field) && <option value={String(field)}>Saved player</option>}{roster.map(player => <option key={player.id} value={player.id}>{player.display_name}</option>)}</select></ReadingField>;
    const options = key === 'kind' ? recoveryKindOptions : key === 'method' || key === 'replacement_method' ? recoveryMethodOptions : null;
    if (options && typeof field === 'string' && options.includes(field)) return <ReadingField key={key} label={label}><select value={field} onChange={event => change(event.target.value)} disabled={disabled}>{options.map(option => <option key={option} value={option}>{recoveryValueLabels[option]}</option>)}</select></ReadingField>;
    if (typeof field === 'boolean') return <label key={key} className="check"><input type="checkbox" checked={field} onChange={event => change(event.target.checked)} disabled={disabled} />{label}</label>;
    return <ReadingField key={key} label={label}>{field !== null && typeof field === 'object' ? <textarea value={json?.[key] ?? JSON.stringify(field)} onChange={event => draft.update({ ...value, __recovery_json: { ...json, [key]: event.target.value } })} disabled={disabled} /> : <input value={String(field ?? '')} onChange={event => change(typeof field === 'number' ? Number(event.target.value) : event.target.value === '' && field === null ? null : event.target.value)} disabled={disabled} />}</ReadingField>;
  })}{recovery.request_error?.includes('currency is unavailable') && <><ReadingField label="Session currency"><select value={String(value.__recovery_currency ?? recovery.currency ?? '')} onChange={event => draft.update({ ...value, __recovery_currency: event.target.value })} disabled={busy || !draft.ready || draft.reviewRequired}><option value="">Choose the game's currency</option>{['USD', 'JPY', 'CAD', 'EUR', 'GBP', 'SGD', 'HKD', 'AUD'].map(currency => <option key={currency}>{currency}</option>)}</select></ReadingField><p className="hint">Choose the original session currency, then save this draft to review its amount before resubmitting.</p></>}</FieldGroup>{!recovery.request && <p className="status-panel-summary">{recovery.request_error ?? 'The original request is unavailable. You can review, edit, copy, or discard these saved fields.'}</p>}<ErrorText text={draft.error || rosterError} /><div className="recovered-actions status-actions">{draft.reviewRequired && <button type="button" disabled={busy} onClick={draft.acknowledgeReview}>Review saved draft</button>}<button type="button" disabled={busy || !draft.ready || draft.submitted || draft.reviewRequired} onClick={() => run('save')}>Save recovered draft</button>{recovery.request && <button type="button" disabled={busy || !draft.ready || draft.submitted || draft.reviewRequired} onClick={() => run('submit')}>Resubmit recovered draft</button>}<button type="button" className="danger" disabled={busy || !draft.ready || draft.submitted} onClick={() => run('discard')}>Discard recovered draft</button></div></details>;
}

export function DraftSaveStatus({ surface = 'workspace' }: { surface?: StatusSurface }) {
  const actions = useContext(ClientActionsContext);
  const legacy = useContext(ClientContext);
  const account = actions ?? legacy;
  const bankerId = account?.banker?.id;
  const [failed, setFailed] = useState(draftSaveFailed);
  const [storageError, setStorageError] = useState(() => draftSaveFailed() ? lastStorageError : '');
  const [notices, setNotices] = useState<DraftConflictError[]>([]);
  const [recoveries, setRecoveries] = useState<RecoveredDraft[]>([]);
  const [recoveryError, setRecoveryError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    let revision = 0;
    const refresh = () => {
      const hasFailed = draftSaveFailed();
      setFailed(hasFailed);
      if (!hasFailed) { lastStorageError = ''; setStorageError(''); }
      else if (lastStorageError) setStorageError(lastStorageError);
      const nextNotices = bankerId ? draftConflictNotices(bankerId) : [];
      setNotices(previous => previous.length === 0 && nextNotices.length === 0 ? previous : nextNotices);
      const version = ++revision;
      if (!bankerId) { setRecoveries(previous => previous.length === 0 ? previous : []); return; }
      const cached = peekRecoveredDrafts(bankerId);
      if (cached !== null) {
        setRecoveries(previous => previous.length === 0 && cached.length === 0 ? previous : cached);
        return;
      }
      void listRecoveredDrafts(bankerId).then(next => { if (alive.current && version === revision && account?.isCurrent?.() !== false) setRecoveries(next); }).catch(problem => { if (alive.current && version === revision) setRecoveryError(problem instanceof Error ? problem.message : 'Could not load recovered edits'); });
    };
    const onStorageError = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail || 'Local storage is unavailable.';
      if (draftSaveFailed()) setStorageError(detail);
    };
    const onStorageSaved = () => setStorageError('');
    window.addEventListener('pb-draft', refresh);
    window.addEventListener('pb-storage-error', onStorageError);
    window.addEventListener('pb-storage-saved', onStorageSaved);
    refresh();
    return () => {
      alive.current = false; revision++;
      window.removeEventListener('pb-draft', refresh);
      window.removeEventListener('pb-storage-error', onStorageError);
      window.removeEventListener('pb-storage-saved', onStorageSaved);
    };
  }, [bankerId]);
  async function resolve(recovery: RecoveredDraft, useRecovered: boolean) {
    const current = () => alive.current && account?.isCurrent?.() !== false && recovery.key.startsWith(`${bankerId}/`);
    if (busy || !current() || !bankerId) return;
    setBusy(true); setRecoveryError('');
    try { await resolveRecoveredDraft(recovery, useRecovered, current); }
    catch (problem) { if (current()) setRecoveryError(problem instanceof Error ? problem.message : 'Could not resolve this recovered edit'); }
    finally {
      if (current()) {
        try { const next = await listRecoveredDrafts(bankerId); if (current()) setRecoveries(next); }
        catch (problem) { if (current()) setRecoveryError(problem instanceof Error ? problem.message : 'Could not reload recovered edits'); }
        if (current()) setBusy(false);
      }
    }
  }
  async function edit(recovery: RecoveredDraft, action: 'save' | 'discard' | 'submit', acceptUncertainDiscard: boolean, observe: RecoverySnapshot) {
    const current = () => alive.current && account?.isCurrent?.() !== false && recovery.key.startsWith(`${bankerId}/`);
    if (busy || !current() || !bankerId) return;
    setBusy(true); setRecoveryError('');
    try {
      const result = await observe(async (saved, observation) => {
        const value = { ...recoveredFieldsValue(saved) };
        if (action !== 'discard') for (const [key, text] of Object.entries(value.__recovery_json as Record<string, string> ?? {})) {
          try { value[key] = JSON.parse(text); }
          catch { throw new Error('Enter valid JSON for the structured field.'); }
        }
        delete value.__recovery_json;
        return editRecoveredDraft({ ...recovery, version: observation.version ?? null, source_version: observation.version ?? null }, value, action, current, acceptUncertainDiscard);
      }, action === 'discard');
      if (current() && result && typeof result === 'object' && 'session' in result && 'players' in result && 'entries' in result && 'revision' in result) account?.update(result as SessionState);
    } catch (problem) { if (current()) setRecoveryError(problem instanceof Error ? problem.message : 'Could not save this recovered draft'); }
    finally {
      if (current()) {
        try { const next = await listRecoveredDrafts(bankerId); if (current()) setRecoveries(next); }
        catch (problem) { if (current()) setRecoveryError(problem instanceof Error ? problem.message : 'Could not reload recovered drafts'); }
        if (current()) setBusy(false);
      }
    }
  }
  const visible = notices.filter(notice => bankerId && notice.key.startsWith(`${bankerId}/`));
  const ownedRecoveries = recoveries.filter(recovery => bankerId && recovery.key.startsWith(`${bankerId}/`));
  const shown = useHoldOutsidePress(surface, { failed, storageError, visible, ownedRecoveries, recoveryError });
  if (!shown.visible.length && !shown.ownedRecoveries.length && !shown.recoveryError && !shown.failed) return null;
  return <>
    {shown.visible.length > 0 && <StatusPanel tone="warning" role="status" ariaLive="polite" testId="draft-conflict-notice">
      {shown.visible.map(notice => <p key={notice.key}>{notice.message}</p>)}
      <div className="status-actions"><button type="button" onClick={() => { if (account?.isCurrent?.() === false) return; for (const notice of shown.visible) dismissDraftConflict(notice); }}>Dismiss draft change notice</button></div>
    </StatusPanel>}
    {(shown.ownedRecoveries.length > 0 || shown.recoveryError) && <StatusPanel tone="warning" title="Needs review" ariaLabel="Needs review" className="needs-review">
      {shown.ownedRecoveries.map(recovery => recovery.collision
        ? <details className="recovered-item" key={recovery.key} data-testid="recovered-draft"><summary>Review recovered edit</summary><p className="status-panel-summary">A saved draft and your recovered edit are both kept. Check the game for an earlier save before choosing.</p><h3>Saved draft</h3><RecoveredDraftFields value={recovery.source_value} /><h3>Your recovered edit</h3><RecoveredDraftFields value={recovery.value} /><div className="recovered-actions status-actions"><button type="button" disabled={busy} onClick={() => { void resolve(recovery, true); }}>Use recovered edit</button><button type="button" disabled={busy} onClick={() => { void resolve(recovery, false); }}>Keep saved edit</button></div></details>
        : <RecoveredDraftEditor key={recovery.key} recovery={recovery} busy={busy} act={edit} />)}
      <ErrorText text={shown.recoveryError} />
    </StatusPanel>}
    {shown.failed && <StatusPanel tone="warning" role="status" ariaLive="polite">
      <p>Not saved on this device. Keep this page open until your draft is saved or explicitly discarded.</p>
      <ErrorText text={shown.storageError} />
      <div className="status-actions"><button type="button" disabled={busy} onClick={() => { setBusy(true); setStorageError(''); void flushDraftWrites().then(() => window.dispatchEvent(new Event('pb-storage-saved'))).catch(problem => { setStorageError(problem instanceof Error ? problem.message : 'Local storage is unavailable'); storageFailure(problem); }).finally(() => setBusy(false)); }}>{busy ? 'Saving draft…' : 'Retry saving draft'}</button></div>
    </StatusPanel>}
  </>;
}
export function ErrorText({ text, id }: { text: string; id?: string }) { return text ? <p id={id} role="alert" aria-live="polite" className="error" tabIndex={-1}>{text}</p> : null; }
const externalTriggerSelector = 'button,a[href],summary,input,select,textarea,[tabindex]:not([tabindex^="-"])';
let externalFocus: HTMLElement | null = null;
let sheetCloseEpoch = 0;
let sheetCloseCleanup: (() => void) | null = null;
export function cancelSheetCloseRestore() {
  sheetCloseCleanup?.();
  sheetCloseCleanup = null;
}
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', event => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target && target !== document.body && target !== document.documentElement && !target.closest('[role="dialog"]')) externalFocus = target;
  }, true);
  // macOS WebKit leaves activeElement off pointer-clicked buttons without Full Keyboard Access
  // and can focus an ancestor <main tabindex="-1"> on mousedown before click runs.
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('[role="dialog"]')) return;
    const trigger = target.closest<HTMLElement>(externalTriggerSelector);
    if (trigger && !trigger.matches(':disabled') && trigger.getAttribute('aria-disabled') !== 'true' && !trigger.closest('[role="dialog"]')) externalFocus = trigger;
  }, true);
}

const lockedStyles = ['position', 'top', 'right', 'bottom', 'left', 'width', 'overflow'] as const;
let openSheets = 0;
let pageLock: { y: number; overflow: string; minHeight: string; body: Record<(typeof lockedStyles)[number], string> } | null = null;
function fillViewport() {
  document.documentElement.style.minHeight = `${window.innerHeight}px`;
}
function lockPage(y: number) {
  openSheets += 1;
  if (pageLock) return;
  const root = document.documentElement.style;
  const body = document.body.style;
  pageLock = { y, overflow: root.overflow, minHeight: root.minHeight, body: Object.fromEntries(lockedStyles.map(name => [name, body[name]])) as Record<(typeof lockedStyles)[number], string> };
  root.overflow = 'hidden';
  fillViewport();
  Object.assign(body, { position: 'fixed', top: `${-y}px`, right: '0px', bottom: '0px', left: '0px', width: '100%', overflow: 'hidden' });
  if (window.scrollY !== 0) window.scrollTo(0, 0);
  window.addEventListener('resize', fillViewport);
}
function unlockPage() {
  openSheets = Math.max(0, openSheets - 1);
  if (openSheets > 0 || !pageLock) return;
  const { y, overflow, minHeight, body } = pageLock;
  pageLock = null;
  window.removeEventListener('resize', fillViewport);
  document.documentElement.style.overflow = overflow;
  document.documentElement.style.minHeight = minHeight;
  Object.assign(document.body.style, body);
  window.scrollTo(0, y);
}
if (typeof window !== 'undefined' && window.visualViewport) {
  const viewport = window.visualViewport;
  const trackViewportTop = () => document.documentElement.style.setProperty('--viewport-top', `${Math.max(0, Math.round(viewport.offsetTop))}px`);
  viewport.addEventListener('resize', trackViewportTop);
  viewport.addEventListener('scroll', trackViewportTop);
  trackViewportTop();
}
function scrollBody(control: HTMLElement) {
  for (let node = control.parentElement; node && !node.matches('.sheet'); node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

function pinnedHeight(body: HTMLElement) {
  const action = body.querySelector<HTMLElement>('.sticky-action, .form-actions, .money-actions');
  return action && getComputedStyle(action).position === 'sticky' ? action.offsetHeight : 0;
}

function revealControl(body: HTMLElement, control: HTMLElement) {
  if (control.closest('.sticky-action, .money-actions, .form-actions')) return;
  const field = control.getBoundingClientRect();
  const bounds = body.getBoundingClientRect();
  const style = getComputedStyle(body);
  const gap = parseFloat(style.getPropertyValue('--inset-end'));
  const top = bounds.top + (parseFloat(style.scrollPaddingTop) || gap);
  // A newly mounted status can switch scroll owners before ResizeObserver has measured the footer.
  const bottom = bounds.bottom - gap - pinnedHeight(body);
  const anchor = control.closest<HTMLElement>('.chip-line, .amount-field, label, .segmented');
  const label = anchor && body.contains(anchor) ? Math.min(field.top, anchor.getBoundingClientRect().top) : field.top;
  const description = control.matches('[aria-invalid="true"]') && document.getElementById(control.getAttribute('aria-describedby') ?? '');
  const end = description && body.contains(description) ? Math.max(field.bottom, description.getBoundingClientRect().bottom) : field.bottom;
  // Prefer label, field and error together. When they cannot fit, leave the input in reach.
  const available = bottom - top;
  const last = Math.min(end, field.top + available);
  const first = last - label <= available ? label : field.top;
  if (last > bottom) body.scrollTop += last - bottom;
  else if (first < top) body.scrollTop -= top - first;
}

export function Sheet({ title, heading, children, close, closeLabel = 'Cancel', className = '', hideClose = false }: { title: string; heading?: ReactNode; children: ReactNode; close: () => void; leadingClose?: boolean; closeLabel?: string; className?: string; hideClose?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [flowTitle, setFlowTitle] = useState(false);
  const viewportNudge = useRef(false);
  const client = useContext(ClientContext);
  const updateBanner = client?.updateBanner;
  const busy = client?.formBusy ?? false;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const closeRef = useRef(close);
  closeRef.current = close;
  const hideCloseRef = useRef(hideClose);
  hideCloseRef.current = hideClose;
  useEffect(() => {
    sheetCloseCleanup?.();
    sheetCloseCleanup = null;
    sheetCloseEpoch += 1;
    const self = ref.current;
    const otherDialog = () => [...document.querySelectorAll('[role="dialog"]')].some(element => element !== self && element.isConnected);
    const joinedSession = !otherDialog();
    if (joinedSession) beginSheetSession(window.scrollY);
    const savedScrollY = tableScroll();
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = ref.current;
    const activeExternal = active && active !== document.body && active !== document.documentElement && !panel?.contains(active) ? active : null;
    const previous = activeExternal?.closest('[role="dialog"]')
      ? activeExternal
      : externalFocus?.isConnected
        ? externalFocus
        : activeExternal;
    let focused = false;
    let hadInputFocus = false;
    // Register before focusEditor() so frame-0 autofocus on an already-ready sheet still records input focus for close-scroll restoration.
    const trackInput = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.matches('input,select,textarea')) hadInputFocus = true;
    };
    panel?.addEventListener('focusin', trackInput);
    const closedDetailsSummary = (element: HTMLElement) => {
      const closed = element.closest('details:not([open])');
      return !closed || (element.parentElement === closed && element.tagName === 'SUMMARY');
    };
    const focusable = (element: HTMLElement) => element.getClientRects().length > 0
      && !element.matches(':disabled')
      && !element.closest('[inert]')
      && !element.closest('[hidden]')
      && getComputedStyle(element).visibility !== 'hidden'
      && getComputedStyle(element).display !== 'none'
      && closedDetailsSummary(element);
    const available = (element: HTMLElement) => focusable(element) && element.getAttribute('aria-disabled') !== 'true';
    function focusEditor() {
      if (focused || !panel) return;
      const editors = [...panel.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('.sheet-controls :is(input:not([type="checkbox"]),select,textarea)')].filter(editor => available(editor) && editor.dataset.autofocus !== 'false');
      const editor = editors.find(editor => editor.dataset.testid === 'money-amount') ?? editors[0];
      if (editor) { editor.focus(); focused = document.activeElement === editor; if (focused) hadInputFocus = true; }
    }
    const initial = panel?.querySelector<HTMLElement>('[data-initial-focus]');
    if (initial) { initial.focus(); focused = document.activeElement === initial; if (focused && initial.matches('input,select,textarea')) hadInputFocus = true; }
    focusEditor();
    if (!focused) [...panel?.querySelectorAll<HTMLElement>('button,summary') ?? []].find(available)?.focus();
    const observer = new MutationObserver(() => { focusEditor(); if (focused) observer.disconnect(); });
    if (panel && !focused) observer.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    function keyboard(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); if (!busyRef.current) closeRef.current(); }
      if (event.key !== 'Tab' || !panel) return;
      const scope = (hideCloseRef.current && panel.querySelector<HTMLElement>('[role="alertdialog"]')) || panel;
      event.preventDefault();
      const fields = [...scope.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],summary,[tabindex]')].filter(element => element.tabIndex >= 0 && available(element));
      if (!fields.length) { scope.focus(); return; }
      const active = document.activeElement as HTMLElement | null;
      const index = active ? fields.indexOf(active) : -1;
      let cursor = event.shiftKey
        ? index <= 0 ? fields.length - 1 : index - 1
        : index < 0 || index === fields.length - 1 ? 0 : index + 1;
      for (let attempt = 0; attempt < fields.length; attempt++) {
        const candidate = fields[cursor]!;
        candidate.focus();
        if (document.activeElement === candidate) return;
        cursor = event.shiftKey ? (cursor - 1 + fields.length) % fields.length : (cursor + 1) % fields.length;
      }
      scope.focus();
    }
    document.addEventListener('keydown', keyboard);
    lockPage(savedScrollY);
    return () => {
      if (joinedSession) endSheetSession();
      observer.disconnect();
      document.removeEventListener('keydown', keyboard);
      panel?.removeEventListener('focusin', trackInput);
      unlockPage();
      sheetCloseCleanup?.();
      sheetCloseCleanup = null;
      const epoch = ++sheetCloseEpoch;
      const fallback = document.querySelector<HTMLElement>('.notice button') ?? [...document.querySelectorAll('main')].find(main => main.getClientRects().length);
      const candidates = [previous, fallback].filter((element): element is HTMLElement => Boolean(element && element !== document.body && element !== document.documentElement && element.isConnected));
      const maxScroll = () => Math.max(0, Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - window.innerHeight);
      let cancelled = false;
      let bumpedMinHeight: string | null = null;
      let settledY = savedScrollY;
      const viewport = window.visualViewport;
      const startedWithViewport = (viewport?.offsetTop ?? 0) > 0 || hadInputFocus || viewportNudge.current;
      const unsettled = () => (window.visualViewport?.offsetTop ?? 0) > 0 || Math.abs(window.scrollY - savedScrollY) > 1;
      let viewportTick = 0;
      const timers: number[] = [];
      const frames: number[] = [];
      const stale = () => cancelled || epoch !== sheetCloseEpoch || otherDialog();
      function restoreMinHeight() {
        if (bumpedMinHeight === null) return;
        document.body.style.minHeight = bumpedMinHeight;
        bumpedMinHeight = null;
      }
      const bump = () => {
        if (maxScroll() < 1) {
          if (bumpedMinHeight === null) bumpedMinHeight = document.body.style.minHeight;
          document.body.style.minHeight = 'calc(100vh + 2px)';
        }
        const target = savedScrollY > 0 ? savedScrollY - 1 : 1;
        settledY = target;
        window.scrollTo(0, target);
      };
      const finish = () => {
        settledY = savedScrollY;
        window.scrollTo(0, savedScrollY);
        settledY = window.scrollY;
        restoreMinHeight();
        if (savedScrollY === 0) document.documentElement.scrollIntoView({ block: 'start' });
      };
      // A new table scroll can land before its scroll event, even within the same frame.
      const runIfCurrent = (fn: () => void) => {
        if (stale()) return;
        if (movedAway()) cancel();
        else fn();
      };
      const frame = (fn: () => void) => {
        const id = requestAnimationFrame(() => runIfCurrent(fn));
        frames.push(id);
      };
      const later = (fn: () => void, ms: number) => {
        const id = window.setTimeout(() => runIfCurrent(fn), ms);
        timers.push(id);
      };
      const settleViewport = () => {
        if (stale()) return;
        bump();
        frame(() => {
          finish();
          frame(() => {
            if ((window.visualViewport?.offsetTop ?? 0) > 0 || Math.abs(window.scrollY - savedScrollY) > 1) {
              bump();
              frame(() => finish());
            }
          });
        });
      };
      const settleScroll = () => {
        if (stale()) return;
        if ((window.visualViewport?.offsetTop ?? 0) > 0) { settleViewport(); return; }
        if (Math.abs(window.scrollY - savedScrollY) > 1) {
          settledY = savedScrollY;
          window.scrollTo(0, savedScrollY);
          settledY = window.scrollY;
        }
      };
      const scheduleViewportSettle = (delay: number) => {
        if (stale()) return;
        const tick = ++viewportTick;
        later(() => {
          if (tick !== viewportTick || stale() || !unsettled()) return;
          settleViewport();
        }, delay);
      };
      const restore = (force: boolean, sync: boolean) => {
        if (stale()) return;
        // A fresh scroll can land before its event reaches the first focus frame.
        if (movedAway()) { cancel(); return; }
        if (sync) settleScroll();
        const active = document.activeElement;
        if (!force && active && active !== document.body && active !== document.documentElement) return;
        const target = candidates.find(element => element.isConnected && !element.closest('[inert]') && focusable(element)) ?? candidates.find(element => element.isConnected && !element.closest('[inert]'));
        if (!target) return;
        if (target.tagName === 'MAIN') target.tabIndex = -1;
        target.focus({ preventScroll: true });
        if (unsettled()) scheduleViewportSettle(16);
      };
      function onViewportChange() {
        if (stale() || !unsettled()) return;
        scheduleViewportSettle(32);
      }
      function detach() {
        window.removeEventListener('pointerdown', cancel, true);
        window.removeEventListener('touchstart', cancel, true);
        window.removeEventListener('wheel', cancel, true);
        window.removeEventListener('keydown', cancel, true);
        window.removeEventListener('scroll', onScroll, true);
        viewport?.removeEventListener('resize', onViewportChange);
        viewport?.removeEventListener('scroll', onViewportChange);
      }
      function releaseClose() {
        detach();
        if (sheetCloseCleanup === cancel) sheetCloseCleanup = null;
      }
      function cancel() {
        if (cancelled) return;
        cancelled = true;
        for (const id of timers) window.clearTimeout(id);
        for (const id of frames) cancelAnimationFrame(id);
        timers.length = 0;
        frames.length = 0;
        restoreMinHeight();
        releaseClose();
      }
      function movedAway() {
        if (Math.abs(window.scrollY - settledY) <= 1) return false;
        const offset = window.visualViewport?.offsetTop ?? 0;
        // WebKit can scroll after focus returns even with preventScroll. While an editor
        // closes, the gesture listeners, not the distance of that jump, identify fresh input.
        if (hadInputFocus && savedScrollY > 0 && !document.querySelector('.notice')) return false;
        return !(offset > 0 || (startedWithViewport && Math.abs(window.scrollY - savedScrollY) <= 120));
      }
      function onScroll() {
        if (Math.abs(window.scrollY - settledY) <= 1) return;
        if (!movedAway()) { scheduleViewportSettle(32); return; }
        cancel();
      }
      sheetCloseCleanup = cancel;
      window.addEventListener('pointerdown', cancel, true);
      window.addEventListener('touchstart', cancel, true);
      window.addEventListener('wheel', cancel, true);
      window.addEventListener('keydown', cancel, true);
      window.addEventListener('scroll', onScroll, true);
      viewport?.addEventListener('resize', onViewportChange);
      viewport?.addEventListener('scroll', onViewportChange);
      if (viewportNudge.current || unsettled()) settleViewport();
      else settleScroll();
      viewportNudge.current = false;
      const settleLater = () => { if (unsettled()) settleViewport(); };
      later(settleLater, 150);
      later(settleLater, 300);
      later(settleLater, 480);
      frame(() => restore(true, true));
      later(() => restore(false, false), 80);
      later(() => {
        restore(false, false);
        releaseClose();
      }, 600);
    };
  }, []);
  useLayoutEffect(() => {
    const panel = ref.current;
    const backdrop = panel?.parentElement;
    const viewport = window.visualViewport;
    let frame = 0;
    let reveal = false;
    let userScrolled = false;
    const viewportHeight = () => viewport?.height ?? window.innerHeight;
    let lastHeight = viewportHeight();
    const keepVisible = (adjust: boolean) => {
      cancelAnimationFrame(frame);
      reveal = reveal || adjust;
      frame = requestAnimationFrame(() => {
        const wanted = reveal && !userScrolled;
        reveal = false;
        if (!panel || !backdrop) return;
        const height = viewportHeight();
        backdrop.dataset.compact = String(height < 480);
        backdrop.style.height = `${height}px`;
        backdrop.style.setProperty('--sheet-viewport-height', `${height}px`);
        backdrop.style.top = `${viewport?.offsetTop ?? 0}px`;
        backdrop.style.bottom = 'auto';
        if ((viewport?.offsetTop ?? 0) > 0) viewportNudge.current = true;
        if (!wanted) return;
        const active = document.activeElement;
        if (!(active instanceof HTMLElement) || !panel.contains(active)) return;
        const body = scrollBody(active);
        if (body) revealControl(body, active);
      });
    };
    const resized = () => {
      const height = viewportHeight();
      const shrank = height < lastHeight - 1;
      lastHeight = height;
      keepVisible(shrank);
    };
    const moved = () => keepVisible(false);
    const focused = () => {
      userScrolled = false;
      keepVisible(true);
    };
    const scrolledByUser = () => {
      userScrolled = true;
      reveal = false;
    };
    const pressed = (event: PointerEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches('.form-body,.money-fields,.sheet-fields,.photo-review-lines')) scrolledByUser();
    };
    // A failed write can add a notice without a focus or viewport event.
    const status = panel?.querySelector('.sheet-status');
    const changes = new MutationObserver(records => {
      if (records.some(record => status?.contains(record.target)
        || (record.target instanceof HTMLElement && record.target.matches('[aria-invalid="true"]')))) keepVisible(true);
    });
    if (status) changes.observe(status, { childList: true, subtree: true });
    if (panel) changes.observe(panel, { attributes: true, subtree: true, attributeFilter: ['aria-invalid'] });
    keepVisible(false);
    viewport?.addEventListener('resize', resized);
    viewport?.addEventListener('scroll', moved);
    window.addEventListener('resize', resized);
    panel?.addEventListener('focusin', focused);
    panel?.addEventListener('wheel', scrolledByUser, { passive: true });
    panel?.addEventListener('touchmove', scrolledByUser, { passive: true });
    panel?.addEventListener('pointerdown', pressed);
    return () => {
      cancelAnimationFrame(frame);
      // WebKit can reveal a detached editor after unlock, undoing a new scroll to Activity.
      const active = document.activeElement;
      if (active instanceof HTMLElement && panel?.contains(active)) active.blur();
      changes.disconnect();
      viewport?.removeEventListener('resize', resized);
      viewport?.removeEventListener('scroll', moved);
      window.removeEventListener('resize', resized);
      panel?.removeEventListener('focusin', focused);
      panel?.removeEventListener('wheel', scrolledByUser);
      panel?.removeEventListener('touchmove', scrolledByUser);
      panel?.removeEventListener('pointerdown', pressed);
    };
  }, []);
  useEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    const heading = panel.querySelector<HTMLElement>('.sheet-header h2')!;
    const fields = panel.querySelector<HTMLElement>('.sheet-fields')!;
    const tracked = new Set<HTMLElement>();
    const sync = (element: HTMLElement) => {
      const scrolled = String(element.scrollTop > 1);
      const atBottom = String(element.scrollTop + element.clientHeight >= element.scrollHeight - 2);
      if (element.dataset.scrolled !== scrolled) element.dataset.scrolled = scrolled;
      if (element.dataset.atBottom !== atBottom) element.dataset.atBottom = atBottom;
      const head = element.querySelector<HTMLElement>(':scope > .chip-lines-head, :scope > .photo-review-lines > .chip-lines-head');
      if (!head) return;
      const headStuck = String(element.scrollTop > 1 && head.getBoundingClientRect().top <= element.getBoundingClientRect().top + element.clientTop + 1);
      if (element.dataset.headStuck !== headStuck) element.dataset.headStuck = headStuck;
    };
    const onScroll = (event: Event) => { if (event.currentTarget instanceof HTMLElement) sync(event.currentTarget); };
    const resize = new ResizeObserver(entries => {
      // A large-text player name can otherwise take the entire visual viewport.
      const room = panel.parentElement!.clientHeight;
      const flow = heading.offsetHeight > room / 3;
      panel.toggleAttribute('data-flow-title', flow);
      setFlowTitle(previous => previous === flow ? previous : flow);
      fields.style.setProperty('--pinned-height', `${pinnedHeight(fields)}px`);
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        const owner = tracked.has(element) ? element : element.parentElement;
        if (owner && tracked.has(owner)) sync(owner);
      }
    });
    const scan = () => {
      const scrollable = new Set([...panel.querySelectorAll<HTMLElement>('.money-fields,.form-body,.photo-fields,.photo-review-lines,.sheet-fields')].filter(element => /auto|scroll/.test(getComputedStyle(element).overflowY)));
      for (const element of tracked) {
        if (scrollable.has(element) && element.isConnected) continue;
        element.removeEventListener('scroll', onScroll);
        element.removeEventListener('scrollend', onScroll);
        delete element.dataset.scrolled;
        delete element.dataset.atBottom;
        delete element.dataset.headStuck;
        tracked.delete(element);
      }
      resize.disconnect();
      resize.observe(heading);
      resize.observe(panel.parentElement!);
      const action = fields.querySelector('.sticky-action, .form-actions, .money-actions');
      if (action) resize.observe(action);
      for (const element of scrollable) {
        if (!tracked.has(element)) {
          tracked.add(element);
          element.addEventListener('scroll', onScroll, { passive: true });
          element.addEventListener('scrollend', onScroll, { passive: true });
        }
        resize.observe(element);
        for (const child of element.children) resize.observe(child);
        sync(element);
      }
    };
    let frame = 0;
    const mutations = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(scan);
    });
    mutations.observe(panel, { childList: true, subtree: true });
    scan();
    return () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      resize.disconnect();
      for (const element of tracked) {
        element.removeEventListener('scroll', onScroll);
        element.removeEventListener('scrollend', onScroll);
      }
    };
  }, []);
  const sheetUpdateBanner = useHoldOutsidePress('sheet', updateBanner);
  const closeButton = <button type="button" className="icon-button sheet-close" aria-label={className.includes('money-sheet') ? closeLabel : 'Close sheet'} title={closeLabel} disabled={busy} onClick={close}><CloseIcon /></button>;
  return <div className="sheet-backdrop"><div className={`sheet ${className}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
    <header className="sheet-header"><h2 aria-hidden={flowTitle || undefined}>{flowTitle ? title : (heading ?? title)}</h2>{!hideClose && closeButton}</header>
    <div className="sheet-fields">
      <h2 className="sheet-flow-title" aria-hidden={!flowTitle || undefined}>{flowTitle ? (heading ?? title) : title}</h2>
      <div className="sheet-status" data-status-surface="sheet">{sheetUpdateBanner}<DraftSaveStatus surface="sheet" /></div>
      <fieldset className="sheet-controls" disabled={busy}>{children}</fieldset>
    </div>
  </div></div>;
}
