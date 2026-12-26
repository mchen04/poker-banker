import { useEffect, useRef, useState } from 'react';
import {
  beginReadCacheFetch, byNewestSession, commitReadCacheFetch, listDeletedSessions, listSnapshots,
  normalizeSessionSummary, OPEN_SESSIONS_CACHE_KEY, peekReadCache, peekSnapshots, SESSIONS_CACHE_KEY,
  type CachedSessionsPage, type DeletedSession,
} from '../data';
import type { SessionState } from '../../domain/session';
import { ErrorText, sessionLabel, useClient, useFocusRefresh, useFormBusy } from './common';
import { clearDirectOpId, directFailureMessage, directOpId, RecoveryDisclosure } from './Destructive';
import { ChevronLeftIcon, ChevronRightIcon, EmptyState, FlatList, FlatRow, PlusIcon, ReadingSection, ReadingSurface, RowsSkeleton, SearchIcon, StatusText } from './ui';

export type SessionSummary = { id: string; name: string; played_on: string; currency: string; status: string; revision: string };

const byNewest = byNewestSession;

function sessionDate(playedOn: string) {
  return new Date(`${playedOn}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function monthHeading(month: string) {
  return new Date(`${month}-01T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

export function DeletedSessions({ choose, attempt = 0 }: { choose: (id: string | null, notice?: string) => void; attempt?: number }) {
  const { banker, client, online, update, recoverFocus } = useClient();
  const [deleted, setDeleted] = useState<DeletedSession[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const moreController = useRef<AbortController | null>(null);
  const deletedGeneration = useRef(0);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState('');
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useFormBusy(restoring !== null);

  // React <Activity> keeps the <details> node alive across hides and detaches refs before
  // cleanup runs, so reset open state when the view becomes visible again.
  useEffect(() => {
    if (detailsRef.current) detailsRef.current.open = false;
  }, []);

  useEffect(() => {
    let active = true;
    moreController.current?.abort();
    moreController.current = null;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setRestoring(null);
    if (!online || !client) return () => { active = false; };
    const generation = ++deletedGeneration.current;
    const controller = new AbortController();
    setError('');
    void listDeletedSessions(client, undefined, controller.signal).then(result => {
      if (active && client.isCurrent() && generation === deletedGeneration.current) {
        setDeleted(result.sessions);
        setNext(result.next);
      }
    }).catch(() => {});
    return () => {
      active = false;
      controller.abort();
      moreController.current?.abort();
      moreController.current = null;
      loadingMoreRef.current = false;
    };
  }, [online, client, attempt]);

  async function more() {
    if (!client || !next || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const generation = deletedGeneration.current;
    const controller = new AbortController();
    moreController.current?.abort();
    moreController.current = controller;
    setLoadingMore(true); setError('');
    try {
      const result = await listDeletedSessions(client, next, controller.signal);
      if (!client.isCurrent() || generation !== deletedGeneration.current) return;
      setDeleted(current => {
        const seen = new Set(current.map(item => item.id));
        return [...current, ...result.sessions.filter(item => !seen.has(item.id))];
      });
      setNext(result.next);
    } catch (problem) {
      if (client.isCurrent() && generation === deletedGeneration.current && !controller.signal.aborted) {
        setError(problem instanceof Error ? problem.message : 'Could not load deleted sessions');
      }
    } finally {
      if (moreController.current === controller) moreController.current = null;
      loadingMoreRef.current = false;
      if (client.isCurrent()) setLoadingMore(false);
    }
  }

  async function restore(session: DeletedSession) {
    if (restoring || !online) return;
    const scope = `${banker?.id ?? ''}:restore-session:${session.id}:${session.deleted_at}:${session.revision}`;
    const opId = directOpId(scope);
    deletedGeneration.current++;
    moreController.current?.abort();
    moreController.current = null;
    setRestoring(session.id); setError('');
    try {
      const result = await client!.api<SessionState>(`/api/sessions/${session.id}/restore`, 'POST', { op_id: opId });
      clearDirectOpId(scope);
      if (!client!.isCurrent()) return;
      setDeleted(current => current.filter(item => item.id !== session.id));
      update(result);
      choose(session.id, `Restored ${session.name}`);
      recoverFocus?.({
        selectors: ['button[aria-label="Switch session"]', 'main'],
        waitSession: session.id,
        waitScreen: 'workspace',
        fromSelector: '[data-testid="sessions-screen"]',
      });
    } catch (problem) {
      clearDirectOpId(scope, problem);
      if (client!.isCurrent()) setError(directFailureMessage(problem, 'Could not confirm restore. Check your sessions or retry.'));
    } finally {
      if (client!.isCurrent()) setRestoring(null);
    }
  }

  return <RecoveryDisclosure
    testId="recently-deleted-sessions"
    detailsRef={detailsRef}
    summary={next ? 'Recently deleted' : `Recently deleted (${deleted.length})`}
    items={deleted.map(session => ({ id: session.id, label: sessionLabel(session), title: session.name, restoreLabel: `Restore ${session.name}` }))}
    restoringId={restoring}
    onRestore={id => { const match = deleted.find(session => session.id === id); if (match) void restore(match); }}
    restoreDisabled={!online}
    disabledReason={!online ? 'Reconnect to restore.' : ''}
    hasMore={!!next}
    loadingMore={loadingMore}
    moreLabel="Load more deleted sessions"
    onMore={() => { void more(); }}
    error={error}
  />;
}

export function SessionsScreen({ choose, onBack, backLabel = 'Back to table', showNew = true }: {
  choose: (id: string | null, notice?: string) => void;
  onBack?: () => void;
  backLabel?: string;
  showNew?: boolean;
}) {
  const { banker, client, open, state, online } = useClient();
  const api = client!.api;
  const bankerId = banker!.id;
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const initialPage = peekReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY);
  const initialOpen = peekReadCache<SessionSummary[]>(bankerId, OPEN_SESSIONS_CACHE_KEY);
  const initialSnapshots = peekSnapshots(bankerId);
  const [sessions, setSessions] = useState<SessionSummary[]>(() => initialPage?.sessions ?? []);
  const [openSessions, setOpenSessions] = useState<SessionSummary[]>(() => initialOpen ?? []);
  const [cache, setCache] = useState<{ bankerId: string; sessions: SessionSummary[] } | null>(() =>
    initialSnapshots !== null
      ? { bankerId, sessions: initialSnapshots.map(value => ({ ...value.session, revision: value.revision })).sort(byNewest) }
      : null,
  );
  const [cacheLoaded, setCacheLoaded] = useState(() => initialSnapshots !== null);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [openLoaded, setOpenLoaded] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [openError, setOpenError] = useState('');
  const [moreError, setMoreError] = useState('');
  const [cacheError, setCacheError] = useState('');
  const [before, setBefore] = useState<string | null>(() => initialPage?.nextKnown ? initialPage.next : null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loadingMoreRef = useRef(false);
  const hasExtraPagesRef = useRef(false);
  const prevSearchRef = useRef(search);
  const sessionGeneration = useRef(0);
  const openGeneration = useRef(0);
  const moreController = useRef<AbortController | null>(null);

  useEffect(() => {
    const refresh = () => setAttempt(value => value + 1);
    window.addEventListener('pb-sessions', refresh);
    return () => window.removeEventListener('pb-sessions', refresh);
  }, []);

  useFocusRefresh(online, () => setAttempt(value => value + 1));

  useEffect(() => {
    const onCache = (event: Event) => {
      const detail = (event as CustomEvent<{ banker?: string; resource?: string; hydrated?: boolean; cleared?: boolean }> | undefined)?.detail;
      if (detail?.banker && detail.banker !== bankerId) return;
      if (detail?.cleared) {
        setSessions([]);
        setOpenSessions([]);
        setBefore(null);
        hasExtraPagesRef.current = false;
        return;
      }
      if (search === '' && (detail?.hydrated || detail?.resource === SESSIONS_CACHE_KEY)) {
        const cached = peekReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY);
        if (cached) {
          setSessions(current => {
            if (!hasExtraPagesRef.current) return cached.sessions;
            const updated = new Map(current.map(item => [item.id, item]));
            for (const item of cached.sessions) {
              const prior = updated.get(item.id);
              if (!prior || BigInt(item.revision) >= BigInt(prior.revision)) updated.set(item.id, item);
            }
            return [...updated.values()].sort(byNewest);
          });
          if (!hasExtraPagesRef.current && cached.nextKnown) setBefore(cached.next);
        }
      }
      if (detail?.hydrated || detail?.resource === OPEN_SESSIONS_CACHE_KEY) {
        const cached = peekReadCache<SessionSummary[]>(bankerId, OPEN_SESSIONS_CACHE_KEY);
        if (cached) setOpenSessions(cached);
      }
    };
    window.addEventListener('pb-cache', onCache);
    return () => window.removeEventListener('pb-cache', onCache);
  }, [bankerId, search]);

  useEffect(() => {
    let active = true;
    const inMemory = peekSnapshots(bankerId);
    if (inMemory !== null) {
      setCache({ bankerId, sessions: inMemory.map(value => ({ ...value.session, revision: value.revision })).sort(byNewest) });
      setCacheLoaded(true);
    } else {
      setCacheLoaded(false);
    }
    setCacheError('');
    void listSnapshots(bankerId).then(saved => {
      if (active && client!.isCurrent()) {
        setCache({ bankerId, sessions: saved.filter(value => !value.session.deleted_at).map(value => ({ ...value.session, revision: value.revision })).sort(byNewest) });
        setCacheLoaded(true);
      }
    }).catch(problem => {
      if (active && client!.isCurrent()) {
        setCacheError(problem instanceof Error ? problem.message : 'Could not read saved sessions');
        setCacheLoaded(true);
      }
    });
    return () => { active = false; };
  }, [bankerId, client, online, attempt]);

  useEffect(() => {
    let active = true;
    moreController.current?.abort();
    moreController.current = null;
    const generation = ++sessionGeneration.current;
    const controller = new AbortController();
    const searchChanged = prevSearchRef.current !== search;
    prevSearchRef.current = search;
    if (searchChanged) {
      hasExtraPagesRef.current = false;
      setHistoryLoaded(false);
      const cached = search === '' ? peekReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY) : undefined;
      setBefore(cached?.nextKnown ? cached.next : null);
    }
    setHistoryError(''); setMoreError('');
    setLoadingMore(false); loadingMoreRef.current = false;
    if (online) {
      const cacheToken = search === '' ? beginReadCacheFetch(bankerId, SESSIONS_CACHE_KEY) : null;
      void api<{ sessions: SessionSummary[]; next: string | null }>(
        `/api/sessions?q=${encodeURIComponent(search)}`, 'GET', undefined, controller.signal,
      ).then(result => {
        if (active && client!.isCurrent() && generation === sessionGeneration.current) {
          let nextSessions = result.sessions.map(normalizeSessionSummary);
          let nextCursor = result.next;
          if (cacheToken) {
            const committed = commitReadCacheFetch(cacheToken, { sessions: nextSessions, next: result.next, nextKnown: true });
            if (!committed) {
              const latest = peekReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY);
              if (latest) { nextSessions = latest.sessions; nextCursor = latest.nextKnown ? latest.next : result.next; }
            }
          }
          hasExtraPagesRef.current = false;
          setSessions(nextSessions);
          setBefore(nextCursor);
          setHistoryLoaded(true);
        }
      }).catch(problem => {
        if (active && client!.isCurrent() && generation === sessionGeneration.current && !controller.signal.aborted) {
          setHistoryError(problem instanceof Error ? problem.message : 'Could not load sessions');
        }
      });
    }
    return () => {
      active = false;
      controller.abort();
      moreController.current?.abort();
      moreController.current = null;
      loadingMoreRef.current = false;
    };
  }, [bankerId, search, online, client, attempt]);

  useEffect(() => {
    let active = true;
    const generation = ++openGeneration.current;
    const controller = new AbortController();
    setOpenError('');
    if (!online) { setOpenLoaded(false); return () => { active = false; controller.abort(); }; }
    const cacheToken = beginReadCacheFetch(bankerId, OPEN_SESSIONS_CACHE_KEY);
    async function loadOpen() {
      let cursor: string | null = null;
      const all: SessionSummary[] = [];
      do {
        const result: { sessions: SessionSummary[]; next: string | null } = await api(
          `/api/sessions?status=open${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`,
          'GET', undefined, controller.signal,
        );
        if (!active || !client!.isCurrent() || generation !== openGeneration.current) return;
        all.push(...result.sessions.map(normalizeSessionSummary));
        cursor = result.next;
      } while (cursor);
      const committed = commitReadCacheFetch(cacheToken, all);
      const latest = !committed ? peekReadCache<SessionSummary[]>(bankerId, OPEN_SESSIONS_CACHE_KEY) : undefined;
      setOpenSessions(latest ?? all);
      setOpenLoaded(true);
    }
    void loadOpen().catch(problem => {
      if (active && client!.isCurrent() && generation === openGeneration.current && !controller.signal.aborted) {
        setOpenError(problem instanceof Error ? problem.message : 'Could not load open sessions');
      }
    });
    return () => { active = false; controller.abort(); };
  }, [bankerId, online, client, attempt]);

  const known = new Map<string, SessionSummary>();
  const cached = (cache?.bankerId === bankerId ? cache.sessions : [])
    .filter(session => !online || (session.status === 'open' ? !openLoaded : !historyLoaded));
  const cachedSearchPool = online && search !== '' && !historyLoaded
    ? (peekReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY)?.sessions ?? [])
    : [];
  for (const session of [
    ...cached,
    ...cachedSearchPool,
    ...(online ? [...sessions, ...openSessions] : []),
    ...(state && !state.session.deleted_at ? [{ ...state.session, revision: state.revision }] : []),
  ]) {
    const prior = known.get(session.id);
    if (!prior || BigInt(session.revision) >= BigInt(prior.revision)) known.set(session.id, session);
  }
  const current = state?.session;
  const choices = [...known.values()].filter(session => session.name.toLowerCase().includes(search.toLowerCase()));
  const pinned = choices
    .filter(session => session.id === current?.id || session.status === 'open')
    .sort((left, right) => Number(right.id === current?.id) - Number(left.id === current?.id) || byNewest(left, right));
  const historical = choices
    .filter(session => !pinned.some(item => item.id === session.id))
    .sort(byNewest);
  const months = [...new Set(historical.map(session => session.played_on.slice(0, 7)))];

  async function more() {
    if (!before || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const generation = sessionGeneration.current;
    const controller = new AbortController();
    moreController.current?.abort();
    moreController.current = controller;
    setLoadingMore(true); setMoreError('');
    try {
      const result = await api<{ sessions: SessionSummary[]; next: string | null }>(
        `/api/sessions?q=${encodeURIComponent(search)}&before=${encodeURIComponent(before)}`,
        'GET', undefined, controller.signal,
      );
      if (!client!.isCurrent() || generation !== sessionGeneration.current) return;
      hasExtraPagesRef.current = true;
      setSessions(current => {
        const seen = new Set(current.map(session => session.id));
        return [...current, ...result.sessions.filter(session => !seen.has(session.id))];
      });
      setBefore(result.next);
    } catch (problem) {
      if (client!.isCurrent() && generation === sessionGeneration.current && !controller.signal.aborted) {
        setMoreError(problem instanceof Error ? problem.message : 'Could not load more sessions');
      }
    } finally {
      if (moreController.current === controller) moreController.current = null;
      loadingMoreRef.current = false;
      if (client!.isCurrent()) setLoadingMore(false);
    }
  }

  function selectSession(id: string | null, notice?: string) {
    setSearch('');
    choose(id, notice);
  }

  function retry() {
    if (moreError && !historyError && !openError && !cacheError) void more();
    else setAttempt(value => value + 1);
  }

  function row(session: SessionSummary) {
    const isCurrent = state?.session.id === session.id;
    return <FlatRow
      key={session.id}
      label={session.name}
      testId={`session-tab-${session.id}`}
      current={isCurrent}
      detail={`${sessionDate(session.played_on)} · ${session.status === 'closed' ? 'Closed' : 'Open'} · ${session.currency}`}
      value={isCurrent ? <strong className="sessions-current">Current</strong> : <ChevronRightIcon />}
      onOpen={() => selectSession(session.id)}
    />;
  }

  const ready = online ? historyLoaded && openLoaded : cacheLoaded;
  const error = historyError || openError || moreError || cacheError;
  const hasQuery = search.length > 0;
  const showSearch = hasQuery || choices.length > 0 || !ready || !!error;

  return <div className="sessions-screen" data-testid="sessions-screen">
    <ReadingSurface>
      <header className="sessions-heading">
        {onBack && <button type="button" className="icon-button" aria-label={backLabel} title={backLabel} onClick={onBack}><ChevronLeftIcon /></button>}
        <h1>Sessions</h1>
        {showNew && <button type="button" className="text-button sessions-new" aria-label="New session" onClick={() => open({ kind: 'new' })}><PlusIcon /><span>New</span></button>}
      </header>
      {showSearch && <label className="sessions-search">
        <span className="sr-only">Search sessions</span>
        <input ref={searchInput} type="search" enterKeyHint="search" placeholder="Search sessions" value={search} onChange={event => setSearch(event.target.value)} />
        <SearchIcon />
      </label>}
      {!online && <StatusText tone="warning" role="status">Offline · saved sessions on this device</StatusText>}
      {error && <div className="sessions-error">
        <ErrorText text={error} />
        <button type="button" className="text-button" onClick={retry}>Retry</button>
      </div>}
      {!ready && !choices.length && !error && (hasQuery ? <StatusText role="status">Searching sessions…</StatusText> : <RowsSkeleton rows={4} />)}
      {pinned.length > 0 && <ReadingSection heading="Current and open sessions" label="Current and open sessions">
        <FlatList>{pinned.map(row)}</FlatList>
      </ReadingSection>}
      {months.map(month => <ReadingSection key={month} heading={monthHeading(month)}>
        <FlatList>{historical.filter(session => session.played_on.startsWith(month)).map(row)}</FlatList>
      </ReadingSection>)}
      {ready && !choices.length && !error && (hasQuery
        ? <div className="sessions-empty"><StatusText role="status">No matching sessions.</StatusText><button type="button" className="text-button" onClick={() => { setSearch(''); searchInput.current?.focus(); }}>Clear search</button></div>
        : !online
          ? <EmptyState title="No saved sessions on this device">Reconnect to load your session history.</EmptyState>
          : <EmptyState title="No sessions yet">Start one with New session.</EmptyState>)}
      {online && before && <button type="button" className="sessions-more" disabled={loadingMore} onClick={() => { void more(); }}>{loadingMore ? 'Loading…' : 'Load more sessions'}</button>}
      <DeletedSessions choose={selectSession} attempt={attempt} />
    </ReadingSurface>
  </div>;
}
