import { Activity, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { captureVisibleTableAnchor, currentTableScroll, prepareReloadScrollRestoration, readReloadScroll, rememberTableScroll, saveReloadScroll, setAppSheetOpen, sheetSessionActive } from './scroll';
import type { SessionState } from '../domain/session';
import { bankerClient, beginReadCacheFetch, blockBankerWork, clearAskHistory, clearBankerData, clearBankerMirror, clearBankerSnapshots, clearColdBoot, clearStoredBanker, commitReadCacheFetch, deleteSnapshot, deleteViewerSnapshot, discoverAccount, discardItem, draftKey, draftSaveFailed, enqueuedAt, evictSessionFromCache, hydrateBankerMirror, isDraftSubmissionInFlight, isMirrorHydrated, isProvenNotApplied, newerSnapshot, normalizeSessionSummary, outboxUncertain, invalidateBankerWork, listDeletedSessions, listOutbox, listRecoveredDrafts, listSubmittedDrafts, listSnapshots, patchPlayersCacheOnRestore, patchRenamedPlayer, peekAskHistory, peekBankerWork, peekColdBoot, peekOutbox, peekRecoveredDrafts, peekSnapshot, peekSubmittedDrafts, pendingNoticeDelay, pollSession, prefetchAskHistory, prefetchBankerCaches, readBankerWork, readDraft, readSnapshot, readViewerSnapshot, renamePlayerInSessionState, replaySubmittedDraft, requestPersistence, resumeBankerWork, retryItem, saveAskAllowed, seedAskHistory, seedSessionsFromBootstrap, SESSIONS_CACHE_KEY, storeSnapshot, storedAskAllowed, storedBanker, storedBankerId, storedSessionId, storeViewerSnapshot, syncOutbox, syncSessionStateToCache, verifyBankerWork, warmStorage, type AccountSessions, type Banker, type BankerWork, type ColdBootState, type DraftCursor, type MinimalPlayer, type OutboxItem, type SubmittedDraft } from './data';
import { TableNavigation, useShellClearance } from './views/Navigation';
import { usePwaUpdate } from './pwa';
import { createSessionRefresh } from './session-refresh';
import { autoStartedTimer, retainedTimerAfterUndo } from './undo-timing';
import { Auth, AuthBrand, type PendingRecoveryCodes } from './views/Auth';
import { AskScreen, type ChatStatus } from './views/Ask';
import type { ProposalMutationOutcome } from './views/AskReview';
import { PlayersScreen } from './views/Players';
import { AddPlayerSheet, ChoosePlayerSheet, playerLabels } from './views/Seats';
import { CorrectionSheet, MoneySheet, PlayerSheet, RestoreEntrySheet, SessionView } from './views/Session';
import { DeletedSessions, SessionsScreen, type SessionSummary } from './views/Sessions';
import { SessionFormBody, type SessionFormStatus } from './views/SessionForm';
import { CloseSheet, MenuSheet, ReopenSheet, SessionForm, ShareSheet, TimingSheet } from './views/Settings';
import { cancelSheetCloseRestore, ClientActionsContext, ClientContext, ClientOnlineContext, ClientPendingVoidsContext, DraftSaveStatus, EMPTY_VOID_SET, entryLabels, entryNouns, ErrorText, isPointerPressed, money, Sheet, StatusPanel, storageFailure, useHoldOutsidePress, type RestoreUndo, type SheetState } from './views/common';
import { clearBankerDirectOpIds, clearDirectOpPrefix, recoverFocusNow, type FocusRequest } from './views/Destructive';
import { PBChip, RowsSkeleton, StatusText, TableSkeleton } from './views/ui';

let loadedPhotoCashout: ComponentType<{ title: string; playerId: string }> | null = null;
let photoCashoutPromise: Promise<{ default: ComponentType<{ title: string; playerId: string }> }> | null = null;
const loadPhotoCashout = () => {
  if (loadedPhotoCashout) return Promise.resolve({ default: loadedPhotoCashout });
  photoCashoutPromise ??= import('./views/PhotoCashout').then(module => {
    loadedPhotoCashout = module.PhotoCashout;
    return { default: module.PhotoCashout };
  }, error => {
    photoCashoutPromise = null;
    throw error;
  });
  return photoCashoutPromise;
};
const LazyPhotoCashout = lazy(loadPhotoCashout);

type UndoSave = { bankerId: string; sessionId: string; entryId: string; revision: string; opId: string; timerStartedAt: string | null };
type PendingRestore = RestoreUndo & { bankerId: string; opId: string };
type Deletion = { text: string; undo: RestoreUndo; leave?: string; entryId?: string; selector?: string };
function deletionReceipt(item: OutboxItem, receipt: SessionState): Deletion | null {
  const id = receipt.session.id;
  const entry = /^\/api\/sessions\/[^/]+\/entries\/([^/]+)\/void$/.exec(item.path);
  const names = new Map([...receipt.players, ...(receipt.removed_players ?? [])].map(player => [player.id, player.display_name]));
  if (entry && Object.keys(item.body).every(key => key === 'op_id')) {
    const original = receipt.entries.find(row => row.id === entry[1]);
    if (!original) return null;
    const summary = `${entryNouns[original.kind]} · ${names.get(original.player_id) ?? 'Player'} · ${money(original.amount_minor, receipt.session.currency)}`;
    return { text: `Deleted ${summary}`, undo: { path: `/api/sessions/${id}/entries/${original.id}/restore`, done: `Restored ${summary}`, sessionId: id }, entryId: original.id };
  }
  const removal = /^\/api\/sessions\/[^/]+\/players\/([^/]+)\/remove$/.exec(item.path);
  if (removal) {
    const name = names.get(removal[1]!) ?? 'player';
    return { text: `Removed ${name}`, undo: { path: `/api/sessions/${id}/players/${removal[1]}/restore`, done: `Restored ${name}`, sessionId: id }, selector: '[data-testid="removed-players"]' };
  }
  if (/^\/api\/sessions\/[^/]+\/delete$/.test(item.path)) return { text: `Deleted ${receipt.session.name}`, undo: { path: `/api/sessions/${id}/restore`, done: `Restored ${receipt.session.name}`, sessionId: null, reopen: id }, leave: id };
  return null;
}

const initialInlineFormStatus: SessionFormStatus = { phase: 'restoring', ready: false, busy: false, canSubmit: false };
const STALLED_SERVER_NOTICE_MS = 1500;
const viewerToken = location.pathname.startsWith('/v/') ? location.pathname.split('/')[2] || null : null;
export function App() {
  const initialBoot = useRef<ColdBootState | undefined>(undefined);
  if (initialBoot.current === undefined) initialBoot.current = peekColdBoot();
  const bootBanker = !viewerToken && initialBoot.current?.kind === 'banker' ? initialBoot.current : null;
  const bootViewer = viewerToken && initialBoot.current?.kind === 'viewer' && initialBoot.current.token === viewerToken ? initialBoot.current : null;
  const bootAskAllowed = Boolean(bootBanker && storedAskAllowed(bootBanker.banker.id));
  const initialAskRoute = useRef(!viewerToken && /^\/ask\/?$/.test(location.pathname));
  const [banker, setBanker] = useState<Banker | null>(() => bootBanker?.banker ?? null);
  const [booting, setBooting] = useState(() => !viewerToken && !bootBanker);
  const [authPending, setAuthPending] = useState(() => !viewerToken);
  const [authVerified, setAuthVerified] = useState(false);
  const [viewerRevoked, setViewerRevoked] = useState(false);
  const viewerRevokedRef = useRef(viewerRevoked);
  viewerRevokedRef.current = viewerRevoked;
  const [viewerRefreshed, setViewerRefreshed] = useState(false);
  const [viewerSyncError, setViewerSyncError] = useState('');
  const [viewerStalled, setViewerStalled] = useState(false);
  const [serverSyncError, setServerSyncError] = useState('');
  const [serverStalled, setServerStalled] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [sessionId, setSessionId] = useState<string | null>(() => bootBanker?.sessionId ?? new URLSearchParams(location.search).get('session'));
  const [state, setState] = useState<SessionState | null>(() => bootBanker?.snapshot ?? bootViewer?.snapshot ?? null);
  const [pending, setPending] = useState<OutboxItem[]>(() => (bootBanker ? peekOutbox(bootBanker.banker.id) : null) ?? []);
  const [submittedForms, setSubmittedForms] = useState<SubmittedDraft[]>(() => (bootBanker ? peekSubmittedDrafts(bootBanker.banker.id) : null) ?? []);
  const [checkingForm, setCheckingForm] = useState(false);
  const [formsRevision, setFormsRevision] = useState(0);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [childDialog, setChildDialog] = useState(false);
  const [screen, setScreen] = useState<'workspace' | 'sessions' | 'ask' | 'players'>(() => (bootAskAllowed && initialAskRoute.current ? 'ask' : 'workspace'));
  const [sessionsReturn, setSessionsReturn] = useState<'workspace' | 'ask' | 'players'>('workspace');
  const [askStatus, setAskStatus] = useState<ChatStatus | null>(null);
  const [askAllowed, setAskAllowed] = useState(bootAskAllowed);
  const [askStatusRound, setAskStatusRound] = useState(0);
  const [askBusy, setAskBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeSequence, setNoticeSequence] = useState(0);
  const [noticeHovered, setNoticeHovered] = useState(false);
  const [noticeFocused, setNoticeFocused] = useState(false);
  const [noticePressed, setNoticePressed] = useState(false);
  const [noticeTiming, setNoticeTiming] = useState(false);
  const noticeElement = useRef<HTMLDivElement>(null);
  const noticeTarget = useRef<{ playerId?: string; entryId?: string; selector?: string; scrollY: number } | null>(null);
  const sheetOpen = useRef(false);
  const backgroundRef = useRef<HTMLDivElement | null>(null);
  const tabScroll = useRef({ workspace: 0, sessions: 0, ask: 0, players: 0 });
  const reloadScrollDone = useRef(false);
  const restoringReloadScroll = useRef(false);
  const [visitedSessions, setVisitedSessions] = useState(false);
  const [visitedAsk, setVisitedAsk] = useState(() => bootAskAllowed && initialAskRoute.current);
  const [visitedPlayers, setVisitedPlayers] = useState(false);
  const tableVisibleRef = useRef(Boolean(viewerToken) || screen === 'workspace');
  tableVisibleRef.current = Boolean(viewerToken) || screen === 'workspace';
  const sessionRefresher = useRef<ReturnType<typeof createSessionRefresh> | null>(null);
  function showTab(next: typeof screen) {
    if (next === 'ask' && !askAllowed) return;
    if (next === screen) return;
    initialAskRoute.current = false;
    tableVisibleRef.current = Boolean(viewerToken) || next === 'workspace';
    cancelSheetCloseRestore();
    tabScroll.current[screen] = currentTableScroll();
    if (next === 'sessions') {
      if (screen !== 'sessions') setSessionsReturn(screen);
      setVisitedSessions(true);
    }
    if (next === 'ask') setVisitedAsk(true);
    if (next === 'players') setVisitedPlayers(true);
    if (!viewerToken) {
      const qs = chosen.current ? `?session=${encodeURIComponent(chosen.current)}` : '';
      if (next === 'ask') history.replaceState(null, '', `/ask${qs}`);
      else if (screen === 'ask' || /^\/ask\/?$/.test(location.pathname)) history.replaceState(null, '', `/${qs}`);
    }
    setScreen(next);
  }
  useLayoutEffect(() => {
    window.scrollTo(0, tabScroll.current[screen]);
  }, [screen]);
  const reloadScrollScope = viewerToken ? `viewer:${viewerToken}` : banker && sessionId ? `${banker.id}:${sessionId}` : null;
  const reloadTableReady = Boolean(reloadScrollScope && state && (viewerToken || state.session.id === sessionId) && screen === 'workspace');
  useLayoutEffect(() => {
    if (reloadScrollDone.current || !reloadTableReady || !reloadScrollScope || sheet || childDialog) return;
    reloadScrollDone.current = true;
    const saved = readReloadScroll(reloadScrollScope);
    if (!saved || saved.y <= 0) return;
    prepareReloadScrollRestoration();
    restoringReloadScroll.current = true;
    let cancelled = false;
    let frameId = 0;
    let settleId = 0;
    let finalId = 0;
    let lastAppliedY = -1;
    const align = (initial: boolean) => {
      if (cancelled || sheetOpen.current || document.querySelector('[role="dialog"]')) return;
      if (!initial && lastAppliedY >= 0) {
        const currentY = window.scrollY;
        if (currentY > 1 && Math.abs(currentY - lastAppliedY) > 2) {
          finish();
          return;
        }
      }
      if (initial || window.scrollY <= 1 || !saved.anchor) window.scrollTo(0, saved.y);
      if (saved.anchor) {
        const element = document.querySelector<HTMLElement>(saved.anchor.selector);
        if (element) {
          const delta = Math.round(element.getBoundingClientRect().top - saved.anchor.offset);
          if (Math.abs(delta) > 1) window.scrollBy(0, delta);
        }
      }
      lastAppliedY = window.scrollY;
      rememberTableScroll(lastAppliedY);
      tabScroll.current.workspace = lastAppliedY;
    };
    const finish = () => {
      if (cancelled) return;
      cancelled = true;
      cancelAnimationFrame(frameId);
      window.clearTimeout(settleId);
      window.clearTimeout(finalId);
      for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
        window.removeEventListener(type, finish, true);
      }
      restoringReloadScroll.current = false;
      const y = window.scrollY;
      rememberTableScroll(y);
      tabScroll.current.workspace = y;
      saveReloadScroll(reloadScrollScope, y, y > 1 ? captureVisibleTableAnchor() : null);
    };
    for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
      window.addEventListener(type, finish, { capture: true, passive: true });
    }
    align(true);
    frameId = requestAnimationFrame(() => {
      align(false);
      // Re-check past WebKit's delayed ~0.3 s native scroll restoration window while yielding to any user gesture or deliberate scroll.
      settleId = window.setTimeout(() => {
        align(false);
        finalId = window.setTimeout(() => {
          align(false);
          finish();
        }, 200);
      }, 120);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
      window.clearTimeout(settleId);
      window.clearTimeout(finalId);
      for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
        window.removeEventListener(type, finish, true);
      }
      restoringReloadScroll.current = false;
    };
  }, [reloadTableReady, reloadScrollScope, sheet, childDialog]);
  useEffect(() => {
    if (!reloadTableReady || !reloadScrollScope) return;
    let frame = 0;
    let settleTimer = 0;
    const canPersist = () => !restoringReloadScroll.current && !sheetOpen.current && !sheetSessionActive() && !document.querySelector('[role="dialog"]');
    const persistWithAnchor = () => {
      if (!canPersist()) return;
      const y = window.scrollY;
      saveReloadScroll(reloadScrollScope, y, y > 1 ? captureVisibleTableAnchor() : null);
    };
    const onScroll = () => {
      if (!canPersist()) return;
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (!canPersist()) return;
          saveReloadScroll(reloadScrollScope, window.scrollY);
        });
      }
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(persistWithAnchor, 120);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') persistWithAnchor();
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', persistWithAnchor);
    window.addEventListener('beforeunload', persistWithAnchor);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settleTimer);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', persistWithAnchor);
      window.removeEventListener('beforeunload', persistWithAnchor);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [reloadTableReady, reloadScrollScope]);
  useLayoutEffect(() => {
    const element = backgroundRef.current;
    if (!element) return;
    element.inert = Boolean(sheet);
  }, [sheet]);
  sheetOpen.current = sheet !== null;
  useEffect(() => { setAppSheetOpen(sheet !== null); }, [sheet]);
  useEffect(() => { if (sheet?.kind === 'cash_out') void loadPhotoCashout().catch(() => {}); }, [sheet?.kind]);
  const noticeBudget = useRef({ sequence: 0, remaining: 8000 });
  const noticeParts = notice.split(' · ');
  const noticeSplit = noticeParts.length === 3 && /^(Saved|Deleted|Restored) /.test(notice);
  const [undoSave, setUndoSave] = useState<UndoSave | null>(null);
  const [restoreUndo, setRestoreUndo] = useState<PendingRestore | null>(null);
  const carryNotice = useRef(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [error, setError] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [sessionErrorKind, setSessionErrorKind] = useState<'' | 'load' | 'not_found'>('');
  const [sessionsLoadError, setSessionsLoadError] = useState('');
  const [outboxError, setOutboxError] = useState('');
  const [submittedFormError, setSubmittedFormError] = useState('');
  const [updateError, setUpdateError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<string | null>(() => bootViewer?.savedAt ?? null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [accountChanged, setAccountChanged] = useState(false);
  const [reloadingAccount, setReloadingAccount] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [recovery, setRecovery] = useState<{ kind: 'codes'; value: PendingRecoveryCodes; cursor: DraftCursor } | { kind: 'unresolved'; banker: Banker; error: string } | null>(null);
  const [authCodesVisible, setAuthCodesVisible] = useState(false);
  const [sessionsResolved, setSessionsResolved] = useState(false);
  const [hasDeletedSessions, setHasDeletedSessions] = useState(false);
  const [recoveredCount, setRecoveredCount] = useState(() => (bootBanker ? peekRecoveredDrafts(bootBanker.banker.id)?.length : null) ?? 0);
  const [workState, setWorkState] = useState<'loading' | 'ready' | 'error'>(() => (bootBanker && isMirrorHydrated(bootBanker.banker.id) ? 'ready' : 'loading'));
  const [selectionRound, setSelectionRound] = useState(0);
  const [pendingRevealTick, setPendingRevealTick] = useState(0);
  const announcedPendingRef = useRef<Set<string>>(new Set());
  const [inlineFormStatus, setInlineFormStatus] = useState<SessionFormStatus>(initialInlineFormStatus);
  const [inlineFormActive, setInlineFormActive] = useState(false);
  const inlineFormRef = useRef<HTMLFormElement>(null);
  const mountFirstTableRef = useRef(false);
  const sessionsCheckId = useRef(0);
  const [focusPlan, setFocusPlan] = useState<(FocusRequest & { id: number }) | null>(null);
  const focusSeq = useRef(0);
  const requestFocus = useCallback((request: FocusRequest) => {
    setFocusPlan({ ...request, id: ++focusSeq.current });
  }, []);
  const remembered = useRef<string | null>(bootBanker?.remembered ?? null);
  const sessionRetry = useRef<(() => void) | null>(null);
  const current = useRef(state);
  const chosen = useRef(sessionId);
  const pendingRef = useRef(pending);
  const activeBanker = useRef(banker);
  const bootingRef = useRef(booting);
  const authPendingRef = useRef(authPending);
  const restoringBanker = useRef<string | null>(null);
  const stopSync = useRef<(() => void) | null>(null);
  const epoch = useRef(0);
  const hydrated = useRef<string | null>(null);
  const seededSessions = useRef(false);
  const initialSession = useRef(new URLSearchParams(location.search).get('session'));
  const renderEpoch = epoch.current;
  const client = useMemo(() => banker ? bankerClient(banker.id) : null, [banker, renderEpoch]);
  current.current = state; chosen.current = sessionId; pendingRef.current = pending; activeBanker.current = banker; bootingRef.current = booting; authPendingRef.current = authPending;
  const pwa = usePwaUpdate({ sheetOpen: sheet !== null || childDialog || booting || authPending || loggingOut || formBusy || askBusy || recovery !== null || authCodesVisible || accountChanged || checkingForm || (!banker && !viewerToken), outboxCount: pending.length, busy: booting || authPending || loggingOut || formBusy || undoBusy || askBusy || reloadingAccount || checkingForm });
  const pwaActivating = useRef(pwa.isActivating);
  pwaActivating.current = pwa.isActivating;
  // Defer speculative chunk preloading while a service worker update is pending,
  // because fetching an asset from an outgoing controller mid-skipWaiting can restart it in Chromium.
  // Once clear and the initial Table view paints, preload immediately rather than waiting on requestIdleCallback.
  const hasTableState = Boolean(state);
  const tableSettled = hasTableState || (sessionsResolved && !sessionId);
  useEffect(() => {
    if (!banker || viewerToken || pwa.updatePending || loadedPhotoCashout || !hasTableState) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (!cancelled) void loadPhotoCashout().catch(() => {});
    });
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [banker, pwa.updatePending, hasTableState]);
  useEffect(() => {
    if (!banker || !client || viewerToken || authPending || !authVerified || accountChanged || loggingOut || !online || pwa.updatePending || !tableSettled) return;
    let cancelled = false;
    const controller = new AbortController();
    const frame = requestAnimationFrame(() => {
      if (!cancelled) void prefetchBankerCaches(banker.id, client, { signal: controller.signal });
    });
    return () => { cancelled = true; cancelAnimationFrame(frame); controller.abort(); };
  }, [banker, client, authPending, authVerified, accountChanged, loggingOut, online, pwa.updatePending, tableSettled]);
  useEffect(() => {
    if (viewerToken || !online || !state || !authPending || serverSyncError) {
      setServerStalled(false);
      return;
    }
    const timer = window.setTimeout(() => setServerStalled(true), STALLED_SERVER_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [online, state, authPending, serverSyncError]);
  useEffect(() => {
    if (!viewerToken || !online || !state || viewerRefreshed || viewerSyncError) {
      setViewerStalled(false);
      return;
    }
    const timer = window.setTimeout(() => setViewerStalled(true), STALLED_SERVER_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [online, state, viewerRefreshed, viewerSyncError]);
  const dialogChange = useCallback((open: boolean) => { if (epoch.current === renderEpoch) setChildDialog(open); }, [renderEpoch]);
  const notify = useCallback((text: string, target?: { playerId?: string; entryId?: string }, scrollY = currentTableScroll()) => { setNotice(text); setNoticeSequence(value => value + 1); setUndoSave(null); setRestoreUndo(null); setNoticeTiming(false); noticeTarget.current = target ? { ...target, scrollY } : null; }, []);
  const offerUndo = useCallback((text: string, undo: RestoreUndo, target?: { playerId?: string; entryId?: string; selector?: string }, scrollY?: number) => { const account = activeBanker.current; notify(text, target, scrollY); if (account) setRestoreUndo({ ...undo, bankerId: account.id, opId: crypto.randomUUID() }); }, [notify]);
  const noticePaused = !!sheet || childDialog || noticeHovered || noticeFocused || noticePressed || undoBusy || formBusy;
  useEffect(() => {
    if (!notice) { setNoticeHovered(false); setNoticeFocused(false); setNoticePressed(false); return; }
    if (noticeBudget.current.sequence !== noticeSequence) noticeBudget.current = { sequence: noticeSequence, remaining: 8000 };
    if (noticePaused) return;
    const budget = noticeBudget.current;
    const started = performance.now();
    const timer = window.setTimeout(() => { setNotice(''); setUndoSave(null); setRestoreUndo(null); setNoticeTiming(false); }, budget.remaining);
    return () => { window.clearTimeout(timer); budget.remaining = Math.max(0, budget.remaining - (performance.now() - started)); };
  }, [notice, noticeSequence, noticePaused]);
  useEffect(() => { setNoticeFocused(!!noticeElement.current?.contains(document.activeElement)); }, [noticeSequence, undoSave]);
  useEffect(() => {
    const target = noticeTarget.current;
    noticeTarget.current = null;
    if (!target || isPointerPressed()) return;
    const candidates = [target.selector, target.entryId ? `[data-testid="entry-${target.entryId}"]` : undefined, target.playerId ? `[data-player="${target.playerId}"]` : undefined].filter((value): value is string => !!value);
    if (!candidates.length) return;
    // A new press owns its target. Revealing a saved row between pointerdown and
    // pointerup can move the next button out from under the pointer.
    const gesture = new AbortController();
    const cancel = () => { window.clearTimeout(timer); gesture.abort(); };
    const timer = window.setTimeout(() => {
      gesture.abort();
      if (isPointerPressed() || sheetOpen.current || document.querySelector('[role="dialog"]') || Math.abs(window.scrollY - target.scrollY) > 1) return;
      const element = candidates.map(candidate => document.querySelector<HTMLElement>(candidate)).find(Boolean) ?? null;
      if (!element?.getClientRects().length) return;
      const padding = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0;
      const paddingTop = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
      const toastTop = document.querySelector('.notice')?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY;
      const limit = Math.min(window.innerHeight - padding, toastTop);
      const rect = element.getBoundingClientRect();
      if (rect.top >= paddingTop && rect.bottom <= limit) return;
      cancelSheetCloseRestore();
      window.scrollBy(0, rect.bottom > limit ? rect.bottom - limit : rect.top - paddingTop);
      rememberTableScroll(window.scrollY);
    }, 100);
    for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
      window.addEventListener(type, cancel, { capture: true, signal: gesture.signal });
    }
    return cancel;
  }, [notice, noticeSequence]);
  useEffect(() => {
    const released = () => setNoticePressed(false);
    window.addEventListener('pointerup', released); window.addEventListener('pointercancel', released);
    return () => { window.removeEventListener('pointerup', released); window.removeEventListener('pointercancel', released); };
  }, []);
  useEffect(() => { if (carryNotice.current) { carryNotice.current = false; return; } setNotice(''); setUndoSave(null); setRestoreUndo(null); setNoticeTiming(false); }, [screen, sessionId]);
  const showTabRef = useRef(showTab);
  showTabRef.current = showTab;
  const open = useCallback((next: SheetState) => {
    if (next?.kind === 'new' && mountFirstTableRef.current) {
      showTabRef.current('workspace');
      return;
    }
    setSheet(next);
  }, []);
  useEffect(() => {
    function connection() { setOnline(navigator.onLine); }
    function storageError(event: Event) {
      if (draftSaveFailed()) return;
      setError((event as CustomEvent<string>).detail || 'Local storage is unavailable. Keep this page open until your entry is saved.');
    }
    function storageSaved() { setError(previous => /not saved on this device|quota|local storage/i.test(previous) ? '' : previous); }
    window.addEventListener('online', connection); window.addEventListener('offline', connection); window.addEventListener('pb-storage-error', storageError); window.addEventListener('pb-storage-saved', storageSaved);
    return () => { epoch.current++; window.removeEventListener('online', connection); window.removeEventListener('offline', connection); window.removeEventListener('pb-storage-error', storageError); window.removeEventListener('pb-storage-saved', storageSaved); };
  }, []);
  const resetAuth = useCallback((options: { clearIdentity?: boolean; bankerId?: string; keepMirrorFor?: string } = {}): Promise<void> => {
    const previousBanker = activeBanker.current?.id;
    const targetBanker = 'bankerId' in options ? options.bankerId : previousBanker;
    const keepMirror = options.keepMirrorFor;
    epoch.current++;
    if (previousBanker) { invalidateBankerWork(previousBanker, { keepMirror: previousBanker === keepMirror }); clearBankerDirectOpIds(previousBanker); }
    if (options.clearIdentity !== false && targetBanker && targetBanker !== previousBanker) { invalidateBankerWork(targetBanker); clearBankerDirectOpIds(targetBanker); }
    stopSync.current?.(); stopSync.current = null;
    activeBanker.current = null; restoringBanker.current = null; current.current = null; chosen.current = null; initialSession.current = null;
    hydrated.current = null; seededSessions.current = false; sessionsCheckId.current++;
    tabScroll.current = { workspace: 0, sessions: 0, ask: 0, players: 0 }; setVisitedSessions(false); setVisitedAsk(false); setVisitedPlayers(false); setSessionsReturn('workspace');
    setAskStatus(null); setAskAllowed(false); setAskBusy(false);
    if (options.clearIdentity !== false) initialAskRoute.current = false;
    clearColdBoot();
    announcedPendingRef.current.clear();
    setBanker(null); setBooting(false); setAuthPending(false); setAuthVerified(false); setState(null); setSessionId(null); setSessionsResolved(false); setHasDeletedSessions(false); setRecoveredCount(0); setWorkState('loading'); setInlineFormStatus(initialInlineFormStatus); setInlineFormActive(false); remembered.current = null; setPending([]); setSubmittedForms([]); setCheckingForm(false);
    setSheet(null); setChildDialog(false); setFormBusy(false); setNotice(''); setUndoSave(null); setRestoreUndo(null); setNoticeTiming(false); setUndoBusy(false); setError(''); setSessionError(''); setSessionErrorKind(''); setSessionsLoadError(''); setOutboxError(''); setSubmittedFormError(''); setUpdateError(''); setServerSyncError(''); setServerStalled(false); setScreen('workspace'); setLastUpdated(null); setFocusPlan(null);
    setAccountChanged(false);
    setRecovery(null); setAuthCodesVisible(false);
    let cleared = Promise.resolve();
    if (options.clearIdentity !== false) {
      clearStoredBanker(targetBanker);
      clearBankerMirror(targetBanker);
      if (targetBanker) cleared = clearBankerSnapshots(targetBanker).catch(() => {});
    } else if (!keepMirror && previousBanker) {
      clearBankerMirror(previousBanker);
    }
    if (!viewerToken && (options.clearIdentity !== false || !initialAskRoute.current)) history.replaceState(null, '', '/');
    return cleared;
  }, []);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ bankerId: string }>).detail.bankerId !== activeBanker.current?.id) return;
      epoch.current++; stopSync.current?.(); stopSync.current = null;
      setAccountChanged(true); setAskAllowed(false); setAskStatus(null); setAskBusy(false); setVisitedAsk(false); setNotice(''); setUndoSave(null); setRestoreUndo(null); setNoticeTiming(false); setSheet(null); setChildDialog(false); setFormBusy(false); setCheckingForm(false); setLoggingOut(false); setError('');
    };
    window.addEventListener('pb-account-changed', changed);
    return () => window.removeEventListener('pb-account-changed', changed);
  }, []);
  useEffect(() => {
    const unauthorized = (event: Event) => {
      if ((event as CustomEvent<{ bankerId: string }>).detail.bankerId !== activeBanker.current?.id) return;
      void resetAuth();
    };
    window.addEventListener('pb-unauthorized', unauthorized);
    return () => window.removeEventListener('pb-unauthorized', unauthorized);
  }, [resetAuth]);
  useEffect(() => {
    const changedAccount = (event: StorageEvent) => {
      if (event.key !== 'pb-banker') return;
      let account: Banker | null = null;
      let previous: Banker | null = null;
      try { account = event.newValue ? JSON.parse(event.newValue) as Banker : null; } catch {}
      try { previous = event.oldValue ? JSON.parse(event.oldValue) as Banker : null; } catch {}
      if (!activeBanker.current) {
        if (bootingRef.current || authPendingRef.current || (restoringBanker.current && account?.id !== restoringBanker.current && (!previous?.id || previous.id === restoringBanker.current))) {
          resetAuth({ clearIdentity: false });
        }
        return;
      }
      if (account?.id !== activeBanker.current.id) {
        if (account) blockBankerWork(activeBanker.current.id);
        else resetAuth({ clearIdentity: false });
      }
    };
    window.addEventListener('storage', changedAccount);
    return () => window.removeEventListener('storage', changedAccount);
  }, [resetAuth]);
  const signedIn = useCallback((account: Banker, bootstrap?: Partial<AccountSessions>, options?: { verified?: boolean; requestedSession?: string | null }) => {
    const requested = initialSession.current;
    const rows = bootstrap?.sessions;
    const initial = bootstrap?.initial_session ?? null;
    resetAuth({ clearIdentity: false, keepMirrorFor: account.id });
    resumeBankerWork(account.id);
    setBanker(account); activeBanker.current = account;
    setAuthVerified(options?.verified !== false);
    const cachedOutbox = peekOutbox(account.id);
    const cachedForms = peekSubmittedDrafts(account.id);
    const cachedRecovered = peekRecoveredDrafts(account.id);
    if (cachedOutbox !== null && cachedForms !== null && cachedRecovered !== null) {
      setPending(cachedOutbox);
      setSubmittedForms(cachedForms);
      setRecoveredCount(cachedRecovered.length);
      setWorkState('ready');
    }
    if (requested) { chosen.current = requested; setSessionId(requested); history.replaceState(null, '', `${initialAskRoute.current ? '/ask' : '/'}?session=${encodeURIComponent(requested)}`); }
    else {
      let saved = storedSessionId(account.id);
      if (saved && options?.requestedSession === saved && bootstrap && 'initial_session' in bootstrap && bootstrap.initial_session === null) {
        evictSessionFromCache(account.id, saved);
        void deleteSnapshot(account.id, saved).catch(() => {});
        try { localStorage.removeItem(`pb-session-${account.id}`); } catch {}
        saved = null;
      }
      if (saved) remembered.current = saved;
      const selected = saved ?? initial?.session.id ?? rows?.[0]?.id ?? null;
      if (selected) { chosen.current = selected; setSessionId(selected); }
    }
    const hasServerAsk = typeof bootstrap?.ask_allowed === 'boolean';
    const nextAskAllowed = hasServerAsk ? bootstrap.ask_allowed! : storedAskAllowed(account.id);
    if (hasServerAsk) saveAskAllowed(account.id, nextAskAllowed);
    if (nextAskAllowed && Array.isArray(bootstrap?.ask_history)) seedAskHistory(account.id, bootstrap.ask_history);
    setAskAllowed(nextAskAllowed);
    if (nextAskAllowed && initialAskRoute.current) {
      initialAskRoute.current = false;
      setVisitedAsk(true);
      setScreen('ask');
    } else if (hasServerAsk && !nextAskAllowed && (initialAskRoute.current || /^\/ask\/?$/.test(location.pathname))) {
      initialAskRoute.current = false;
      setScreen('workspace');
      history.replaceState(null, '', chosen.current ? `/?session=${encodeURIComponent(chosen.current)}` : '/');
    }
    if (rows) {
      seedSessionsFromBootstrap(account.id, rows);
      if (rows.length > 0) {
        setSessionsResolved(true);
        setHasDeletedSessions(false);
        seededSessions.current = true;
      } else if (typeof bootstrap?.has_deleted_sessions === 'boolean') {
        setSessionsResolved(true);
        setHasDeletedSessions(bootstrap.has_deleted_sessions);
        seededSessions.current = true;
      }
    }
    if (initial) {
      syncSessionStateToCache(account.id, initial);
      void storeSnapshot(account.id, initial, { skipSameRevisionWithinMs: 60_000 }).catch(storageFailure);
      if (chosen.current === initial.session.id) {
        setState(initial); current.current = initial; setLastUpdated(new Date().toISOString()); hydrated.current = initial.session.id;
      }
    }
    if (chosen.current && current.current?.session.id !== chosen.current) {
      const savedSnapshot = peekSnapshot(account.id, chosen.current);
      if (savedSnapshot && !savedSnapshot.session.deleted_at) {
        setState(savedSnapshot); current.current = savedSnapshot;
      }
    }
    try { localStorage.setItem('pb-banker', JSON.stringify(account)); } catch {}
    setBooting(false); setAuthPending(false); void requestPersistence();
  }, [resetAuth]);
  const restoreAccount = useCallback(async (account: Banker, isCurrent: () => boolean, bootstrap?: Partial<AccountSessions>, options?: { verified?: boolean; requestedSession?: string | null }) => {
    restoringBanker.current = account.id;
    try {
      const cursor: DraftCursor = {};
      const pending = await readDraft<PendingRecoveryCodes>(draftKey(account.id, 'account', 'recovery-codes'), cursor);
      if (!isCurrent()) return;
      if (pending?.banker.id === account.id) {
        resetAuth({ clearIdentity: false });
        setRecovery({ kind: 'codes', value: pending, cursor }); setBooting(false); setAuthPending(false);
      } else {
        if (!isMirrorHydrated(account.id)) await hydrateBankerMirror(account.id).catch(() => {});
        if (!isCurrent()) return;
        signedIn(account, bootstrap, options);
      }
    } catch (problem) {
      if (!isCurrent()) return;
      resetAuth({ clearIdentity: false });
      setRecovery({ kind: 'unresolved', banker: account, error: problem instanceof Error ? problem.message : 'Could not restore your recovery codes' }); setBooting(false); setAuthPending(false);
    } finally {
      if (restoringBanker.current === account.id) restoringBanker.current = null;
    }
  }, [resetAuth, signedIn]);
  useEffect(() => {
    if (viewerToken) return;
    let active = true;
    const generation = epoch.current;
    const savedAtStart = storedBankerId();
    const requestedBootstrapSession = initialSession.current ?? storedSessionId(savedAtStart);
    const isCurrent = () => active && epoch.current === generation;
    const identityStillCurrent = (accountId: string) => isCurrent() && (!savedAtStart || storedBankerId() === savedAtStart || storedBankerId() === accountId);
    if (!savedAtStart || !isMirrorHydrated(savedAtStart)) void warmStorage(savedAtStart);
    void discoverAccount({ bootstrap: true, session: requestedBootstrapSession }).then(async result => {
      if (!identityStillCurrent(result.banker.id)) return;
      if (activeBanker.current?.id === result.banker.id) {
        const rows = result.sessions;
        const initial = result.initial_session ?? null;
        const hasBootstrapShape = 'initial_session' in result;
        try { localStorage.setItem('pb-banker', JSON.stringify(result.banker)); } catch {}
        if (result.banker.username !== activeBanker.current.username) {
          setBanker(result.banker);
          activeBanker.current = result.banker;
        }
        if (rows) {
          seedSessionsFromBootstrap(result.banker.id, rows);
          if (rows.length > 0) {
            setSessionsResolved(true);
            setHasDeletedSessions(false);
            seededSessions.current = true;
          } else if (typeof result.has_deleted_sessions === 'boolean') {
            setSessionsResolved(true);
            setHasDeletedSessions(result.has_deleted_sessions);
            seededSessions.current = true;
          }
        }
        const autoGuessed = !initialSession.current && !requestedBootstrapSession && !remembered.current
          && initialBoot.current?.kind === 'banker' && initialBoot.current.sessionId === chosen.current;
        if (initial) {
          syncSessionStateToCache(result.banker.id, initial);
          void storeSnapshot(result.banker.id, initial, { skipSameRevisionWithinMs: 60_000 }).catch(storageFailure);
          if (chosen.current === initial.session.id || autoGuessed) {
            if (chosen.current !== initial.session.id) {
              chosen.current = initial.session.id;
              setSessionId(initial.session.id);
            }
            const merged = newerSnapshot(current.current?.session.id === initial.session.id ? current.current : undefined, initial);
            setState(merged); current.current = merged;
            setLastUpdated(new Date().toISOString());
            hydrated.current = initial.session.id;
          }
        } else if (hasBootstrapShape && !initialSession.current && ((requestedBootstrapSession && chosen.current === requestedBootstrapSession && remembered.current === requestedBootstrapSession) || autoGuessed)) {
          const staleId = chosen.current;
          if (staleId) {
            evictSessionFromCache(result.banker.id, staleId);
            void deleteSnapshot(result.banker.id, staleId).catch(() => {});
          }
          if (requestedBootstrapSession) {
            try { localStorage.removeItem(`pb-session-${result.banker.id}`); } catch {}
            remembered.current = null;
          }
          const fallback = rows?.[0]?.id ?? null;
          chosen.current = fallback;
          setSessionId(fallback);
          const fallbackSnap = fallback ? peekSnapshot(result.banker.id, fallback) : undefined;
          if (fallbackSnap && !fallbackSnap.session.deleted_at) {
            setState(fallbackSnap); current.current = fallbackSnap;
          } else {
            setState(null); current.current = null;
          }
        }
        if (typeof result.ask_allowed === 'boolean') {
          saveAskAllowed(result.banker.id, result.ask_allowed);
          if (result.ask_allowed) {
            if (Array.isArray(result.ask_history)) seedAskHistory(result.banker.id, result.ask_history);
            setAskAllowed(true);
            if (initialAskRoute.current) {
              initialAskRoute.current = false;
              setVisitedAsk(true);
              setScreen('ask');
            }
          } else {
            clearAskHistory(result.banker.id);
            setAskStatus(null);
            setAskAllowed(false);
            setVisitedAsk(false);
            setScreen(currentScreen => currentScreen === 'ask' ? 'workspace' : currentScreen);
            if (initialAskRoute.current || /^\/ask\/?$/.test(location.pathname)) {
              initialAskRoute.current = false;
              history.replaceState(null, '', chosen.current ? `/?session=${encodeURIComponent(chosen.current)}` : '/');
            }
          }
        }
        setServerSyncError(''); setServerStalled(false);
        setAuthVerified(true); setAuthPending(false); setBooting(false);
        void requestPersistence();
        return;
      }
      await restoreAccount(result.banker, () => identityStillCurrent(result.banker.id), result, { verified: true, requestedSession: requestedBootstrapSession });
    }).catch(async problem => {
      if (!isCurrent()) return;
      if ((problem as { status?: number })?.status === 401) {
        await resetAuth({ bankerId: savedAtStart });
      } else if (activeBanker.current && activeBanker.current.id === savedAtStart) {
        setServerStalled(false);
        setServerSyncError(navigator.onLine ? 'Could not reach the server. Showing saved numbers, not yet refreshed.' : '');
        setAuthPending(false);
        setBooting(false);
      } else {
        const saved = storedBanker();
        if (saved) {
          await restoreAccount(saved, () => isCurrent() && storedBankerId() === saved.id, undefined, { verified: false });
          if (isCurrent() && navigator.onLine) {
            setServerSyncError('Could not reach the server. Showing saved numbers, not yet refreshed.');
          }
          return;
        }
        resetAuth({ clearIdentity: false });
      }
    }).finally(() => { if (active) { setAuthPending(false); setBooting(false); } });
    return () => { active = false; };
  }, [restoreAccount, resetAuth]);
  const update = useCallback((next: SessionState, persist = true, fromMutation = false) => {
    if (epoch.current !== renderEpoch || (!viewerToken && (!banker || activeBanker.current?.id !== banker.id || !client?.isCurrent()))) return;
    if (current.current?.session.id === next.session.id && (BigInt(current.current.revision) > BigInt(next.revision) || (current.current.revision === next.revision && Date.parse(current.current.server_now) > Date.parse(next.server_now)))) return;
    if (banker && !viewerToken) {
      if (!next.session.deleted_at) clearDirectOpPrefix(`${banker.id}:restore-session:${next.session.id}:`);
      for (const player of next.players) clearDirectOpPrefix(`${banker.id}:restore-seat:${next.session.id}:${player.id}:`);
    }
    setUndoSave(saved => saved?.sessionId === next.session.id && saved.revision !== next.revision ? null : saved);
    const nowIso = new Date().toISOString();
    if (banker && !viewerToken) {
      syncSessionStateToCache(banker.id, next, { fromMutation });
      if (persist) void storeSnapshot(banker.id, next).catch(storageFailure);
    } else if (viewerToken && persist) {
      void storeViewerSnapshot(viewerToken, next, nowIso).catch(() => {});
    }
    if (chosen.current === next.session.id || viewerToken) {
      setState(next); current.current = next; setLastUpdated(nowIso); setError(''); setSessionError(''); setSessionErrorKind(''); setViewerRevoked(false);
      if (viewerToken && persist) { setViewerRefreshed(true); setViewerSyncError(''); setViewerStalled(false); }
      else if (!viewerToken && (persist || fromMutation)) { setServerSyncError(''); setServerStalled(false); }
    }
  }, [banker, client, renderEpoch]);
  const refreshSessions = useCallback(async (account: Banker, signal?: AbortSignal): Promise<{ sessions: SessionSummary[]; confirmed: boolean; hasDeleted: boolean; error: string; aborted?: boolean }> => {
    const generation = epoch.current;
    try {
      if (!client || client.bankerId !== account.id) return { sessions: [], confirmed: false, hasDeleted: false, error: '', aborted: true };
      const cacheToken = beginReadCacheFetch(account.id, SESSIONS_CACHE_KEY);
      const result = await client.api<{ sessions: SessionSummary[]; next?: string | null }>('/api/sessions', 'GET', undefined, signal);
      if (signal?.aborted || epoch.current !== generation || activeBanker.current?.id !== account.id) {
        return { sessions: [], confirmed: false, hasDeleted: false, error: '', aborted: true };
      }
      commitReadCacheFetch(cacheToken, { sessions: result.sessions.map(normalizeSessionSummary), next: result.next ?? null, nextKnown: 'next' in result });
      if (result.sessions.length > 0) return { sessions: result.sessions, confirmed: true, hasDeleted: false, error: '' };
      const deleted = await listDeletedSessions(client, undefined, signal);
      if (signal?.aborted || epoch.current !== generation || activeBanker.current?.id !== account.id) {
        return { sessions: [], confirmed: false, hasDeleted: false, error: '', aborted: true };
      }
      return { sessions: [], confirmed: true, hasDeleted: deleted.sessions.length > 0, error: '' };
    } catch (problem) {
      if (signal?.aborted || epoch.current !== generation || activeBanker.current?.id !== account.id) {
        return { sessions: [], confirmed: false, hasDeleted: false, error: '', aborted: true };
      }
      if ((problem as { status?: number }).status === 401) { resetAuth(); return { sessions: [], confirmed: false, hasDeleted: false, error: '', aborted: true }; }
      const snapshots = await listSnapshots(account.id).catch(() => []);
      const rows = snapshots.filter(item => !item.session.deleted_at).map(item => ({ ...item.session, revision: item.revision }));
      return { sessions: rows, confirmed: false, hasDeleted: false, error: problem instanceof Error ? problem.message : 'Unable to load sessions.' };
    }
  }, [client, resetAuth]);
  useEffect(() => {
    if (!banker || authPending || accountChanged || loggingOut) return;
    if (seededSessions.current) { seededSessions.current = false; return; }
    let active = true;
    const generation = epoch.current;
    const checkId = ++sessionsCheckId.current;
    const controller = new AbortController();
    void refreshSessions(banker, controller.signal).then(result => {
      if (!active || epoch.current !== generation || checkId !== sessionsCheckId.current || result.aborted || controller.signal.aborted) return;
      const rows = result.sessions;
      if (!chosen.current) {
        const saved = localStorage.getItem(`pb-session-${banker.id}`);
        const selected = rows.find(row => row.id === saved)?.id ?? rows[0]?.id ?? null;
        chosen.current = selected; setSessionId(selected);
      }
      if (chosen.current) {
        setSessionsResolved(true);
        setHasDeletedSessions(false);
        setSessionsLoadError('');
      } else if (result.confirmed) {
        setSessionsResolved(true);
        setHasDeletedSessions(result.hasDeleted);
        setSessionsLoadError('');
      } else {
        setSessionsResolved(false);
        setHasDeletedSessions(false);
        setSessionsLoadError(result.error || 'Unable to load sessions.');
      }
    });
    return () => { active = false; controller.abort(); };
  }, [banker, authPending, refreshSessions, accountChanged, loggingOut, selectionRound]);
  const wasOffline = useRef(!online);
  useEffect(() => {
    const reconnected = wasOffline.current && online;
    wasOffline.current = !online;
    if (reconnected && sessionsLoadError && !sessionId && !state && banker && !accountChanged && !loggingOut) {
      setSessionsLoadError('');
      setSelectionRound(value => value + 1);
    }
  }, [online, sessionsLoadError, sessionId, state, banker, accountChanged, loggingOut]);
  useEffect(() => {
    if (!banker || viewerToken || accountChanged || loggingOut || sessionId || state || !sessionsResolved || !online || inlineFormActive) return;
    const storageKey = `pb-session-${banker.id}`;
    const recheck = () => {
      if (!navigator.onLine || chosen.current || current.current) return;
      setSelectionRound(value => value + 1);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey && event.newValue) recheck();
    };
    window.addEventListener('pb-snapshot', recheck);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('pb-snapshot', recheck);
      window.removeEventListener('storage', onStorage);
    };
  }, [banker, accountChanged, loggingOut, sessionId, state, sessionsResolved, online, inlineFormActive]);
  useEffect(() => {
    if (!banker || loggingOut || accountChanged) return;
    const account = banker;
    const generation = epoch.current;
    const applyWork = (items: OutboxItem[], forms: SubmittedDraft[], recovered: number) => {
      if (epoch.current !== generation) return;
      setPending(previous => previous.length === 0 && items.length === 0 ? previous : items);
      setSubmittedForms(previous => previous.length === 0 && forms.length === 0 ? previous : forms);
      setRecoveredCount(previous => previous === recovered ? previous : recovered);
      setWorkState('ready');
      // Clear any prior confirmation toast and Undo action as soon as a newer write is queued for this session.
      if (items.some(item => item.session_id === chosen.current && item.status !== 'rejected')) {
        setUndoSave(saved => saved?.sessionId === chosen.current ? null : saved);
        setRestoreUndo(saved => saved && (saved.sessionId === null || saved.sessionId === chosen.current) ? null : saved);
        setNotice(current => /^(Saved |Deleted |Removed )/.test(current) ? '' : current);
      }
      if (!items.length) {
        setOutboxError('');
        announcedPendingRef.current.clear();
        setNotice(current => current === 'Not saved yet' ? '' : current);
      }
      if (!forms.length) setSubmittedFormError('');
      for (const [op, value] of enqueuedAt) if (Date.now() - value.at > 5000) enqueuedAt.delete(op);
    };
    const syncWork = () => {
      const cachedItems = peekOutbox(account.id);
      const cachedForms = peekSubmittedDrafts(account.id);
      const cachedRecovered = peekRecoveredDrafts(account.id);
      if (cachedItems !== null && cachedForms !== null && cachedRecovered !== null) {
        applyWork(cachedItems, cachedForms, cachedRecovered.length);
        return;
      }
      void Promise.all([
        cachedItems !== null ? Promise.resolve(cachedItems) : listOutbox(account.id),
        cachedForms !== null ? Promise.resolve(cachedForms) : listSubmittedDrafts(account.id),
        cachedRecovered !== null ? Promise.resolve(cachedRecovered) : listRecoveredDrafts(account.id),
      ]).then(([items, forms, recovered]) => {
        applyWork(items, forms, recovered.length);
      }).catch(problem => { if (epoch.current === generation) setWorkState('error'); storageFailure(problem); });
    };
    const syncDraftWork = () => {
      const cachedForms = peekSubmittedDrafts(account.id);
      const cachedRecovered = peekRecoveredDrafts(account.id);
      if (cachedForms !== null && cachedRecovered !== null) {
        if (epoch.current !== generation) return;
        setSubmittedForms(previous => previous.length === 0 && cachedForms.length === 0 ? previous : cachedForms);
        setRecoveredCount(previous => previous === cachedRecovered.length ? previous : cachedRecovered.length);
        if (!cachedForms.length) setSubmittedFormError('');
        return;
      }
      void Promise.all([
        cachedForms !== null ? Promise.resolve(cachedForms) : listSubmittedDrafts(account.id),
        cachedRecovered !== null ? Promise.resolve(cachedRecovered) : listRecoveredDrafts(account.id),
      ]).then(([forms, recovered]) => {
        if (epoch.current !== generation) return;
        setSubmittedForms(previous => previous.length === 0 && forms.length === 0 ? previous : forms);
        setRecoveredCount(previous => previous === recovered.length ? previous : recovered.length);
        if (!forms.length) setSubmittedFormError('');
      }).catch(problem => { if (epoch.current === generation) setWorkState('error'); storageFailure(problem); });
    };
    // Keep pending outbox and draft counts visible while initial auth bootstrap is in flight,
    // without claiming or sending outbox entries until bootstrap confirms the session is not revoked.
    if (authPending) {
      syncWork();
      window.addEventListener('pb-draft', syncDraftWork);
      window.addEventListener('pb-outbox', syncWork);
      return () => {
        window.removeEventListener('pb-draft', syncDraftWork);
        window.removeEventListener('pb-outbox', syncWork);
      };
    }
    const stop = syncOutbox(account.id, (next, item, receipt) => {
      if (epoch.current !== generation) return;
      update(next, false, true);
      const deletion = deletionReceipt(item, receipt);
      if (deletion) {
        const submitted = enqueuedAt.get(item.op_id);
        enqueuedAt.delete(item.op_id);
        announcedPendingRef.current.delete(item.op_id);
        const fresh = submitted !== undefined && submitted.at > 0 && Date.now() - submitted.at < 5000;
        if (deletion.leave) void latest.current.leave(account, deletion);
        else {
          offerUndo(deletion.text, deletion.undo, fresh ? { entryId: deletion.entryId, selector: deletion.selector } : undefined, submitted?.scrollY);
          if (deletion.selector === '[data-testid="removed-players"]') {
            requestFocus({
              selectors: ['[data-testid="removed-players"] summary', '[data-testid^="player-"]', '.section-heading .text-button', 'main'],
              waitFor: '[data-testid="removed-players"] summary',
              fromNotice: true,
              cancelSheet: true,
            });
          }
        }
        return;
      }
      const created = receipt.entries.filter(entry => entry.revision === receipt.revision && entry.player_id === item.body.player_id && !entry.voids_entry_id);
      const saved = created.find(entry => entry.kind === item.body.kind && entry.amount_minor === item.body.amount_minor);
      const player = receipt.players.find(player => player.id === item.body.player_id);
      const submitted = enqueuedAt.get(item.op_id);
      enqueuedAt.delete(item.op_id);
      announcedPendingRef.current.delete(item.op_id);
      const fresh = submitted !== undefined && submitted.at > 0 && Date.now() - submitted.at < 5000;
      notify(saved ? `Saved ${entryLabels[saved.kind].toLowerCase()} · ${player?.display_name ?? 'Player'} · ${money(saved.amount_minor, receipt.session.currency)}` : `Saved ${item.label}`, fresh && typeof item.body.player_id === 'string' ? { playerId: item.body.player_id } : undefined, submitted?.scrollY);
      if (saved && next.revision === receipt.revision) setUndoSave({ bankerId: account.id, sessionId: receipt.session.id, entryId: saved.id, revision: receipt.revision, opId: crypto.randomUUID(), timerStartedAt: autoStartedTimer(receipt, saved.id) });
    }, syncWork);
    stopSync.current = stop;
    window.addEventListener('pb-draft', syncDraftWork);
    return () => { stop(); stopSync.current = null; window.removeEventListener('pb-draft', syncDraftWork); };
  }, [banker, authPending, loggingOut, accountChanged, update, notify, offerUndo]);
  useEffect(() => {
    if (loggingOut || accountChanged || (!viewerToken && (authPending || !banker || !sessionId || !client))) return;
    let active = true;
    const visible = () => document.visibilityState !== 'hidden' && (Boolean(viewerToken) || tableVisibleRef.current);
    const generation = epoch.current;
    const isCurrent = () => active && epoch.current === generation && (!!viewerToken || activeBanker.current?.id === banker?.id);
    const path = viewerToken ? `/api/view/${viewerToken}` : `/api/sessions/${sessionId}`;
    const hydratedHere = !viewerToken && hydrated.current === sessionId && current.current?.session.id === sessionId;
    if (hydrated.current === sessionId) hydrated.current = null;
    if (!viewerToken && !hydratedHere) {
      setSessionError(''); setSessionErrorKind('');
      if (current.current?.session.id !== sessionId) {
        const savedInMemory = peekSnapshot(banker!.id, sessionId!);
        if (savedInMemory && !savedInMemory.session.deleted_at) {
          setState(savedInMemory); current.current = savedInMemory;
        } else {
          setState(null); current.current = null;
          void readSnapshot(banker!.id, sessionId!).then(saved => {
            if (isCurrent() && saved && !saved.session.deleted_at && (!current.current || current.current.session.id !== sessionId)) {
              setState(saved); current.current = saved; setSessionError(''); setSessionErrorKind('');
            }
          }).catch(storageFailure);
        }
      }
    } else if (viewerToken && !current.current) {
      void readViewerSnapshot(viewerToken).then(saved => {
        if (isCurrent() && saved && !saved.state.session.deleted_at && !current.current && !viewerRevokedRef.current) {
          setState(saved.state); current.current = saved.state; setLastUpdated(saved.savedAt); setError('');
        }
      }).catch(() => {});
    }
    const refresher = createSessionRefresh({
      isCurrent,
      isVisible: visible,
      isPaused: () => Boolean(current.current && pwaActivating.current()),
      async run(force) {
        try {
          const revision = !force && (current.current?.session.id === sessionId || viewerToken) ? current.current?.revision : undefined;
          const result = viewerToken ? await pollSession(path, revision) : await client!.pollSession(path, revision);
          if (isCurrent() && result) update(result);
          if (isCurrent()) {
            const nowIso = new Date().toISOString();
            setLastUpdated(nowIso);
            if (viewerToken) {
              setError(''); setViewerSyncError(''); setViewerStalled(false); setViewerRefreshed(true);
              if (!result && current.current) void storeViewerSnapshot(viewerToken, current.current, nowIso).catch(() => {});
            } else {
              setServerSyncError(''); setServerStalled(false); setAuthVerified(true);
            }
          }
        } catch (problem) {
          if (!isCurrent()) return;
          const failure = problem as Error & { status?: number };
          if (failure.status === 401 && !viewerToken) resetAuth();
          else if (failure.status === 404 && !viewerToken && ((current.current?.session.id === sessionId && current.current.session.deleted_at) || pendingRef.current.some(item => item.path === `/api/sessions/${sessionId}/delete`))) return;
          else if (failure.status === 404 && !viewerToken && sessionId === remembered.current) {
            evictSessionFromCache(banker!.id, sessionId!);
            void deleteSnapshot(banker!.id, sessionId!).catch(() => {});
            remembered.current = null; current.current = null; chosen.current = null; setState(null); setSessionId(null); setSessionsResolved(false); setSessionError(''); setSessionErrorKind(''); try { localStorage.removeItem(`pb-session-${banker!.id}`); } catch {} setSelectionRound(value => value + 1);
          }
          else if (failure.status === 404) {
            if (!viewerToken && banker && sessionId) {
              evictSessionFromCache(banker.id, sessionId);
              void deleteSnapshot(banker.id, sessionId).catch(() => {});
            }
            if (viewerToken) void deleteViewerSnapshot(viewerToken).catch(() => {});
            setState(null); current.current = null;
            if (viewerToken) { setViewerRevoked(true); setViewerSyncError(''); setViewerStalled(false); setViewerRefreshed(false); setError('This viewer link is unavailable. Ask the banker for a current link.'); }
            else { setSessionError('Session not found. It may belong to another account.'); setSessionErrorKind('not_found'); }
          } else if (!current.current) {
            if (viewerToken) setError('Unable to load this session. Reconnect to try again.');
            else { setSessionError('Unable to load this session. Reconnect to try again.'); setSessionErrorKind('load'); }
          } else if (viewerToken && navigator.onLine) {
            setViewerStalled(false);
            setViewerSyncError('Could not check for updates. Showing the last saved update.');
          } else if (!viewerToken && navigator.onLine) {
            setServerStalled(false);
            setServerSyncError('Could not reach the server. Showing saved numbers, not yet refreshed.');
          }
        }
      },
    });
    sessionRefresher.current = refresher;
    sessionRetry.current = () => {
      if (!isCurrent()) return;
      setSessionError(''); setSessionErrorKind('');
      if (viewerToken) { setError(''); setViewerSyncError(''); setViewerStalled(false); }
      else { setServerSyncError(''); setServerStalled(false); }
      refresher.stale();
    };
    const onLifecycle = () => refresher.lifecycle();
    const onStale = () => refresher.stale();
    const onOffline = () => {
      if (isCurrent()) {
        if (viewerToken) { setViewerSyncError(''); setViewerStalled(false); }
        else { setServerSyncError(''); setServerStalled(false); }
      }
      refresher.resetLifecycle();
    };
    const syncSnapshot = (event?: Event) => {
      if (viewerToken || !isCurrent()) return;
      if ((event as CustomEvent<{ inMemory?: boolean }> | undefined)?.detail?.inMemory) {
        const inMemory = peekSnapshot(banker!.id, sessionId!);
        if (inMemory) { update(inMemory, false); return; }
      }
      void readSnapshot(banker!.id, sessionId!).then(saved => { if (isCurrent() && saved) update(saved, false); }).catch(() => {});
    };
    const onViewerSnapshot = (event: Event) => {
      if (!viewerToken || !isCurrent()) return;
      const detail = (event as CustomEvent<{ token?: string; state?: SessionState; savedAt?: string }> | undefined)?.detail;
      if (detail?.token === viewerToken && detail.state) {
        const merged = newerSnapshot(current.current ?? undefined, detail.state);
        setState(merged); current.current = merged;
        if (detail.savedAt) setLastUpdated(detail.savedAt);
        setError(''); setViewerRevoked(false);
      }
    };
    const onViewerRevoked = (event: Event) => {
      if (!viewerToken || !isCurrent()) return;
      const detail = (event as CustomEvent<{ token?: string }> | undefined)?.detail;
      if (detail?.token === viewerToken) {
        setState(null); current.current = null;
        setViewerRevoked(true); setViewerSyncError(''); setViewerStalled(false); setViewerRefreshed(false);
        setError('This viewer link is unavailable. Ask the banker for a current link.');
      }
    };
    if (!hydratedHere) refresher.poll();
    const timer = window.setInterval(() => { refresher.poll(); }, 2000);
    for (const event of ['pageshow', 'focus', 'online']) window.addEventListener(event, onLifecycle);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pb-session-stale', onStale);
    window.addEventListener('pb-snapshot', syncSnapshot);
    if (viewerToken) {
      window.addEventListener('pb-viewer-snapshot', onViewerSnapshot);
      window.addEventListener('pb-viewer-revoked', onViewerRevoked);
    }
    document.addEventListener('visibilitychange', onLifecycle);
    return () => {
      active = false; if (sessionRefresher.current === refresher) sessionRefresher.current = null; sessionRetry.current = null; clearInterval(timer);
      for (const event of ['pageshow', 'focus', 'online']) window.removeEventListener(event, onLifecycle);
      window.removeEventListener('offline', onOffline); window.removeEventListener('pb-session-stale', onStale); window.removeEventListener('pb-snapshot', syncSnapshot);
      if (viewerToken) {
        window.removeEventListener('pb-viewer-snapshot', onViewerSnapshot);
        window.removeEventListener('pb-viewer-revoked', onViewerRevoked);
      }
      document.removeEventListener('visibilitychange', onLifecycle);
    };
  }, [banker, client, authPending, sessionId, loggingOut, accountChanged, update, resetAuth]);
  const wasTableVisible = useRef(Boolean(viewerToken) || screen === 'workspace');
  useEffect(() => {
    const active = Boolean(viewerToken) || screen === 'workspace';
    tableVisibleRef.current = active;
    if (!active) {
      sessionRefresher.current?.resetLifecycle();
    } else if (!wasTableVisible.current) {
      sessionRefresher.current?.poll();
    }
    wasTableVisible.current = active;
  }, [screen]);
  useEffect(() => {
    if (viewerToken) return;
    const onRenamed = (event: Event) => {
      const detail = (event as CustomEvent<{ bankerId?: string; player?: MinimalPlayer }> | undefined)?.detail;
      if (!detail?.player || !detail.bankerId || detail.bankerId !== activeBanker.current?.id) return;
      const renamed = current.current ? renamePlayerInSessionState(current.current, detail.player) : null;
      if (renamed) {
        current.current = renamed;
        setState(renamed);
      }
    };
    window.addEventListener('pb-player-renamed', onRenamed);
    return () => window.removeEventListener('pb-player-renamed', onRenamed);
  }, []);
  function choose(id: string | null, carried?: string) {
    if (carried && (id !== chosen.current || screen !== 'workspace')) carryNotice.current = true;
    if (id !== chosen.current) tabScroll.current.workspace = 0;
    showTab('workspace'); tabScroll.current.sessions = 0; setSheet(null); setError(''); setSessionError(''); setSessionErrorKind(''); setOutboxError('');
    if (id) { sessionsCheckId.current++; setSessionsLoadError(''); setHasDeletedSessions(false); setInlineFormActive(false); }
    setSessionId(id); chosen.current = id; remembered.current = null;
    if (!id) {
      setState(null); current.current = null;
    } else if (banker && current.current?.session.id !== id) {
      const saved = peekSnapshot(banker.id, id);
      if (saved && !saved.session.deleted_at) {
        setState(saved); current.current = saved;
      } else {
        setState(null); current.current = null;
      }
    }
    history.replaceState(null, '', id ? `/?session=${encodeURIComponent(id)}` : '/');
    try { if (banker) { if (id) localStorage.setItem(`pb-session-${banker.id}`, id); else localStorage.removeItem(`pb-session-${banker.id}`); } } catch {}
    if (carried) notify(carried);
  }
  async function leave(account: Banker, deletion: Deletion) {
    const generation = epoch.current;
    const result = await refreshSessions(account);
    if (epoch.current !== generation || activeBanker.current?.id !== account.id || result.aborted) return;
    const remaining = result.sessions.find(row => row.id !== deletion.leave)?.id ?? null;
    if (chosen.current === deletion.leave) {
      if (!remaining) {
        setSessionsResolved(result.confirmed);
        setHasDeletedSessions(result.confirmed ? result.hasDeleted : false);
        setSessionsLoadError(result.confirmed ? '' : result.error || 'Unable to load sessions.');
      }
      choose(remaining, deletion.text);
      requestFocus({
        selectors: ['button[aria-label="Switch session"]', '[data-testid="recently-deleted-sessions"] summary', 'button.primary', 'main'],
        waitSession: remaining,
        waitScreen: 'workspace',
        fromNotice: true,
        cancelSheet: true,
      });
    }
    offerUndo(deletion.text, deletion.undo);
  }
  const latest = useRef({ leave });
  latest.current = { leave };
  async function undoRestore() {
    const undo = restoreUndo;
    if (!undo || !client || undoBusy || formBusy || !sameAccount() || undo.bankerId !== activeBanker.current?.id) return;
    const startingEpoch = epoch.current;
    setUndoBusy(true); setError('');
    try {
      const result = await client.api<unknown>(undo.path, 'POST', { op_id: undo.opId });
      if (epoch.current !== startingEpoch || activeBanker.current?.id !== undo.bankerId) return;
      const sessionResult = result && typeof result === 'object' && 'session' in result && 'entries' in result ? result as SessionState : null;
      if (sessionResult) update(sessionResult, true, true);
      window.dispatchEvent(new Event('pb-roster'));
      if (undo.reopen) choose(undo.reopen, undo.done);
      else notify(undo.done);
      const entryMatch = /^\/api\/sessions\/[^/]+\/entries\/([^/]+)\/restore$/.exec(undo.path);
      const seatMatch = /^\/api\/sessions\/[^/]+\/players\/([^/]+)\/restore$/.exec(undo.path);
      const rosterMatch = /^\/api\/players\/([^/]+)\/restore$/.exec(undo.path);
      if (entryMatch && sessionResult) {
        const restored = sessionResult.entries.find(row => row.restores_entry_id === entryMatch[1]);
        const rowSelector = restored ? `[data-testid="entry-${restored.id}"] button` : undefined;
        requestFocus({ selectors: [...(rowSelector ? [rowSelector] : []), 'main'], waitFor: rowSelector, fromNotice: true });
      } else if (seatMatch) {
        const playerSelector = `[data-testid="player-${seatMatch[1]}"]`;
        requestFocus({ selectors: [playerSelector, 'main'], waitFor: playerSelector, fromNotice: true });
      } else if (undo.reopen) {
        requestFocus({ selectors: ['button[aria-label="Switch session"]', 'main'], waitSession: undo.reopen, waitScreen: 'workspace', fromNotice: true });
      } else if (rosterMatch) {
        const restoredPlayer = result && typeof result === 'object' && 'player' in result
          ? (result as { player?: MinimalPlayer }).player
          : undefined;
        if (restoredPlayer?.id && restoredPlayer.display_name) patchPlayersCacheOnRestore(undo.bankerId, restoredPlayer);
        clearDirectOpPrefix(`${undo.bankerId}:player-restore:${rosterMatch[1]}:`);
        requestFocus({ selectors: [`[data-testid="roster-player-${rosterMatch[1]}"]`, '.players-search input', 'main'], fromNotice: true });
      }
    } catch (problem) {
      if (epoch.current !== startingEpoch) return;
      const status = (problem as { status?: number }).status;
      if (status === 401) { resetAuth(); return; }
      if (isProvenNotApplied(problem)) setRestoreUndo(null);
      setError(problem instanceof Error ? problem.message : 'Could not undo. Check before trying again.');
    } finally {
      if (epoch.current === startingEpoch) setUndoBusy(false);
    }
  }
  async function mutate(path: string, body: Record<string, unknown>, method = 'POST') {
    const generation = epoch.current;
    const account = client?.bankerId;
    try {
      if (!client) throw new Error('Sign in to continue');
      const result = await client.api<SessionState>(path, method, body);
      if (epoch.current !== generation || activeBanker.current?.id !== account) throw new Error('Account changed. Sign in to review your saved work.');
      update(result, true, true); return result;
    } catch (problem) {
      if (epoch.current === generation && (problem as { status?: number }).status === 401) resetAuth();
      throw problem;
    }
  }
  async function undoConfirmedSave() {
    const saved = undoSave;
    if (!saved || undoBusy || formBusy || !sameAccount() || saved.bankerId !== activeBanker.current?.id || saved.sessionId !== chosen.current || current.current?.session.status !== 'open' || pendingRef.current.some(item => item.session_id === saved.sessionId && item.status !== 'rejected')) return;
    if (current.current.revision !== saved.revision) { notify('Session changed. Review activity before undoing.'); return; }
    const startingEpoch = epoch.current;
    setUndoBusy(true); setError('');
    try {
      const next = await mutate(`/api/sessions/${saved.sessionId}/entries/${saved.entryId}/undo`, { op_id: saved.opId, expected_revision: saved.revision });
      if (epoch.current === startingEpoch && chosen.current === saved.sessionId && current.current?.session.id === saved.sessionId) {
        const retainedStart = retainedTimerAfterUndo(next, saved.timerStartedAt);
        notify(retainedStart ? `Entry undone. Timer still running from ${new Date(retainedStart).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : 'Entry undone. The original remains in activity.');
        setNoticeTiming(!!retainedStart);
      }
    } catch (problem) {
      if (epoch.current === startingEpoch && chosen.current === saved.sessionId && current.current?.session.id === saved.sessionId) {
        if ((problem as { status?: number }).status && (problem as { status: number }).status < 500) setUndoSave(null);
        setError(problem instanceof Error ? problem.message : 'Could not confirm Undo. Check activity before trying again.');
      }
    } finally {
      if (epoch.current === startingEpoch) { setUndoBusy(false); }
    }
  }
  async function checkSubmittedForm(form: SubmittedDraft) {
    if (checkingForm || undoBusy || !banker) return;
    const generation = epoch.current;
    const account = banker.id;
    const isCurrent = () => epoch.current === generation && activeBanker.current?.id === account;
    setCheckingForm(true); setSubmittedFormError('');
    try {
      const result = await replaySubmittedDraft<unknown>(form.key, isCurrent, form.cursor);
      if (!isCurrent()) return;
      if (result && typeof result === 'object' && 'session' in result) {
        const saved = result as SessionState;
        if (form.form === 'new-session') {
          choose(saved.session.id);
          hydrated.current = saved.session.id;
          update(saved, true, true);
          if (saved.players.length > 0) window.dispatchEvent(new Event('pb-roster'));
        } else {
          update(saved, true, true);
        }
      } else if (form.form === 'rename' && result && typeof result === 'object' && 'player' in result) {
        const renamed = (result as { player?: MinimalPlayer }).player;
        if (renamed?.id && renamed.display_name) void patchRenamedPlayer(account, renamed);
      }
      setFormsRevision(value => value + 1);
      notify('Saved form confirmed');
    } catch (problem) { if (isCurrent()) setSubmittedFormError(problem instanceof Error ? problem.message : 'Could not check the saved form'); }
    finally { if (isCurrent()) setCheckingForm(false); }
  }
  async function signOut(consent?: BankerWork) {
    if (!client || !sameAccount() || undoBusy) return;
    const account = client.bankerId;
    const startingEpoch = epoch.current;
    setLoggingOut(true); setError('');
    let loggedOut = false;
    try {
      await verifyBankerWork(account, consent);
      if (epoch.current !== startingEpoch || activeBanker.current?.id !== account || !client.isCurrent()) return;
      const generation = ++epoch.current; invalidateBankerWork(account); stopSync.current?.();
      const logoutClient = bankerClient(account);
      const isCurrent = () => epoch.current === generation && activeBanker.current?.id === account && logoutClient.isCurrent();
      await logoutClient.api('/api/auth/logout', 'POST', {});
      loggedOut = true;
      if (!isCurrent()) return;
      enqueuedAt.clear();
      await clearBankerData(account, consent);
      if (epoch.current !== generation || activeBanker.current?.id !== account) return;
      clearStoredBanker(account);
      resetAuth({ clearIdentity: false });
    } catch (problem) {
      if (activeBanker.current?.id === account) {
        if (loggedOut) {
          const cleared = resetAuth();
          setError('Signed out. New local work was retained. Sign in again to review your saved drafts and entries.');
          await cleared;
        } else setError(problem instanceof Error ? problem.message : 'Could not sign out. Reconnect and try again.');
      }
    }
    finally { setLoggingOut(false); }
  }
  async function reloadAccount() {
    if (reloadingAccount) return;
    setReloadingAccount(true); setError('');
    const generation = epoch.current;
    const savedAtStart = storedBankerId();
    try {
      const result = await discoverAccount();
      await restoreAccount(result.banker, () => epoch.current === generation, undefined, { verified: true });
    }
    catch (problem) { if (epoch.current === generation) { if ((problem as { status?: number })?.status === 401) await resetAuth({ bankerId: savedAtStart }); else setError(problem instanceof Error ? problem.message : 'Could not reload account state'); } }
    finally { setReloadingAccount(false); }
  }
  useEffect(() => {
    if (!focusPlan) return;
    const cancel = () => setFocusPlan(null);
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('keydown', cancel, true);
    return () => {
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('keydown', cancel, true);
    };
  }, [focusPlan]);
  useEffect(() => {
    if (!focusPlan) return;
    if (error) { setFocusPlan(null); return; }
    if (sheet) return;
    if (focusPlan.waitScreen && screen !== focusPlan.waitScreen) return;
    if (focusPlan.waitSession !== undefined) {
      if (focusPlan.waitSession === null ? state !== null : state?.session.id !== focusPlan.waitSession) return;
    }
    if (focusPlan.waitFor && !document.querySelector(focusPlan.waitFor)) return;
    setFocusPlan(null);
    recoverFocusNow(focusPlan.selectors, {
      fromNotice: focusPlan.fromNotice,
      fromSelector: focusPlan.fromSelector,
      cancelSheet: focusPlan.cancelSheet,
      allowMain: !!focusPlan.waitFor || focusPlan.waitSession !== undefined,
    });
  }, [focusPlan, error, sheet, screen, state?.session.id, state?.revision, sessionsResolved]);
  const sameAccount = () => !loggingOut && !accountChanged && epoch.current === renderEpoch && (!!viewerToken || (activeBanker.current?.id === banker?.id && !!client?.isCurrent()));
  const openSessions = () => showTab('sessions');
  const handlers = useRef({ sameAccount, open, openSessions, update, notify, offerUndo, choose, mutate, requestFocus });
  handlers.current = { sameAccount, open, openSessions, update, notify, offerUndo, choose, mutate, requestFocus };
  const guarded = useCallback(() => handlers.current.sameAccount(), []);
  const boundUpdate = useCallback((next: SessionState) => { if (guarded()) handlers.current.update(next, true, true); }, [guarded]);
  const boundOpen = useCallback((next: SheetState) => { if (guarded()) handlers.current.open(next); }, [guarded]);
  const boundOpenSessions = useCallback(() => { if (guarded()) handlers.current.openSessions(); }, [guarded]);
  const boundNotify = useCallback((text: string, target?: { playerId?: string; entryId?: string }, scrollY?: number) => { if (guarded()) handlers.current.notify(text, target, scrollY); }, [guarded]);
  const boundMutate = useCallback((path: string, body: Record<string, unknown>, method?: string) => guarded() ? handlers.current.mutate(path, body, method) : Promise.reject(new Error('Account changed. Sign in to continue.')), [guarded]);
  const boundOfferUndo = useCallback((text: string, undo: RestoreUndo) => { if (guarded()) handlers.current.offerUndo(text, undo); }, [guarded]);
  const boundChoose = useCallback((id: string | null, carried?: string) => { if (guarded()) handlers.current.choose(id, carried); }, [guarded]);
  const boundRecoverFocus = useCallback((request: FocusRequest) => { if (guarded()) handlers.current.requestFocus(request); }, [guarded]);
  const openCreated = (next: SessionState) => {
    if (!sameAccount()) return;
    setInlineFormActive(false);
    choose(next.session.id);
    hydrated.current = next.session.id;
    update(next, true, true);
  };
  let content: ReactNode;
  let title = '';
  if (sheet?.kind === 'money' || sheet?.kind === 'cash_out' || sheet?.kind === 'payment_in' || sheet?.kind === 'payment_out' || sheet?.kind === 'expense') {
    title = sheet.kind === 'money' ? state?.players.find(player => player.id === sheet.player)?.state === 'playing' ? 'Rebuy' : 'Buy-in' : sheet.kind === 'cash_out' ? 'Cash out' : sheet.kind === 'expense' ? 'Tips and meals' : 'Record payment';
    content = <MoneySheet key={`${state?.session.id}/${sheet.player}/${sheet.kind}`} title={title} playerId={sheet.player!} kind={sheet.kind === 'money' ? 'buy_in' : sheet.kind} initialAmount={sheet.amount} />;
  } else if (sheet?.kind === 'photo_cash_out') {
    title = 'Cash out';
    const photoPlayer = state?.players.find(player => player.id === sheet.player);
    const loadingTitle = photoPlayer ? `${title} · ${playerLabels(state!.players)(photoPlayer)}` : title;
    const LoadedPhotoCashout = loadedPhotoCashout;
    content = LoadedPhotoCashout ? <LoadedPhotoCashout key={`${state?.session.id}/${sheet.player}`} title={title} playerId={sheet.player!} /> : <Suspense fallback={<Sheet title={loadingTitle} close={() => setSheet(null)} leadingClose className="photo-cashout"><div className="photo-loading" role="status" aria-busy="true">Loading photo cash-out…</div></Sheet>}><LazyPhotoCashout key={`${state?.session.id}/${sheet.player}`} title={title} playerId={sheet.player!} /></Suspense>;
  } else if (sheet?.kind === 'player') { title = state?.players.find(player => player.id === sheet.player)?.display_name ?? 'Player'; content = <PlayerSheet playerId={sheet.player!} />; }
  else if (sheet?.kind === 'choose-player') { title = 'Choose player'; content = <ChoosePlayerSheet />; }
  else if (sheet?.kind === 'add') { title = 'Add player'; content = <AddPlayerSheet suggestion={sheet.suggestion} />; }
  else if (sheet?.kind === 'new') { title = 'New session'; content = <Suspense fallback={<RowsSkeleton rows={3} />}><SessionForm creating created={openCreated} /></Suspense>; }
  else if (sheet?.kind === 'settings') { title = 'Session settings'; content = <Suspense fallback={<RowsSkeleton rows={3} />}><SessionForm creating={false} created={boundUpdate} /></Suspense>; }
  else if (sheet?.kind === 'menu') { title = 'Session menu'; content = <Suspense fallback={<RowsSkeleton rows={3} />}><MenuSheet /></Suspense>; }
  else if (sheet?.kind === 'close') { title = 'Close session'; content = <Suspense fallback={<RowsSkeleton rows={3} />}><CloseSheet /></Suspense>; }
  else if (sheet?.kind === 'reopen') { title = 'Reopen session'; content = <Suspense fallback={<RowsSkeleton rows={2} />}><ReopenSheet /></Suspense>; }
  else if (sheet?.kind === 'timing') { title = 'Correct times'; content = <Suspense fallback={<RowsSkeleton rows={3} />}><TimingSheet /></Suspense>; }
  else if (sheet?.kind === 'share') { title = 'Share session'; content = <Suspense fallback={<RowsSkeleton rows={2} />}><ShareSheet /></Suspense>; }
  else if (sheet?.kind === 'correction') { title = 'Edit entry'; content = <CorrectionSheet entryId={sheet.entry!} />; }
  else if (sheet?.kind === 'restore-entry') { title = 'Deleted entry'; content = <RestoreEntrySheet entryId={sheet.entry!} />; }
  else if (sheet?.kind === 'signout') { title = 'Sign out'; content = <SignoutSheet banker={banker!} busy={loggingOut} signOut={signOut} />; }
  const handleInlineFormStatus = useCallback((next: SessionFormStatus) => {
    setInlineFormStatus(next);
    if (next.busy || next.phase === 'recovery') setInlineFormActive(true);
  }, []);
  const confirmedEmptyHistory = !viewerToken && !!banker && !sessionId && !state && !sessionError && !sessionsLoadError && sessionsResolved && !hasDeletedSessions;
  const mountFirstTable = confirmedEmptyHistory && workState === 'ready' && pending.length === 0 && recoveredCount === 0 && (submittedForms.length === 0 || inlineFormActive) && sheet?.kind !== 'new';
  mountFirstTableRef.current = mountFirstTable;
  const firstTableVisible = mountFirstTable && screen === 'workspace';
  useEffect(() => {
    if (!mountFirstTable) {
      setInlineFormStatus(initialInlineFormStatus);
      setInlineFormActive(false);
    }
  }, [mountFirstTable]);
  useEffect(() => {
    if (inlineFormActive && inlineFormStatus.phase === 'editing' && !inlineFormStatus.busy && submittedForms.length === 0) {
      setInlineFormActive(false);
    }
  }, [inlineFormActive, inlineFormStatus.phase, inlineFormStatus.busy, submittedForms.length]);
  const tableLoading = sessionId
    ? (state?.session.id !== sessionId && !sessionError)
    : (!sessionsLoadError && (!sessionsResolved || (!hasDeletedSessions && workState === 'loading')));
  const transaction = state?.session.id === sessionId && state.session.status === 'open' ? state.players.length ? { label: 'Buy-in', kind: 'choose-player' } as const : { label: 'Add player', kind: 'add' } as const : { label: 'New session', kind: 'new' } as const;
  const navigationAction = tableLoading
    ? null
    : firstTableVisible
      ? (inlineFormStatus.phase === 'editing' || inlineFormStatus.phase === 'restoring'
        ? {
            label: 'Create session' as const,
            disabled: !inlineFormStatus.canSubmit || formBusy || undoBusy || loggingOut || !!sheet || childDialog,
            run: () => {
              if (screen !== 'workspace' || !mountFirstTableRef.current || !inlineFormStatus.canSubmit || formBusy || undoBusy || loggingOut || sheet || childDialog) return;
              inlineFormRef.current?.requestSubmit();
            },
          }
        : null)
      : {
          label: transaction.label,
          disabled: formBusy || undoBusy || loggingOut,
          run: () => {
            showTab('workspace');
            if (!(transaction.kind === 'new' && mountFirstTableRef.current)) boundOpen({ kind: transaction.kind });
          },
        };
  const moneySheet = ['money', 'cash_out', 'payment_in', 'payment_out', 'expense', 'photo_cash_out'].includes(sheet?.kind ?? '');
  useEffect(() => {
    if (viewerToken || !banker || !client || authPending || !authVerified || accountChanged || loggingOut || !online) return;
    let active = true;
    const controller = new AbortController();
    void client.api<ChatStatus>('/api/chat/status', 'GET', undefined, controller.signal).then(result => {
      if (!active || !client.isCurrent()) return;
      setAskStatus(result);
      const allowed = Boolean(result.enabled && result.allowed);
      saveAskAllowed(banker.id, allowed);
      setAskAllowed(allowed);
      if (allowed && initialAskRoute.current) {
        initialAskRoute.current = false;
        setVisitedAsk(true);
        setScreen('ask');
      } else if (!allowed) {
        clearAskHistory(banker.id);
        setVisitedAsk(false);
        setScreen(currentScreen => currentScreen === 'ask' ? 'workspace' : currentScreen);
        if (initialAskRoute.current || /^\/ask\/?$/.test(location.pathname)) {
          initialAskRoute.current = false;
          history.replaceState(null, '', chosen.current ? `/?session=${encodeURIComponent(chosen.current)}` : '/');
        }
      }
    }).catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [banker, client, authPending, authVerified, accountChanged, loggingOut, online, askStatusRound]);
  useEffect(() => {
    if (viewerToken || !banker || !client || !askAllowed || authPending || !authVerified || accountChanged || loggingOut || !online) return;
    if (peekAskHistory(banker.id) !== undefined) return;
    void prefetchAskHistory(client).catch(() => {});
  }, [banker, client, askAllowed, authPending, authVerified, accountChanged, loggingOut, online]);
  const handleAskDataChanged = useCallback((outcome: ProposalMutationOutcome) => {
    if (!banker || !client || !client.isCurrent()) return;
    const generation = epoch.current;
    window.dispatchEvent(new Event('pb-roster'));
    window.dispatchEvent(new Event('pb-sessions'));
    window.dispatchEvent(new Event('pb-session-stale'));
    void prefetchBankerCaches(banker.id, client, { force: true });
    const activeId = chosen.current;
    const touchedIds = new Set(outcome.touchedSessions.map(s => s.id));
    if (activeId && touchedIds.has(activeId)) {
      void client.api<SessionState>(`/api/sessions/${activeId}`).then(fresh => {
        if (epoch.current === generation && client.isCurrent()) update(fresh);
      }).catch(async problem => {
        if (epoch.current !== generation || !client.isCurrent()) return;
        if ((problem as { status?: number })?.status === 404) {
          evictSessionFromCache(banker.id, activeId);
          void deleteSnapshot(banker.id, activeId).catch(() => {});
          const refreshed = await refreshSessions(banker);
          if (epoch.current !== generation || refreshed.aborted) return;
          const remaining = refreshed.sessions.find(row => row.id !== activeId)?.id ?? null;
          setSessionId(remaining); chosen.current = remaining;
          if (!remaining) {
            setState(null); current.current = null;
            setSessionsResolved(refreshed.confirmed); setHasDeletedSessions(refreshed.confirmed ? refreshed.hasDeleted : false);
          }
          try {
            if (remaining) localStorage.setItem(`pb-session-${banker.id}`, remaining);
            else localStorage.removeItem(`pb-session-${banker.id}`);
          } catch {}
        }
      });
    } else if (!activeId && outcome.createdSessionId) {
      const nextId = outcome.createdSessionId;
      chosen.current = nextId; setSessionId(nextId); setSessionsResolved(true); setHasDeletedSessions(false);
      try { localStorage.setItem(`pb-session-${banker.id}`, nextId); } catch {}
      void client.api<SessionState>(`/api/sessions/${nextId}`).then(fresh => {
        if (epoch.current === generation && client.isCurrent()) update(fresh);
      }).catch(() => {});
    } else if (!activeId) {
      setSelectionRound(value => value + 1);
    }
  }, [banker, client, update, refreshSessions]);
  const refreshAskStatus = useCallback(() => setAskStatusRound(value => value + 1), []);
  const updateBanner = pwa.waiting ? <div className="update-banner" role="status"><div className="update-banner-row"><span>Update ready</span><button type="button" data-testid="update-reload" disabled={pending.length > 0 || formBusy || undoBusy || askBusy || loggingOut} onClick={() => { setUpdateError(''); void pwa.activate().catch(problem => setUpdateError(problem instanceof Error ? problem.message : 'Could not reload update')); }}>Reload</button></div><ErrorText text={updateError} /></div> : null;
  const syncNotice = !viewerToken && online && state
    ? (serverSyncError || (serverStalled ? 'Could not reach the server yet. Showing saved numbers, not yet refreshed.' : ''))
    : '';
  const shellStatus = useHoldOutsidePress('shell', { online, updateBanner: !sheet && !childDialog ? updateBanner : null, updateError: pwa.waiting && !sheet && !childDialog ? updateError : '', syncNotice });
  const visibleSubmittedForms = submittedForms.filter(form => !isDraftSubmissionInFlight(form.key));
  const workspaceStatus = useHoldOutsidePress('workspace', { error, submittedForms: visibleSubmittedForms, submittedFormError });
  const authStatus = useHoldOutsidePress('auth', { updateBanner, error });
  const hasSessionPending = pending.some(item => item.session_id === sessionId && item.status !== 'rejected');
  const sessionOrRejectedPending = pending.filter(item => item.session_id === sessionId || item.status === 'rejected');
  const now = Date.now();
  let nextPendingReveal = Infinity;
  const visiblePending = sessionOrRejectedPending.filter(item => {
    const delay = pendingNoticeDelay(item, online, enqueuedAt.get(item.op_id), now);
    if (delay > 0) {
      if (delay < nextPendingReveal) nextPendingReveal = delay;
      return false;
    }
    return true;
  });
  useEffect(() => {
    if (!Number.isFinite(nextPendingReveal)) return;
    const timer = window.setTimeout(() => { setPendingRevealTick(value => value + 1); }, nextPendingReveal);
    return () => window.clearTimeout(timer);
  }, [nextPendingReveal, pendingRevealTick]);
  useEffect(() => {
    let shouldNotify = false;
    for (const item of visiblePending) {
      if (item.session_id !== sessionId || item.status === 'rejected') continue;
      const submitted = enqueuedAt.get(item.op_id);
      if (!submitted || announcedPendingRef.current.has(item.op_id)) continue;
      announcedPendingRef.current.add(item.op_id);
      if (submitted.at > 0) shouldNotify = true;
    }
    if (shouldNotify) notify('Not saved yet');
  }, [visiblePending, sessionId, notify]);
  const submittedFormLabels: Record<string, string> = { 'new-session': 'New session', settings: 'Session settings', reopen: 'Reopen session', timing: 'Correct times', correction: 'Entry correction', 'add-player': 'Add player', rename: 'Rename player' };
  const pendingVoidsRef = useRef<{ key: string; set: ReadonlySet<string> }>({ key: '', set: EMPTY_VOID_SET });
  const pendingVoids = useMemo(() => {
    if (!pending.length || !sessionId) {
      if (pendingVoidsRef.current.key !== '') pendingVoidsRef.current = { key: '', set: EMPTY_VOID_SET };
      return EMPTY_VOID_SET;
    }
    const ids: string[] = [];
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i]!;
      if (item.session_id !== sessionId) continue;
      const match = /\/entries\/([^/]+)\/void$/.exec(item.path);
      if (match) ids.push(match[1]!);
    }
    if (!ids.length) {
      if (pendingVoidsRef.current.key !== '') pendingVoidsRef.current = { key: '', set: EMPTY_VOID_SET };
      return EMPTY_VOID_SET;
    }
    ids.sort();
    const key = ids.join('\0');
    if (pendingVoidsRef.current.key === key) return pendingVoidsRef.current.set;
    const next = new Set(ids);
    pendingVoidsRef.current = { key, set: next };
    return next;
  }, [pending, sessionId]);
  const actionsProvider = useMemo(() => ({
    banker: viewerToken ? null : banker,
    client,
    open: boundOpen,
    openSessions: boundOpenSessions,
    update: boundUpdate,
    notify: boundNotify,
    mutate: boundMutate,
    offerUndo: boundOfferUndo,
    choose: boundChoose,
    recoverFocus: boundRecoverFocus,
    setFormBusy,
    isCurrent: guarded,
  }), [banker, viewerToken, client, boundOpen, boundOpenSessions, boundUpdate, boundNotify, boundMutate, boundOfferUndo, boundChoose, boundRecoverFocus, setFormBusy, guarded]);
  const provider = useMemo(() => ({ ...actionsProvider, state, online, pending, updateBanner, formBusy: formBusy || undoBusy || loggingOut }), [actionsProvider, state, online, pending, updateBanner, formBusy, undoBusy, loggingOut]);
  useShellClearance(backgroundRef, !!banker && !viewerToken && !booting && !accountChanged && recovery?.kind !== 'unresolved', !!notice, !!sheet || childDialog, `${screen}/${sessionId}`, `${shellStatus.online ? 1 : 0}/${shellStatus.updateBanner ? 1 : 0}/${shellStatus.updateError}/${shellStatus.syncNotice}`);
  if (booting) {
    let known = false;
    try { known = !!localStorage.getItem('pb-banker'); } catch {}
    return known ? <div className="app-shell banker-shell"><div className="workspace-status" data-status-surface="workspace"><DraftSaveStatus surface="workspace" /></div><main className="workspace"><TableSkeleton /></main><div className="bottom-navigation navigation-placeholder" aria-hidden="true" /></div> : <main className="auth" aria-busy="true"><DraftSaveStatus surface="auth" /></main>;
  }
  if (accountChanged) return <main className="auth auth-guard"><DraftSaveStatus surface="auth" /><AuthBrand /><header className="auth-intro"><h1>Account changed</h1><p className="auth-lede">Reload account state to continue. Saved drafts and entries stay with their account.</p></header><ErrorText text={error} /><button className="primary wide" disabled={reloadingAccount} onClick={() => { void reloadAccount(); }}>{reloadingAccount ? 'Reloading…' : 'Reload account state'}</button></main>;
  if (recovery?.kind === 'unresolved' && !viewerToken) return <main className="auth auth-guard"><AuthBrand /><header className="auth-intro"><h1>Restore your recovery codes</h1><p className="auth-lede">Could not check this device for {recovery.banker.username}'s unacknowledged recovery codes. Retry before opening the table.</p></header><ErrorText text={recovery.error} /><ErrorText text={error} /><button className="primary wide" disabled={reloadingAccount} onClick={() => { void reloadAccount(); }}>{reloadingAccount ? 'Restoring…' : 'Retry restoring recovery codes'}</button></main>;
  if (!banker && !viewerToken) return <div className="auth-page"><div className="auth-status" data-status-surface="auth">{authStatus.updateBanner}</div><Suspense fallback={<main className="auth" aria-busy="true" />}><Auth signedIn={(account, bootstrap) => { const generation = epoch.current; void restoreAccount(account, () => epoch.current === generation, bootstrap, { verified: true }); }} pendingCodes={recovery?.kind === 'codes' ? recovery.value : undefined} pendingCursor={recovery?.kind === 'codes' ? recovery.cursor : undefined} codesVisible={setAuthCodesVisible} busyChanged={setFormBusy} initialSession={initialSession.current} externalError={authStatus.error} status={!authCodesVisible && recovery?.kind !== 'codes' ? <div className="auth-draft-status" data-status-surface="auth"><DraftSaveStatus surface="auth" /></div> : undefined} /></Suspense></div>;
  const viewerStatusText = viewerSyncError || (viewerStalled ? 'Could not reach the server yet. Showing the last saved update.' : '');
  return <ClientActionsContext.Provider value={actionsProvider}><ClientOnlineContext.Provider value={online}><ClientPendingVoidsContext.Provider value={pendingVoids}><ClientContext.Provider value={provider}><div className={`app-shell${!viewerToken ? ' banker-shell' : ''}`}><div className="app-background" ref={backgroundRef}>
    {!viewerToken && <header className="app-bar">
      <a className="wordmark" href="/" onClick={event => { event.preventDefault(); showTab('workspace'); }}>Poker banker</a>
      <TableNavigation current={screen} workspace={() => showTab('workspace')} sessions={() => showTab('sessions')} ask={askAllowed ? () => showTab('ask') : undefined} players={() => showTab('players')} action={navigationAction} />
    </header>}
    <div className="shell-status" data-status-surface="shell">
      {shellStatus.updateBanner}
      {!shellStatus.online && <p className="offline-banner" role="status">{viewerToken ? (state ? 'Offline. Showing the last saved update.' : 'Offline. Reconnect to load this session.') : 'Offline. Saved totals are read only. New entries wait to sync.'}</p>}
      {shellStatus.online && shellStatus.syncNotice && <p className="sync-banner" data-testid="saved-not-refreshed" role="status">{shellStatus.syncNotice}</p>}
    </div>
    {!viewerToken && <div className="workspace-status" data-status-surface="workspace">
      {!sheet && !childDialog && <DraftSaveStatus surface="workspace" />}
      <ErrorText text={workspaceStatus.error} />
      {workspaceStatus.submittedForms.length > 0 && <StatusPanel tone="warning" title="Unconfirmed forms" ariaLabel="Unconfirmed forms" className="outbox" summary="These forms may already have been saved. Check their saved results before starting another copy.">
        <ul className="status-list">{workspaceStatus.submittedForms.map(form => <li key={form.key} className="status-item"><div className="status-actions"><button type="button" disabled={checkingForm || formBusy || undoBusy} onClick={() => { void checkSubmittedForm(form); }}>Check saved form: {submittedFormLabels[form.form] ?? 'Saved form'}</button></div></li>)}</ul>
        <ErrorText text={workspaceStatus.submittedFormError} />
      </StatusPanel>}
    </div>}
    {!viewerToken && notice && <div ref={noticeElement} className="notice" role="status" onPointerEnter={event => { if (event.pointerType === 'mouse') setNoticeHovered(true); }} onPointerLeave={() => setNoticeHovered(false)} onPointerDown={() => setNoticePressed(true)} onFocus={() => setNoticeFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setNoticeFocused(false); }} data-testid={notice.startsWith('Saved ') ? 'saved-confirmation' : 'save-status'}>{noticeSplit ? <><span className="notice-visual" aria-hidden="true"><span className="notice-text"><span className="notice-label">{noticeParts[0]}</span><span className="notice-sep"> · </span><span className="notice-tail">{noticeParts[2]}</span><span className="notice-sep"> · </span><span className="notice-name">{noticeParts[1]}</span></span></span><span className="sr-only">{notice}</span></> : <span className="notice-text">{notice}</span>}{undoSave && undoSave.sessionId === sessionId && state?.session.status === 'open' && <button type="button" disabled={undoBusy || formBusy || !online || hasSessionPending} onClick={() => { void undoConfirmedSave(); }}>{undoBusy ? 'Undoing…' : 'Undo'}</button>}{restoreUndo && restoreUndo.bankerId === banker?.id && (restoreUndo.sessionId === null || restoreUndo.sessionId === sessionId) && <button type="button" disabled={undoBusy || formBusy || !online || hasSessionPending} onClick={() => { void undoRestore(); }}>{undoBusy ? 'Undoing…' : 'Undo'}</button>}{noticeTiming && state?.session.status === 'open' && <button type="button" disabled={formBusy || undoBusy || loggingOut} onClick={() => boundOpen({ kind: 'timing' })}>Correct times</button>}</div>}
    {viewerToken ? <main className="workspace viewer">
      {state && <p className="viewer-label" data-testid="viewer-label">View only · {lastUpdated ? `${!viewerRefreshed ? 'saved ' : ''}${new Date(lastUpdated).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${!viewerRefreshed ? ' · not yet refreshed' : ''}` : 'offline'}</p>}
      {state && online && viewerStatusText && <p className="viewer-sync-error" role="status"><StatusText tone="warning">{viewerStatusText}</StatusText></p>}
      {state ? <SessionView state={state} viewer /> : !error && <TableSkeleton />}
      {!state && viewerRevoked && <div className="viewer-state">
        <p className="viewer-brand" aria-hidden="true"><PBChip /><span>Poker Banker</span></p>
        <div className="viewer-message" role="alert">
          <h1>This viewer link isn’t available</h1>
          <p className="sheet-copy">Ask the banker for a current link.</p>
        </div>
      </div>}
      {!state && !viewerRevoked && error && <div className="viewer-state">
        <p className="viewer-brand" aria-hidden="true"><PBChip /><span>Poker Banker</span></p>
        <div className="viewer-message" role="alert">
          <h1>Unable to load this session</h1>
          <p className="sheet-copy">{error === 'Unable to load this session. Reconnect to try again.' ? 'Reconnect to try again.' : error}</p>
        </div>
        <div className="viewer-state-actions">
          <button type="button" className="primary" onClick={() => sessionRetry.current?.()}>Retry</button>
        </div>
      </div>}
    </main> : <>
      <Activity mode={screen === 'workspace' ? 'visible' : 'hidden'}>
        <main className="workspace">{state ? <SessionView state={state} tableVisible={screen === 'workspace'} /> : sessionId && sessionError ? <StatusPanel tone={!online && sessionErrorKind !== 'not_found' ? 'warning' : 'danger'} heading="h1" title={!online && sessionErrorKind !== 'not_found' ? 'No saved copy on this device' : sessionErrorKind === 'not_found' ? 'Session unavailable' : 'Unable to load this session'} summary={!online && sessionErrorKind !== 'not_found' ? 'This session is not stored on this device. Reconnect to load it, or open Sessions to view games saved on this device.' : undefined} role={!online && sessionErrorKind !== 'not_found' ? 'status' : undefined} className="workspace-load-status">{(online || sessionErrorKind === 'not_found') && <ErrorText text={sessionError} />}<div className="status-actions">{sessionErrorKind !== 'not_found' && <button type="button" onClick={() => sessionRetry.current?.()}>Retry</button>}<button type="button" onClick={boundOpenSessions}>Open sessions</button></div></StatusPanel> : !sessionId && sessionsLoadError ? <StatusPanel tone={!online ? 'warning' : 'danger'} heading="h1" title={!online ? 'No saved copy on this device' : 'Unable to load sessions'} summary={!online ? 'Offline. No saved sessions are stored on this device yet. Reconnect to load your sessions.' : undefined} role={!online ? 'status' : undefined} className="workspace-load-status">{online && <ErrorText text={sessionsLoadError} />}<div className="status-actions"><button type="button" onClick={() => { setSessionsLoadError(''); setSelectionRound(value => value + 1); }}>Retry</button><button type="button" onClick={boundOpenSessions}>Open sessions</button></div></StatusPanel> : mountFirstTable ? <section className="first-table" data-testid="first-table" aria-label="Start a game"><div className="first-table-brand"><PBChip /><span>Poker Banker</span></div><header className="first-table-header"><h1>Start a game</h1><p className="hint">Name the session, then tap Create session.</p></header><SessionFormBody creating layout="inline" formRef={inlineFormRef} showSubmit={false} headingLevel="h2" rosterHint="You can seat players now or when they arrive." onStatusChange={handleInlineFormStatus} created={openCreated} /></section> : !sessionId && sessionsResolved && (hasDeletedSessions || workState !== 'loading') ? <div className="welcome"><h1>No active sessions</h1><p className="hint">Start one with New session.</p><Suspense fallback={null}><DeletedSessions choose={boundChoose} attempt={selectionRound} /></Suspense></div> : <TableSkeleton />}{visiblePending.length > 0 && <StatusPanel tone="warning" title="Not saved yet" ariaLabel="Unsent entries" className="outbox" summary="These entries are awaiting confirmation. A lost reply can mean an entry is already saved and included in totals. Check its saved result before entering it again."><ul className="status-list">{visiblePending.map(item => {
          const otherSession = item.status === 'rejected' && item.session_id !== sessionId;
          const detail = item.status === 'rejected'
            ? (otherSession ? `${item.error ? /[.!?]$/.test(item.error.trim()) ? item.error.trim() : `${item.error.trim()}.` : ''} This entry belongs to another or deleted session. Restore that session to retry it, or discard it.` : item.error)
            : outboxUncertain(item) ? 'Save not confirmed. This entry may already exist on the server.' : 'Not saved yet';
          return <li key={item.op_id} data-testid={`pending-${item.op_id}`} className="status-item"><div className="status-item-copy"><strong>{item.label}</strong><StatusText tone={item.status === 'rejected' ? 'danger' : 'warning'}>{detail}</StatusText></div><div className="status-actions">{(item.status === 'rejected' || outboxUncertain(item)) && <button type="button" disabled={item.status === 'sending'} onClick={() => { setOutboxError(''); void retryItem(item.op_id).catch(problem => setOutboxError(problem instanceof Error ? problem.message : 'Could not retry this entry')); }}>{outboxUncertain(item) ? 'Check saved entry' : 'Retry'}</button>}{otherSession && <button type="button" onClick={boundOpenSessions}>Open sessions</button>}<button type="button" className="danger" disabled={item.status === 'sending'} onClick={() => { setOutboxError(''); const accepted = outboxUncertain(item) && window.confirm('This entry may already exist on the server. Discarding it does not undo a saved entry. Re-entering it may record it twice. Discard anyway?'); if (!outboxUncertain(item) || accepted) void discardItem(item.op_id, accepted).catch(problem => setOutboxError(problem instanceof Error ? problem.message : 'Could not discard this entry')); }}>Discard</button></div></li>;
        })}</ul><ErrorText text={outboxError} /></StatusPanel>}</main>
      </Activity>
      {visitedSessions && <Activity mode={screen === 'sessions' ? 'visible' : 'hidden'}>
        <main className="workspace"><SessionsScreen choose={boundChoose} onBack={() => showTab(sessionsReturn)} backLabel={sessionsReturn === 'players' ? 'Back to players' : sessionsReturn === 'ask' ? 'Back to ask' : 'Back to table'} showNew={tableLoading || transaction.kind !== 'new'} /></main>
      </Activity>}
      {visitedAsk && askAllowed && <Activity mode={screen === 'ask' ? 'visible' : 'hidden'}>
        <main className="workspace"><AskScreen status={askStatus} authPending={authPending} active={screen === 'ask'} onRefreshStatus={refreshAskStatus} onBusyChange={setAskBusy} onDataChanged={handleAskDataChanged} dialogChange={dialogChange} /></main>
      </Activity>}
      {visitedPlayers && <Activity mode={screen === 'players' ? 'visible' : 'hidden'}>
        <main className="workspace"><Suspense fallback={<RowsSkeleton />}><PlayersScreen key={formsRevision} chooseSession={boundChoose} dialogChange={dialogChange} /></Suspense><section className="account-section" aria-label="Account"><span className="account-name"><span className="account-label">Signed in as</span> <strong>{banker?.username}</strong></span><button type="button" className="text-button" onClick={() => setSheet({ kind: 'signout' })}>Sign out</button></section></main>
      </Activity>}
    </>}
    </div>
    {!viewerToken && sheet && content && (moneySheet ? content : <Sheet key={`${sheet.kind}/${sheet.player ?? ''}/${sheet.entry ?? ''}`} title={title} close={() => setSheet(null)}>{content}</Sheet>)}
  </div></ClientContext.Provider></ClientPendingVoidsContext.Provider></ClientOnlineContext.Provider></ClientActionsContext.Provider>;
}
function SignoutSheet({ banker, busy, signOut }: { banker: Banker; busy: boolean; signOut: (consent?: BankerWork) => Promise<void> }) {
  const [work, setWork] = useState<BankerWork | null>(() => peekBankerWork(banker.id));
  const [discard, setDiscard] = useState<BankerWork | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true, revision = 0;
    const refresh = () => {
      const reading = ++revision;
      void readBankerWork(banker.id).then(next => {
        if (!active || reading !== revision) return;
        setWork(next); setDiscard(previous => previous?.fingerprint === next.fingerprint ? previous : null); setError('');
      }).catch(problem => { if (active && reading === revision) { setWork(null); setDiscard(null); setError(problem instanceof Error ? problem.message : 'Could not check local work'); } });
    };
    // Reconcile the synchronous mirror fingerprint against IndexedDB in the background so out-of-band local writes still match consent without flashing a loading state.
    refresh();
    window.addEventListener('pb-draft', refresh); window.addEventListener('pb-outbox', refresh); window.addEventListener('storage', refresh);
    const timer = window.setInterval(refresh, 500);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('pb-draft', refresh); window.removeEventListener('pb-outbox', refresh); window.removeEventListener('storage', refresh); };
  }, [banker.id]);
  return <div className="sheet-form"><div className="form-body signout-body"><p className="signout-copy">Signing out clears this account's local drafts and offline snapshots on this device.</p>{work === null && !error && <StatusText role="status">Checking this device for unsent work…</StatusText>}{work?.hasUnsent && <div className="signout-warning"><p className="warning-text">You have unsent work. Some entries or forms may already exist on the server. Discarding local work will not undo saved entries. Check saved results first, or explicitly discard it.</p><label className="check"><input type="checkbox" checked={discard !== null} onChange={event => setDiscard(event.target.checked ? work : null)} />Discard unsent entries and drafts</label></div>}<ErrorText text={error} /></div><footer className="form-actions"><button type="button" className="primary wide" disabled={busy || work === null || (work.hasUnsent && discard === null)} onClick={() => { void signOut(discard ?? undefined); }}>{busy ? 'Signing out…' : 'Confirm sign out'}</button></footer></div>;
}
