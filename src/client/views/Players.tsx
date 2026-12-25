import { useEffect, useMemo, useRef, useState } from 'react';
import { playerReport, type ReportGrouping, type ReportFilters, type Metric, type SquareRoot } from '../../domain/report';
import type { Rational } from '../../domain/rational';
import { formatRational, formatSquareRoot as formatSquareRootForReport } from '../../domain/rational';
import type { PlayerState, SessionSettings } from '../../domain/session';
import { draftKey, listDeletedPlayers, type DeletedPlayer } from '../data';
import { useDebouncedSearch } from '../search';
import { cancelSheetCloseRestore, currencyDecimal, duration, DraftRecovery, ErrorText, money, resultMoney, resultCurrencyDecimal, resultNumber, sessionLabel, Sheet, useClient, useDraft, useFormBusy, useRevealError } from './common';
import { playerLabels } from './Seats';
import { Amount, ChevronLeftIcon, ChevronRightIcon, EmptyState, FieldGroup, FitText, PlayerAvatar, ReadingField, ReadingSurface, RowsSkeleton, SearchIcon, StatusText, TrashIcon } from './ui';

type CurrencyResult = { currency: string; result_minor: string };
type Outstanding = { currency: string; owed_to_banker_minor: string; owed_by_banker_minor: string };
type Roster = { id: string; display_name: string; cumulative: CurrencyResult[]; outstanding: Outstanding[] };
type History = { player: { id: string; display_name: string }; cumulative: CurrencyResult[]; outstanding: Outstanding[]; sessions: { session: SessionSettings; player: PlayerState; has_entries: boolean }[] };
type Report = ReturnType<typeof playerReport>;
const nameKey = (value: string) => value.normalize('NFKC').toLowerCase();
const byNameKey = (left: Roster, right: Roster) => nameKey(left.display_name).localeCompare(nameKey(right.display_name)) || left.id.localeCompare(right.id);
export function PlayersScreen({ chooseSession, dialogChange, openSessions }: { chooseSession: (id: string) => void; dialogChange: (open: boolean) => void; openSessions?: () => void }) {
  const { notify, client, offerUndo, online } = useClient();
  const api = client!.api;
  const [refresh, setRefresh] = useState(0);
  const [deleted, setDeleted] = useState<DeletedPlayer[]>([]);
  const [deletedNext, setDeletedNext] = useState<string | null>(null);
  const [loadingMoreDeleted, setLoadingMoreDeleted] = useState(false);
  const loadingMore = useRef(false);
  const deletedGeneration = useRef(0);
  const [deletedError, setDeletedError] = useState('');
  const [restoring, setRestoring] = useState<string | null>(null);
  useFormBusy(restoring !== null);
  useEffect(() => {
    const changed = () => setRefresh(value => value + 1);
    window.addEventListener('pb-roster', changed);
    return () => window.removeEventListener('pb-roster', changed);
  }, []);

  async function restore(player: { id: string; display_name: string }) {
    if (restoring) return;
    deletedGeneration.current++;
    setRestoring(player.id); setError('');
    try { await api(`/api/players/${player.id}/restore`, 'POST', { op_id: crypto.randomUUID() }); setRefresh(value => value + 1); notify(`Restored ${player.display_name}`); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not restore player'); }
    finally { setRestoring(null); }
  }
  const [players, setPlayers] = useState<Roster[]>([]);
  const [knownPlayers, setKnownPlayers] = useState<Roster[]>([]);
  const [answeredSearch, setAnsweredSearch] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState('');
  const settledSearch = useDebouncedSearch(search);
  const visiblePlayers = useMemo(() => {
    if (search === settledSearch && answeredSearch === search) return players;
    const needle = nameKey(search);
    return knownPlayers.filter(player => nameKey(player.display_name).includes(needle));
  }, [answeredSearch, players, search, settledSearch, knownPlayers]);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedName, setSelectedName] = useState('');
  const [history, setHistory] = useState<History | null>(null);
  const [group, setGroup] = useState<ReportGrouping>('overall');
  const [filters, setFilters] = useState<ReportFilters>({});
  const report = useMemo(() => history ? playerReport(history.sessions.map(item => ({
    ...item.session,
    result_minor: String(BigInt(item.player.cashed_out_minor) - BigInt(item.player.bought_in_minor)),
    expense_minor: item.player.expense_minor,
    duration_ms: item.player.duration_ms,
    has_entries: item.has_entries,
  })), { ...filters, group }) : null, [history, group, filters]);
  const [error, setError] = useState('');
  const [rosterError, setRosterError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const rosterGeneration = useRef(0);
  const [dialog, setDialog] = useState<'rename' | 'filter' | 'delete' | null>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<'rename' | null>(null);
  const [returnToSearch, setReturnToSearch] = useState(false);
  async function moreDeleted() {
    if (!client || !deletedNext || loadingMore.current) return;
    loadingMore.current = true;
    const generation = deletedGeneration.current;
    setLoadingMoreDeleted(true); setDeletedError('');
    try {
      const result = await listDeletedPlayers(client, deletedNext);
      if (!client.isCurrent() || generation !== deletedGeneration.current) return;
      setDeleted(current => { const seen = new Set(current.map(player => player.id)); return [...current, ...result.players.filter(player => !seen.has(player.id))]; });
      setDeletedNext(result.next);
    } catch (problem) { if (generation === deletedGeneration.current) setDeletedError(problem instanceof Error ? problem.message : 'Could not load deleted players'); }
    finally { loadingMore.current = false; setLoadingMoreDeleted(false); }
  }
  useEffect(() => { if (!selected && returnToSearch) { cancelSheetCloseRestore(); searchField.current?.focus(); setReturnToSearch(false); } }, [selected, returnToSearch]);
  useEffect(() => {
    if (dialog === null && selected && returnFocus.current === 'rename') {
      returnFocus.current = null;
      cancelSheetCloseRestore();
      renameButton.current?.focus({ preventScroll: true });
    }
  }, [dialog, selected]);
  function showDialog(next: 'rename' | 'filter' | 'delete' | null) {
    if (next === 'rename') returnFocus.current = 'rename';
    else if (next !== null) returnFocus.current = null;
    setDialog(next);
    dialogChange(next !== null);
  }
  useEffect(() => () => dialogChange(false), [dialogChange]);
  useEffect(() => {
    let active = true;
    const generation = ++rosterGeneration.current;
    const controller = new AbortController();
    setRosterError('');
    void api<{ players: Roster[] }>(
      `/api/players?q=${encodeURIComponent(settledSearch)}`, 'GET', undefined, controller.signal,
    ).then(result => {
      if (!active || !client!.isCurrent() || generation !== rosterGeneration.current) return;
      setPlayers(result.players);
      setAnsweredSearch(settledSearch);
      setKnownPlayers(current => {
        if (!settledSearch) return result.players;
        return [...new Map([...current, ...result.players].map(player => [player.id, player])).values()].sort(byNameKey);
      });
      setLoaded(true);
    }).catch(problem => {
      if (!active || !client!.isCurrent() || generation !== rosterGeneration.current || controller.signal.aborted) return;
      setRosterError(problem instanceof Error ? problem.message : 'Could not load players');
    });
    return () => { active = false; controller.abort(); };
  }, [api, client, settledSearch, refresh, attempt]);
  useEffect(() => {
    let active = true;
    if (!online) return;
    const generation = ++deletedGeneration.current;
    setDeletedError('');
    const previous = deletedNext;
    setDeletedNext(null);
    void listDeletedPlayers(client!).then(result => { if (active && generation === deletedGeneration.current) { setDeleted(result.players); setDeletedNext(result.next); } }).catch(problem => { if (active && generation === deletedGeneration.current) { setDeletedNext(previous); setDeletedError(problem instanceof Error ? problem.message : 'Could not load deleted players'); } });
    return () => { active = false; };
  }, [refresh, online]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void api<History>(`/api/players/${selected}`)
      .then(details => { if (active) setHistory(details); }).catch(problem => setError(problem.message));
    return () => { active = false; };
  }, [selected, refresh]);
  const rosterLabels = useMemo(
    () => playerLabels([...new Map([...knownPlayers, ...visiblePlayers].map(player => [player.id, player])).values()]),
    [knownPlayers, visiblePlayers],
  );
  if (!selected) {
    const hasQuery = search.length > 0;
    const searchPending = search !== settledSearch || answeredSearch !== search;
    const showRoster = visiblePlayers.length > 0;
    const showLoading = !showRoster && !rosterError && (!loaded || (hasQuery && searchPending));
    return <div className="players-screen" data-testid="players-screen"><ReadingSurface>
      <header className="page-heading"><h1>Players</h1>{openSessions && <button type="button" className="text-button" onClick={openSessions}>Sessions</button>}</header>
      <label className="players-search"><span className="sr-only">Find a player</span><input ref={searchField} type="search" enterKeyHint="search" placeholder="Find a player" value={search} onChange={event => setSearch(event.target.value)} /><SearchIcon /></label>
      <ErrorText text={error} />
      {rosterError && <div className="players-error"><ErrorText text={rosterError} /><button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
      {showLoading ? (hasQuery ? <StatusText role="status">Searching players…</StatusText> : <RowsSkeleton />) : showRoster && <ul className="roster-list" role="list">{visiblePlayers.map(player => {
        const debts = player.outstanding.filter(value => value.owed_to_banker_minor !== '0' || value.owed_by_banker_minor !== '0');
        const displayLabel = rosterLabels(player);
        return <li key={player.id}><button type="button" className="roster-row" data-testid={`roster-player-${player.id}`} onClick={() => { setSelected(player.id); setSelectedName(player.display_name); setHistory(null); }}><PlayerAvatar name={player.display_name} /><span className="roster-name"><strong title={displayLabel}>{displayLabel}</strong></span>{debts.length > 0 && <span className="roster-owing">{debts.map(value => <small className="outstanding-balances" key={value.currency}><OutstandingBalances value={value} showCurrency={debts.length > 1} /></small>)}</span>}{player.cumulative.length > 0 && <span className="roster-results">{player.cumulative.map(value => <Amount key={value.currency} text={player.cumulative.length > 1 ? `${resultMoney(value.result_minor, value.currency)} ${value.currency}` : resultMoney(value.result_minor, value.currency)} />)}</span>}<ChevronRightIcon /></button></li>;
      })}</ul>}
      {loaded && !showRoster && !rosterError && !searchPending && (hasQuery
        ? <div className="players-empty"><StatusText role="status">No matching players.</StatusText><button type="button" className="text-button" onClick={() => { setSearch(''); searchField.current?.focus(); }}>Clear search</button></div>
        : <EmptyState title="No saved players">Players you add at the table appear here.</EmptyState>)}
      {deleted.length > 0 && <details className="recover-list deleted-card" data-testid="recently-deleted-players" onToggle={event => { const details = event.currentTarget; if (details.open) requestAnimationFrame(() => (details.querySelector('button') ?? details).scrollIntoView({ block: 'center' })); }}><summary>{deletedNext ? 'Recently deleted' : `Recently deleted (${deleted.length})`}</summary><ul>{deleted.map(player => <li key={player.id}><span className="recover-name" title={player.display_name}>{player.display_name}</span><button type="button" aria-label={`Restore ${player.display_name}`} disabled={restoring !== null || !online} onClick={() => { void restore(player); }}>{restoring === player.id ? 'Restoring…' : 'Restore'}</button></li>)}</ul>{deletedNext && <button type="button" className="text-button" disabled={loadingMoreDeleted || !online} onClick={() => { void moreDeleted(); }}>{loadingMoreDeleted ? 'Loading…' : 'Load more deleted players'}</button>}<ErrorText text={deletedError} /></details>}
    </ReadingSurface></div>;
  }
  const finalized = (history?.cumulative.length ?? 0) > 0;
  const shownName = history?.player.display_name ?? selectedName;
  const activeFilters = Object.entries(filters).filter(([, value]) => value);
  const owing = history?.outstanding.filter(value => value.owed_to_banker_minor !== '0' || value.owed_by_banker_minor !== '0') ?? [];
  return <><header className="report-heading" data-testid="player-report" aria-busy={!history || !report}><button className="icon-button" aria-label="Back to players" title="Back to players" onClick={() => { setSelected(null); setError(''); }}><ChevronLeftIcon /></button><div className="report-title"><PlayerAvatar name={shownName} size="lg" /><h1 title={shownName}>{shownName}</h1></div><div className="report-actions"><button ref={renameButton} className="text-button report-action" aria-label="Rename player" disabled={!history} onClick={() => showDialog('rename')}>Rename</button><button className="icon-button report-action danger" aria-label="Delete player" title="Delete player" disabled={!history} onClick={() => showDialog('delete')}><TrashIcon /></button></div></header><ErrorText text={error} />{!history ? <RowsSkeleton rows={3} /> : <>{(finalized || owing.length > 0) && <section className="report-summary">{finalized && <div className="summary-card"><span className="summary-label">Finalized net</span>{history.cumulative.map(value => <FitText as="strong" className={`summary-value money-value tone-${BigInt(value.result_minor) > 0n ? 'up' : BigInt(value.result_minor) < 0n ? 'down' : 'even'}`} key={value.currency} text={history.cumulative.length > 1 ? `${resultMoney(value.result_minor, value.currency)} ${value.currency}` : resultMoney(value.result_minor, value.currency)} />)}</div>}{owing.length > 0 && <div className={`summary-card summary-outstanding${owing.every(value => value.owed_to_banker_minor === '0') ? ' summary-bank-owes' : ''}`}><span className="summary-label">Outstanding</span>{owing.map(value => <p className="outstanding-balances" key={value.currency}><OutstandingBalances value={value} /></p>)}</div>}</section>}
    <section className="report"><h2>Cash game report</h2>{finalized && <div className="segmented report-groups" role="group" aria-label="Report grouping">{(['overall', 'location', 'game', 'weekday', 'month'] as const).map(value => <button key={value} aria-pressed={group === value} onClick={() => setGroup(value)}>{value.charAt(0).toUpperCase() + value.slice(1)}</button>)}</div>}<button className={`filter-trigger${activeFilters.length ? ' is-active' : ''}`} onClick={() => showDialog('filter')}>Filter · {activeFilters.length ? activeFilters.map(([key, value]) => `${key} ${key === 'weekday' ? groupTitle('weekday', value!) : key === 'month' ? groupTitle('month', value!) : value}`).join(', ') : 'Off'}</button>{finalized ? <><p className="hint">Rates use results before tips and meals. Variation describes session rates, not a forecast.</p>{report?.groups.map(bucket => <section className="report-bucket" key={`${bucket.key}/${bucket.currency}`}><h3>{groupTitle(group, bucket.key)} · {bucket.currency}</h3><p className="hint">{bucket.sessions_count} finalized session{bucket.sessions_count === 1 ? '' : 's'}</p><MetricList metrics={bucket.metrics} currency={bucket.currency} /></section>)}{report && !report.groups.length && <p>{Object.values(filters).some(Boolean) ? 'No finalized sessions match these filters.' : 'No finalized results yet.'}</p>}</> : <p className="report-empty">{history?.sessions.some(item => item.session.status === 'open') ? 'Open sessions show the result so far.' : 'No results yet.'}</p>}</section>
    {history.sessions.length > 0 && <section className="report-sessions"><h2>Sessions</h2><ul className="session-list">{history.sessions.map(item => <li key={item.session.id}><button className="session-choice" onClick={() => chooseSession(item.session.id)}><span className="session-choice-text"><span className="session-choice-name">{sessionLabel(item.session)}</span><small>{item.session.status === 'closed' ? `Closed · ${item.player.state === 'cashed_out' ? resultMoney(item.player.result_minor, item.session.currency) : item.player.state === 'playing' ? 'Playing' : 'Not bought in'}` : `Open · ${item.player.state === 'cashed_out' ? `so far ${resultMoney(item.player.result_minor, item.session.currency)}` : item.player.state === 'playing' ? 'Playing' : 'Not bought in'}`}</small></span><ChevronRightIcon /></button></li>)}</ul></section>}
  </>}{dialog === 'rename' && history && <Sheet title="Rename player" close={() => showDialog(null)}><RenameForm player={history.player} saved={player => { const renamed = (item: Roster) => item.id === player.id ? { ...item, display_name: player.display_name } : item; setHistory(current => current && current.player.id === player.id ? { ...current, player: { ...current.player, ...player } } : current); setSelectedName(player.display_name); setKnownPlayers(current => current.map(renamed).sort(byNameKey)); setPlayers(current => current.map(renamed).filter(item => item.id !== player.id || nameKey(player.display_name).includes(nameKey(settledSearch))).sort(byNameKey)); showDialog(null); notify('Player renamed. History stays with the same player.'); }} /></Sheet>}{dialog === 'delete' && history && <Sheet title="Delete player" close={() => showDialog(null)}><DeletePlayer history={history} cancel={() => showDialog(null)} deleted={() => { const player = history.player; showDialog(null); setReturnToSearch(true); setSelected(null); setHistory(null); setKnownPlayers(current => current.filter(item => item.id !== player.id)); setPlayers(current => current.filter(item => item.id !== player.id)); setRefresh(value => value + 1); offerUndo(`Deleted ${player.display_name}`, { path: `/api/players/${player.id}/restore`, done: `Restored ${player.display_name}`, sessionId: null }); }} /></Sheet>}{dialog === 'filter' && <Sheet title="Report filters" close={() => showDialog(null)}><FilterForm value={filters} apply={value => { setFilters(value); showDialog(null); }} /></Sheet>}</>;
}
function DeletePlayer({ history, deleted, cancel }: { history: History; deleted: () => void; cancel: () => void }) {
  const { client, online } = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useFormBusy(busy);
  const games = history.sessions.length;
  const name = history.player.display_name;
  async function remove() {
    if (busy) return;
    setBusy(true); setError('');
    try { await client!.api(`/api/players/${history.player.id}/delete`, 'POST', { op_id: crypto.randomUUID() }); deleted(); }
    catch (problem) { setError((problem as { code?: string }).code === 'player_seated' ? 'Remove them from their games first.' : problem instanceof Error ? problem.message : 'Could not delete player'); setBusy(false); }
  }
  if (games) return <section className="confirmation-panel delete-blocked" role="alert"><h3>Remove them from their games first</h3><p>{name} is still in {games} {games === 1 ? 'game' : 'games'}. Remove them there, or delete those sessions, then delete the player.</p></section>;
  return <section className="confirmation-panel" role="alertdialog" aria-label="Delete player" tabIndex={-1} data-initial-focus><h3>Delete {name}?</h3><p>They leave the roster and player search.</p><ErrorText text={error} /><div className="confirm-actions"><button type="button" disabled={busy} onClick={cancel}>Keep player</button><button type="button" className="danger" disabled={busy || !online} onClick={() => { void remove(); }}>Confirm delete</button></div></section>;
}
function OutstandingBalances({ value, showCurrency = false }: { value: Outstanding; showCurrency?: boolean }) {
  const owes = BigInt(value.owed_to_banker_minor) > 0n, owed = BigInt(value.owed_by_banker_minor) > 0n;
  const suffix = showCurrency ? ` ${value.currency}` : '';
  return <>{owes && <FitText as="strong" className="debt money-value" text={`Owes bank ${money(value.owed_to_banker_minor, value.currency)}${suffix}`} />}{owed && <FitText as="strong" className="owed money-value" text={`Bank owes ${money(value.owed_by_banker_minor, value.currency)}${suffix}`} />}</>;
}
function groupTitle(group: ReportGrouping, key: string | null) {
  if (key === null) return 'Not recorded';
  if (group === 'overall') return 'Overall';
  if (group === 'weekday') return ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][Number(key) - 1] ?? key;
  if (group === 'month') return new Date(`${key}-01T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return key;
}
function MetricList({ metrics, currency }: { metrics: Report['groups'][number]['metrics']; currency: string }) {
  const fields: { key: keyof typeof metrics; title: string; type: 'money' | 'duration' | 'count' | 'blinds' | 'sqrtMoney' | 'sqrtBlinds' }[] = [
    { key: 'profit_loss_minor', title: 'Profit/loss', type: 'money' },
    { key: 'per_hour_minor', title: 'Money per hour', type: 'money' },
    { key: 'per_session_minor', title: 'Money per session', type: 'money' },
    { key: 'duration_ms', title: 'Playing duration', type: 'duration' },
    { key: 'winning_sessions', title: 'Winning sessions', type: 'count' },
    { key: 'expenses_minor', title: 'Tips and meals', type: 'money' },
    { key: 'net_after_expenses_minor', title: 'Net after tips and meals', type: 'money' },
    { key: 'big_blinds_per_hour', title: 'Big blinds per hour', type: 'blinds' },
    { key: 'variation_per_hour_minor', title: 'Variation across session rates · money/hour', type: 'sqrtMoney' },
    { key: 'variation_big_blinds_per_hour', title: 'Variation across session rates · big blinds/hour', type: 'sqrtBlinds' },
  ];
  function display(metric: Metric<Rational | SquareRoot>, type: typeof fields[number]['type'], key: keyof typeof metrics) {
    if (metric.value === null) return metric.unavailable === 'insufficient_sessions' ? 'Unavailable · needs two sessions' : type === 'blinds' || type === 'sqrtBlinds' ? 'Unavailable · needs time and big blind' : 'No time recorded';
    if ('sqrt_of' in metric.value) return type === 'sqrtMoney' ? currencyDecimal(metric.value.sqrt_of, currency, true) : `${formatSquareRootForReport(metric.value.sqrt_of)} BB/hour`;
    if (type === 'money') return key === 'expenses_minor' ? currencyDecimal(metric.value, currency) : resultCurrencyDecimal(metric.value, currency);
    if (type === 'duration') return duration(String(BigInt(metric.value.numerator) / BigInt(metric.value.denominator)));
    if (type === 'blinds') { const value = resultNumber(metric.value); return value === 'Even' ? value : `${value} BB/hour`; }
    if (key === 'winning_sessions' && metrics.winning_percentage.value) return `${formatRational(metric.value, 0)} of ${metric.sessions_used} (${formatRational(metrics.winning_percentage.value).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}%)`;
    return formatRational(metric.value, 0);
  }
  const total = metrics.duration_ms.value;
  const underMinute = !!total && 'numerator' in total && BigInt(total.numerator) > 0n && BigInt(total.numerator) < 60000n * BigInt(total.denominator);
  return <dl className="metric-list">{fields.map(field => {
    const metric = metrics[field.key];
    const shortDuration = field.type === 'duration' && underMinute;
    const tooShort = underMinute && (field.key === 'per_hour_minor' || field.key === 'big_blinds_per_hour') && metric.value !== null;
    return <div key={field.key} data-testid={`report-${field.key}`}><dt>{field.title}<small>{metric.sessions_used} session{metric.sessions_used === 1 ? '' : 's'} used</small>{shortDuration && <small>Under one minute; hourly rates need at least 1 min played.</small>}{tooShort && <small>Under 1 min played</small>}</dt><dd className={metric.value === null || tooShort ? 'unavailable' : undefined}>{tooShort ? 'Not enough time' : shortDuration ? <span className="money-value">&lt; 1 min</span> : metric.value === null ? display(metric, field.type, field.key) : <FitText className="money-value" text={display(metric, field.type, field.key)} />}</dd></div>;
  })}</dl>;
}
function FilterForm({ value, apply }: { value: ReportFilters; apply: (value: ReportFilters) => void }) {
  const [filters, setFilters] = useState(value);
  const [error, setError] = useState('');
  const endInput = useRef<HTMLInputElement>(null);
  return <form className="sheet-form" onSubmit={event => { event.preventDefault(); if (filters.from && filters.to && filters.from > filters.to) { setError('To date must be on or after From date.'); endInput.current?.focus(); return; } apply(Object.fromEntries(Object.entries(filters).filter(([, value]) => value))); }}><div className="form-body"><p className="form-group-label">Where and what</p><div className="setting-rows"><label className="setting-row"><span className="setting-label">Location</span><input aria-label="Filter location" placeholder="Any" value={filters.location ?? ''} onChange={event => setFilters({ ...filters, location: event.target.value })} /></label><label className="setting-row"><span className="setting-label">Game</span><input aria-label="Filter game" placeholder="Any" value={filters.game ?? ''} onChange={event => setFilters({ ...filters, game: event.target.value })} /></label></div><p className="form-group-label">When</p><div className="setting-rows"><label className="setting-row"><span className="setting-label">Weekday</span><select aria-label="Filter weekday" value={filters.weekday ?? ''} onChange={event => setFilters({ ...filters, weekday: event.target.value })}><option value="">Any weekday</option>{['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day, index) => <option key={day} value={String(index + 1)}>{day}</option>)}</select></label><label className="setting-row"><span className="setting-label">Month</span><input aria-label="Filter month" type="month" value={filters.month ?? ''} onChange={event => setFilters({ ...filters, month: event.target.value })} /></label><div className="setting-pair"><label className="setting-row"><span className="setting-label">From date</span><input type="date" value={filters.from ?? ''} onChange={event => setFilters({ ...filters, from: event.target.value })} /></label><label className="setting-row"><span className="setting-label">To date</span><input ref={endInput} aria-invalid={!!error} aria-describedby={error ? "filter-date-error" : undefined} type="date" value={filters.to ?? ''} onChange={event => { setError(''); setFilters({ ...filters, to: event.target.value }); }} /></label></div></div><ErrorText id="filter-date-error" text={error} /></div><footer className="form-actions"><button className="primary wide">Apply filters</button><button type="button" className="wide" onClick={() => apply({})}>Clear filters</button></footer></form>;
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
