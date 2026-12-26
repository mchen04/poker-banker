import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { playerReport, type ReportGrouping, type ReportFilters } from '../../domain/report';
import {
  beginReadCacheFetch, commitReadCacheFetch, draftKey, isProvenNotApplied, listDeletedPlayers,
  normalizeRosterPlayers, patchPlayersCacheOnDelete, patchPlayersCacheOnRestore, patchRenamedPlayer,
  peekReadCache, playerReportCacheKey, PLAYERS_ROSTER_CACHE_KEY, type CachedRosterPlayer, type DeletedPlayer,
} from '../data';
import { useDebouncedSearch } from '../search';
import { cancelSheetCloseRestore, DraftRecovery, ErrorText, money, resultMoney, Sheet, useClient, useClientActions, useClientOnline, useDraft, useFocusRefresh, useFormBusy, useRevealError } from './common';
import { clearDirectOpId, clearDirectOpPrefix, DestructiveBlocked, DestructiveConfirm, directFailureMessage, directOpId, recoverFocusNow, RecoveryDisclosure, unsettledSumNodes } from './Destructive';
import { PlayerReport, ReportFilterForm, type CurrencyResult, type Outstanding, type PlayerHistory as History } from './PlayerReport';
import { playerLabels } from './Seats';
import { Amount, ChevronRightIcon, EmptyState, FieldGroup, FitText, PlayerAvatar, ReadingField, ReadingSurface, RowsSkeleton, SearchIcon, StatusText } from './ui';

type Roster = CachedRosterPlayer;
const nameKey = (value: string) => value.normalize('NFKC').toLowerCase();
const byNameKey = (left: Roster, right: Roster) => nameKey(left.display_name).localeCompare(nameKey(right.display_name)) || left.id.localeCompare(right.id);
export const PlayersScreen = memo(function PlayersScreen({ chooseSession, dialogChange }: { chooseSession: (id: string) => void; dialogChange: (open: boolean) => void }) {
  const { notify, client, banker, offerUndo } = useClientActions();
  const online = useClientOnline();
  const api = client!.api;
  const bankerId = banker!.id;
  const [refresh, setRefresh] = useState(0);
  const [deleted, setDeleted] = useState<DeletedPlayer[]>([]);
  const [deletedNext, setDeletedNext] = useState<string | null>(null);
  const [loadingMoreDeleted, setLoadingMoreDeleted] = useState(false);
  const loadingMore = useRef(false);
  const moreDeletedController = useRef<AbortController | null>(null);
  const deletedGeneration = useRef(0);
  const [deletedError, setDeletedError] = useState('');
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restoreFocus, setRestoreFocus] = useState<string | null>(null);
  const staleDeletedPlayer = useRef<string | null>(null);
  useFormBusy(restoring !== null);
  useEffect(() => {
    const changed = () => setRefresh(value => value + 1);
    window.addEventListener('pb-roster', changed);
    return () => window.removeEventListener('pb-roster', changed);
  }, []);

  async function restore(player: DeletedPlayer) {
    if (restoring || !online) return;
    deletedGeneration.current++;
    moreDeletedController.current?.abort();
    const opScope = `${banker?.id ?? ''}:player-restore:${player.id}:${player.deleted_at}`;
    const opId = directOpId(opScope);
    setRestoring(player.id); setError('');
    try {
      await api(`/api/players/${player.id}/restore`, 'POST', { op_id: opId });
      clearDirectOpId(opScope);
      patchPlayersCacheOnRestore(bankerId, { id: player.id, display_name: player.display_name });
      setDeleted(current => current.filter(item => item.id !== player.id));
      setRestoreFocus(player.id);
      setRefresh(value => value + 1);
      notify(`Restored ${player.display_name}`);
    } catch (problem) {
      clearDirectOpId(opScope, problem);
      setDeletedError(directFailureMessage(problem, 'Could not confirm player restore. Try Restore again to check or finish.'));
    }
    finally { setRestoring(null); }
  }
  const initialRoster = peekReadCache<Roster[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY);
  const [players, setPlayers] = useState<Roster[]>(() => initialRoster ?? []);
  const [knownPlayers, setKnownPlayers] = useState<Roster[]>(() => initialRoster ?? []);
  const [answeredSearch, setAnsweredSearch] = useState<string | null>(() => initialRoster !== undefined ? '' : null);
  const [loaded, setLoaded] = useState(() => initialRoster !== undefined);
  const [search, setSearch] = useState('');
  const settledSearch = useDebouncedSearch(search);
  const visiblePlayers = useMemo(() => {
    if (online && search === settledSearch && answeredSearch === search) return players;
    const needle = nameKey(search);
    return knownPlayers.filter(player => nameKey(player.display_name).includes(needle));
  }, [online, answeredSearch, players, search, settledSearch, knownPlayers]);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedName, setSelectedName] = useState('');
  const [history, setHistory] = useState<History | null>(null);
  useFocusRefresh(online && !selected, () => setRefresh(value => value + 1));
  useFocusRefresh(online && Boolean(selected), () => setRefresh(value => value + 1));
  const [group, setGroup] = useState<ReportGrouping>('overall');
  const [filters, setFilters] = useState<ReportFilters>({});
  const reportRows = useMemo(() => history ? history.sessions.map(item => ({
    ...item.session,
    result_minor: String(BigInt(item.player.cashed_out_minor) - BigInt(item.player.bought_in_minor)),
    expense_minor: item.player.expense_minor,
    duration_ms: item.player.duration_ms,
    has_entries: item.has_entries,
  })) : null, [history]);
  const report = useMemo(() => reportRows ? playerReport(reportRows, { ...filters, group }) : null, [reportRows, group, filters]);
  const [error, setError] = useState('');
  const [rosterError, setRosterError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const rosterGeneration = useRef(0);
  const historyGeneration = useRef(0);
  const [historyError, setHistoryError] = useState('');
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [dialog, setDialog] = useState<'rename' | 'filter' | 'delete' | null>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<'rename' | null>(null);
  const [returnToSearch, setReturnToSearch] = useState(false);
  async function moreDeleted() {
    if (!client || !deletedNext || loadingMore.current || !online) return;
    loadingMore.current = true;
    const generation = deletedGeneration.current;
    moreDeletedController.current?.abort();
    const controller = new AbortController();
    moreDeletedController.current = controller;
    setLoadingMoreDeleted(true); setDeletedError('');
    try {
      const result = await listDeletedPlayers(client, deletedNext, controller.signal);
      if (!client.isCurrent() || generation !== deletedGeneration.current) return;
      setDeleted(current => { const seen = new Set(current.map(player => player.id)); return [...current, ...result.players.filter(player => !seen.has(player.id))]; });
      setDeletedNext(result.next);
    } catch (problem) {
      if ((problem as { name?: string }).name === 'AbortError') return;
      if (generation === deletedGeneration.current) setDeletedError(problem instanceof Error ? problem.message : 'Could not load deleted players');
    }
    finally {
      if (moreDeletedController.current === controller) moreDeletedController.current = null;
      loadingMore.current = false; setLoadingMoreDeleted(false);
    }
  }
  useEffect(() => {
    if (!restoreFocus || selected) return;
    setRestoreFocus(null);
    recoverFocusNow(
      [`[data-testid="roster-player-${restoreFocus}"]`, '[data-testid="recently-deleted-players"] button.recover-action', '[data-testid="recently-deleted-players"] summary', '.players-search input'],
      { fromSelector: '[data-testid="recently-deleted-players"]' },
    );
  }, [restoreFocus, deleted, selected]);
  useEffect(() => { if (!selected && returnToSearch) { cancelSheetCloseRestore(); searchField.current?.focus(); setReturnToSearch(false); } }, [selected, returnToSearch]);
  useEffect(() => {
    if (dialog === null && selected && returnFocus.current === 'rename') {
      returnFocus.current = null;
      cancelSheetCloseRestore();
      renameButton.current?.focus({ preventScroll: true });
    }
  }, [dialog, selected]);
  function showDialog(next: 'rename' | 'filter' | 'delete' | null) {
    if (next === null && staleDeletedPlayer.current) {
      const goneId = staleDeletedPlayer.current;
      staleDeletedPlayer.current = null;
      returnFocus.current = null;
      patchPlayersCacheOnDelete(bankerId, goneId);
      setDialog(null); dialogChange(false);
      setReturnToSearch(true); setSelected(null); setHistory(null); setError('');
      setKnownPlayers(current => current.filter(item => item.id !== goneId));
      setPlayers(current => current.filter(item => item.id !== goneId));
      setRefresh(value => value + 1);
      return;
    }
    if (next === 'rename') returnFocus.current = 'rename';
    else if (next !== null) returnFocus.current = null;
    if (next !== null) staleDeletedPlayer.current = null;
    setDialog(next);
    dialogChange(next !== null);
  }
  useEffect(() => () => dialogChange(false), [dialogChange]);
  useEffect(() => {
    const syncRosterFromCache = () => {
      const cached = peekReadCache<Roster[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY);
      if (cached === undefined) return;
      setKnownPlayers(cached);
      if (search === '' && settledSearch === '') {
        setPlayers(cached);
        setAnsweredSearch('');
      } else if (answeredSearch === settledSearch) {
        const needle = nameKey(settledSearch);
        setPlayers(cached.filter(player => nameKey(player.display_name).includes(needle)));
      }
      setLoaded(true);
    };
    const syncReportFromCache = () => {
      if (!selected) return;
      const cached = peekReadCache<History>(bankerId, playerReportCacheKey(selected));
      if (cached) {
        setHistory(cached);
        setSelectedName(cached.player.display_name);
        setHistoryError('');
      }
    };
    syncRosterFromCache();
    syncReportFromCache();
    const onCache = (event: Event) => {
      const detail = (event as CustomEvent<{ banker?: string; resource?: string; hydrated?: boolean; cleared?: boolean; deleted?: boolean }> | undefined)?.detail;
      if (detail?.banker && detail.banker !== bankerId) return;
      if (detail?.cleared) {
        setPlayers([]);
        setKnownPlayers([]);
        setAnsweredSearch(null);
        setLoaded(false);
        setHistory(null);
        return;
      }
      if (detail?.hydrated || detail?.resource === PLAYERS_ROSTER_CACHE_KEY) syncRosterFromCache();
      if (selected && (detail?.hydrated || detail?.resource === playerReportCacheKey(selected))) syncReportFromCache();
    };
    window.addEventListener('pb-cache', onCache);
    return () => window.removeEventListener('pb-cache', onCache);
  }, [bankerId, search, settledSearch, answeredSearch, selected]);
  useEffect(() => {
    if (!online) {
      setRosterError('');
      return;
    }
    let active = true;
    const generation = ++rosterGeneration.current;
    const controller = new AbortController();
    const cacheToken = settledSearch === '' ? beginReadCacheFetch(bankerId, PLAYERS_ROSTER_CACHE_KEY) : null;
    setRosterError('');
    void api<{ players: Roster[] }>(
      `/api/players?q=${encodeURIComponent(settledSearch)}`, 'GET', undefined, controller.signal,
    ).then(result => {
      if (!active || !client!.isCurrent() || generation !== rosterGeneration.current) return;
      for (const player of result.players) clearDirectOpPrefix(`${bankerId}:player-restore:${player.id}:`);
      let resolved = result.players;
      if (cacheToken) {
        const clean = normalizeRosterPlayers(result.players);
        const committed = commitReadCacheFetch(cacheToken, clean);
        resolved = committed ? clean : (peekReadCache<Roster[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY) ?? clean);
      }
      setPlayers(resolved);
      setAnsweredSearch(settledSearch);
      setKnownPlayers(current => {
        if (!settledSearch) return resolved;
        return [...new Map([...current, ...resolved].map(player => [player.id, player])).values()].sort(byNameKey);
      });
      setLoaded(true);
    }).catch(problem => {
      if (!active || !client!.isCurrent() || generation !== rosterGeneration.current || controller.signal.aborted) return;
      setRosterError(problem instanceof Error ? problem.message : 'Could not load players');
    });
    return () => { active = false; controller.abort(); };
  }, [api, bankerId, client, online, settledSearch, refresh, attempt]);
  useEffect(() => {
    let active = true;
    if (!online) return;
    const generation = ++deletedGeneration.current;
    moreDeletedController.current?.abort();
    setDeletedError('');
    const previous = deletedNext;
    setDeletedNext(null);
    void listDeletedPlayers(client!).then(result => { if (active && generation === deletedGeneration.current) { setDeleted(result.players); setDeletedNext(result.next); } }).catch(problem => { if (active && generation === deletedGeneration.current) { setDeletedNext(previous); setDeletedError(problem instanceof Error ? problem.message : 'Could not load deleted players'); } });
    return () => { active = false; moreDeletedController.current?.abort(); };
  }, [refresh, online]);
  useEffect(() => {
    if (!selected) return;
    if (!online) {
      setHistoryError('');
      return;
    }
    let active = true;
    const generation = ++historyGeneration.current;
    const controller = new AbortController();
    const key = playerReportCacheKey(selected);
    const cacheToken = beginReadCacheFetch(bankerId, key);
    setHistoryError('');
    void api<History>(`/api/players/${selected}`, 'GET', undefined, controller.signal)
      .then(details => {
        if (!active || !client!.isCurrent() || generation !== historyGeneration.current) return;
        const committed = commitReadCacheFetch(cacheToken, details);
        const resolved = committed ? details : (peekReadCache<History>(bankerId, key) ?? details);
        setHistory(resolved);
        setSelectedName(resolved.player.display_name);
      })
      .catch(problem => {
        if (!active || !client!.isCurrent() || generation !== historyGeneration.current || controller.signal.aborted) return;
        setHistoryError(problem instanceof Error ? problem.message : 'Could not load player report');
      });
    return () => { active = false; controller.abort(); };
  }, [api, bankerId, client, online, selected, refresh, historyAttempt]);
  function openPlayer(player: Roster) {
    const cached = peekReadCache<History>(bankerId, playerReportCacheKey(player.id));
    setSelected(player.id);
    setSelectedName(cached?.player.display_name ?? player.display_name);
    setHistory(cached ?? null);
    setHistoryError('');
    setGroup('overall');
    setFilters({});
  }
  const rosterLabels = useMemo(
    () => playerLabels([...new Map([...knownPlayers, ...visiblePlayers].map(player => [player.id, player])).values()]),
    [knownPlayers, visiblePlayers],
  );
  if (!selected) {
    const hasQuery = search.length > 0;
    const searchPending = online && (search !== settledSearch || answeredSearch !== search);
    const showRoster = visiblePlayers.length > 0;
    const showLoading = online && !showRoster && !rosterError && (!loaded || (hasQuery && searchPending));
    return <div className="players-screen" data-testid="players-screen"><ReadingSurface>
      <header className="page-heading"><h1>Players</h1></header>
      <label className="players-search"><span className="sr-only">Find a player</span><input ref={searchField} type="search" enterKeyHint="search" placeholder="Find a player" value={search} onChange={event => setSearch(event.target.value)} /><SearchIcon /></label>
      {!online && <StatusText tone="warning" role="status">Offline · saved players on this device</StatusText>}
      <ErrorText text={error} />
      {rosterError && <div className="players-error"><ErrorText text={rosterError} /><button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
      {showLoading ? (hasQuery ? <StatusText role="status">Searching players…</StatusText> : <RowsSkeleton />) : showRoster && <ul className="roster-list" role="list">{visiblePlayers.map(player => {
        const debts = player.outstanding.filter(value => value.owed_to_banker_minor !== '0' || value.owed_by_banker_minor !== '0');
        const displayLabel = rosterLabels(player);
        return <li key={player.id}><button type="button" className="roster-row" data-testid={`roster-player-${player.id}`} onClick={() => openPlayer(player)}><PlayerAvatar name={player.display_name} /><span className="roster-name"><strong title={displayLabel}>{displayLabel}</strong></span>{debts.length > 0 && <span className="roster-owing">{debts.map(value => <small className="outstanding-balances" key={value.currency}><OutstandingBalances value={value} showCurrency={debts.length > 1} /></small>)}</span>}{player.cumulative.length > 0 && <span className="roster-results">{player.cumulative.map(value => <Amount key={value.currency} text={player.cumulative.length > 1 ? `${resultMoney(value.result_minor, value.currency)} ${value.currency}` : resultMoney(value.result_minor, value.currency)} />)}</span>}<ChevronRightIcon /></button></li>;
      })}</ul>}
      {!showRoster && !rosterError && !searchPending && (loaded
        ? (hasQuery
          ? <div className="players-empty"><StatusText role="status">No matching players.</StatusText><button type="button" className="text-button" onClick={() => { setSearch(''); searchField.current?.focus(); }}>Clear search</button></div>
          : <EmptyState title="No saved players">Players you add at the table appear here.</EmptyState>)
        : !online && <EmptyState title="No saved players on this device">Reconnect to load your players.</EmptyState>)}
      <RecoveryDisclosure
        testId="recently-deleted-players"
        summary={deletedNext ? 'Recently deleted' : `Recently deleted (${deleted.length})`}
        items={deleted.map(player => ({ id: player.id, label: player.display_name, restoreLabel: `Restore ${player.display_name}` }))}
        restoringId={restoring}
        restoreDisabled={!online}
        disabledReason={!online ? 'Reconnect to restore deleted players.' : ''}
        onRestore={id => { const player = deleted.find(item => item.id === id); if (player) void restore(player); }}
        hasMore={!!deletedNext}
        loadingMore={loadingMoreDeleted}
        moreLabel="Load more deleted players"
        onMore={() => { void moreDeleted(); }}
        error={deletedError}
      />
    </ReadingSurface></div>;
  }
  return <><PlayerReport
    selectedName={selectedName}
    history={history}
    report={report}
    group={group}
    filters={filters}
    error={historyError}
    online={online}
    renameButtonRef={renameButton}
    onBack={() => { setSelected(null); setHistoryError(''); }}
    onRename={() => showDialog('rename')}
    onDelete={() => showDialog('delete')}
    onGroupChange={setGroup}
    onOpenFilter={() => showDialog('filter')}
    onClearFilters={() => setFilters({})}
    onChooseSession={chooseSession}
    onRetry={() => setHistoryAttempt(value => value + 1)}
  />{dialog === 'rename' && history && <Sheet title="Rename player" close={() => showDialog(null)}><RenameForm player={history.player} saved={player => { const renamed = (item: Roster) => item.id === player.id ? { ...item, display_name: player.display_name } : item; void patchRenamedPlayer(bankerId, player); setHistory(current => current && current.player.id === player.id ? { ...current, player: { ...current.player, ...player } } : current); setSelectedName(player.display_name); setKnownPlayers(current => current.map(renamed).sort(byNameKey)); setPlayers(current => current.map(renamed).filter(item => item.id !== player.id || nameKey(player.display_name).includes(nameKey(settledSearch))).sort(byNameKey)); showDialog(null); notify('Player renamed. History stays with the same player.'); }} /></Sheet>}{dialog === 'delete' && history && <Sheet title="Delete player" close={() => showDialog(null)}><DeletePlayer history={history} cancel={() => showDialog(null)} onStaleSeated={() => setRefresh(value => value + 1)} onAlreadyDeleted={() => { staleDeletedPlayer.current = history.player.id; }} deleted={() => { const player = history.player; staleDeletedPlayer.current = null; patchPlayersCacheOnDelete(bankerId, player.id); showDialog(null); setReturnToSearch(true); setSelected(null); setHistory(null); setKnownPlayers(current => current.filter(item => item.id !== player.id)); setPlayers(current => current.filter(item => item.id !== player.id)); setRefresh(value => value + 1); offerUndo(`Deleted ${player.display_name}`, { path: `/api/players/${player.id}/restore`, done: `Restored ${player.display_name}`, sessionId: null }); }} /></Sheet>}{dialog === 'filter' && history && <Sheet title="Report filters" close={() => showDialog(null)}><ReportFilterForm value={filters} apply={value => { setFilters(value); showDialog(null); }} /></Sheet>}</>;
});
function DeletePlayer({ history, deleted, cancel, onStaleSeated, onAlreadyDeleted }: { history: History; deleted: () => void; cancel: () => void; onStaleSeated: () => void; onAlreadyDeleted: () => void }) {
  const { client, online } = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState<'seated' | 'deleted' | null>(null);
  // Scope the retry op_id to this dialog instance so retrying an uncertain failure replays
  // the same write, while a later delete after restore starts fresh.
  const opIdRef = useRef<{ playerId: string; id: string | null }>({ playerId: history.player.id, id: null });
  if (opIdRef.current.playerId !== history.player.id) opIdRef.current = { playerId: history.player.id, id: null };
  useFormBusy(busy);
  const games = history.sessions.length;
  const name = history.player.display_name;
  const owing = history.outstanding.filter(value => value.owed_to_banker_minor !== '0' || value.owed_by_banker_minor !== '0');
  const unsettled = owing.length > 0
    ? <>Not settled yet: {owing.map((value, index) => <span key={value.currency}>{index > 0 ? '; ' : ''}{unsettledSumNodes(value.owed_to_banker_minor, value.owed_by_banker_minor, value.currency)}</span>)}.</>
    : undefined;
  async function remove() {
    if (busy || !online) return;
    opIdRef.current.id ??= crypto.randomUUID();
    const opId = opIdRef.current.id;
    setBusy(true); setError('');
    try {
      await client!.api(`/api/players/${history.player.id}/delete`, 'POST', { op_id: opId });
      opIdRef.current.id = null;
      deleted();
    } catch (problem) {
      if (isProvenNotApplied(problem)) opIdRef.current.id = null;
      const code = (problem as { code?: string }).code;
      const status = (problem as { status?: number }).status;
      if (code === 'player_seated') { setStale('seated'); onStaleSeated(); }
      else if (code === 'already_deleted' || status === 404) { setStale('deleted'); onAlreadyDeleted(); }
      else setError(directFailureMessage(problem, 'Could not confirm player deletion. Try Confirm delete again to check or finish.'));
      setBusy(false);
    }
  }
  if (games > 0 || stale === 'seated') {
    return <DestructiveBlocked
      initialFocus
      title="Remove them from their games first"
      message={games > 0
        ? <>{name} is still in {games} {games === 1 ? 'game' : 'games'}. Remove them there, or delete those sessions, then delete the player.</>
        : <>{name} is still seated in a game. Remove them there, or delete those sessions, then delete the player.</>}
      unsettled={unsettled}
    />;
  }
  if (stale === 'deleted') {
    return <DestructiveBlocked
      initialFocus
      title="Player already deleted"
      message={<>{name} was already deleted. Restore them from Recently deleted on Players if needed.</>}
    />;
  }
  return <DestructiveConfirm
    pinned
    initialFocus
    label="Delete player"
    question={<>Delete {name}?</>}
    consequence="They leave the roster and player search. You can restore them from Recently deleted."
    keepLabel="Keep player"
    confirmLabel="Confirm delete"
    busyLabel="Deleting…"
    busy={busy}
    disabled={!online}
    disabledReason={!online ? 'Reconnect to delete this player.' : ''}
    error={error}
    onKeep={cancel}
    onConfirm={() => { void remove(); }}
  />;
}
function OutstandingBalances({ value, showCurrency = false }: { value: Outstanding; showCurrency?: boolean }) {
  const owes = BigInt(value.owed_to_banker_minor) > 0n, owed = BigInt(value.owed_by_banker_minor) > 0n;
  const suffix = showCurrency ? ` ${value.currency}` : '';
  return <>{owes && <FitText as="strong" className="debt money-value" text={`Owes bank ${money(value.owed_to_banker_minor, value.currency)}${suffix}`} />}{owed && <FitText as="strong" className="owed money-value" text={`Bank owes ${money(value.owed_by_banker_minor, value.currency)}${suffix}`} />}</>;
}

function RenameForm({ player, saved }: { player: { id: string; display_name: string }; saved: (player: { id: string; display_name: string }) => void }) {
  const { banker } = useClient();
  const draft = useDraft(draftKey(banker!.id, 'roster', 'rename', player.id), { op_id: crypto.randomUUID(), name: player.display_name });
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState('');
  const [error, setError] = useState('');
  const nameInput = useRef<HTMLInputElement>(null);
  const errorId = 'rename-player-error';
  useFormBusy(busy);
  useRevealError(errorId, fieldError);
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p role="status">Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile<{ player: { id: string; display_name: string } }>()} recovered={value => saved(value.player)} />;
  return <form className="sheet-form" noValidate onSubmit={event => {
    event.preventDefault();
    if (busy) return;
    const trimmed = draft.value.name.trim();
    if (!trimmed) {
      setFieldError('Enter a player name.');
      nameInput.current?.focus();
      return;
    }
    setBusy(true); setFieldError(''); setError('');
    void draft.submit<{ player: { id: string; display_name: string } }>(`/api/players/${player.id}`, { op_id: draft.value.op_id, display_name: trimmed }, 'PATCH')
      .then(result => saved(result.player))
      .catch(problem => { setError(problem.message); setBusy(false); });
  }}><div className="form-body"><FieldGroup><p className="sheet-intro">History, results and past sessions stay with this player.</p><ReadingField label="Player name"><input ref={nameInput} value={draft.value.name} maxLength={100} autoComplete="off" enterKeyHint="done" required aria-invalid={!!fieldError} aria-describedby={fieldError ? errorId : undefined} onChange={event => { setFieldError(''); setError(''); draft.update({ ...draft.value, name: event.target.value }); }} /></ReadingField><ErrorText id={errorId} text={fieldError} /></FieldGroup></div><footer className="form-actions"><ErrorText text={draft.error || error} /><button className="primary wide" disabled={busy}>{busy ? 'Saving…' : 'Save name'}</button></footer></form>;
}
