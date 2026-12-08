import { useEffect, useRef, useState, type FormEvent } from 'react';
import { parseMoney } from '../../domain/money';
import { draftKey, enqueue, listDeletedSessions, listOutbox, listSnapshots, type DeletedSession } from '../data';
import type { SessionState } from '../../domain/session';
import { localInputTime } from '../clock';
import { useDebouncedSearch } from '../search';
import { decimal, DraftRecovery, ErrorText, money, sessionLabel, useClient, useDraft, useFormBusy } from './common';
import { ChevronRightIcon, PlayerAvatar, PlusIcon } from './ui';

export type SessionSummary = { id: string; name: string; played_on: string; currency: string; status: string; revision: string };
function sessionDate(playedOn: string) {
  return new Date(`${playedOn}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}
type SetupPlayer = { temp_id: string; name: string; op_id: string; selected: boolean };
type SeatPlan = { session: SessionState | null; ids: string[]; ops: Record<string, string>; fresh: SetupPlayer[]; total: number };
const rosterPreview = 12;
export function SessionForm({ creating, created }: { creating: boolean; created: (state: SessionState) => void }) {
  const { banker, state, open, client } = useClient();
  const api = client!.api;
  const initial = { op_id: crypto.randomUUID(), name: creating ? '' : state!.session.name, played_on: creating ? new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) : state!.session.played_on, currency: creating ? 'USD' : state!.session.currency, location: creating ? '' : state!.session.location ?? '', game: creating ? '' : state!.session.game ?? '', blind: creating ? '' : state!.session.big_blind_minor ? decimal(state!.session.big_blind_minor, state!.session.currency) : '', roster_ids: [] as string[], roster_ops: {} as Record<string, string>, new_players: [] as SetupPlayer[] };
  const draft = useDraft(draftKey(banker!.id, creating ? 'new' : state!.session.id, creating ? 'new-session' : 'settings'), initial);
  const [suggestions, setSuggestions] = useState<{ locations: string[]; games: string[] }>({ locations: [], games: [] });
  const [roster, setRoster] = useState<{ id: string; display_name: string }[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [differentPerson, setDifferentPerson] = useState(false);
  const [seatPending, setSeatPending] = useState<SeatPlan | null>(null);
  const plan = useRef<SeatPlan | null>(null);
  const [error, setError] = useState('');
  const [blindError, setBlindError] = useState('');
  const blindInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  useEffect(() => { void api<typeof suggestions>('/api/suggestions').then(setSuggestions).catch(() => {}); }, []);
  const [rosterStatus, setRosterStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [rosterError, setRosterError] = useState('');
  const [rosterAttempt, setRosterAttempt] = useState(0);
  const retryRoster = () => setRosterAttempt(attempt => attempt + 1);
  useEffect(() => {
    if (!creating) return;
    let active = true;
    setRosterStatus('loading'); setRosterError('');
    void api<{ players: { id: string; display_name: string }[] }>('/api/players?minimal=1')
      .then(result => { if (active) { setRoster(result.players); setRosterStatus('loaded'); } })
      .catch(problem => { if (active) { setRosterError(problem instanceof Error ? problem.message : 'Could not load saved players.'); setRosterStatus('error'); } });
    return () => { active = false; };
  }, [creating, rosterAttempt]);
  const rosterIds = draft.value.roster_ids ?? [];
  const rosterOps = draft.value.roster_ops ?? {};
  const newPlayers = draft.value.new_players ?? [];
  const selectedCount = rosterIds.length + newPlayers.filter(player => player.selected).length;
  const allSelected = roster.length > 0 && roster.every(player => rosterIds.includes(player.id));
  const visible = showAll ? roster : roster.filter((player, index) => index < rosterPreview || rosterIds.includes(player.id));
  const typedKey = newName.trim().toLowerCase();
  const rosterMatch = typedKey ? roster.find(player => player.display_name.trim().toLowerCase() === typedKey) : undefined;
  const newMatch = typedKey ? newPlayers.find(player => player.name.trim().toLowerCase() === typedKey) : undefined;
  const duplicate = !!(rosterMatch || newMatch);
  const addForm = useRef<HTMLDivElement>(null);
  useEffect(() => { if (adding) addForm.current?.scrollIntoView({ block: 'nearest' }); }, [adding, duplicate]);
  function planFrom(value: typeof draft.value, session: SessionState | null): SeatPlan {
    const ids = [...(value.roster_ids ?? [])];
    const ops = { ...(value.roster_ops ?? {}) };
    for (const id of ids) ops[id] ??= crypto.randomUUID();
    const fresh = (value.new_players ?? []).filter(player => player.selected);
    return { session, ids, ops, fresh, total: ids.length + fresh.length };
  }
  function closeAdd() { setNewName(''); setDifferentPerson(false); setAdding(false); }
  function chooseExisting() {
    if (rosterMatch && !rosterIds.includes(rosterMatch.id)) toggle(rosterMatch.id);
    if (newMatch && !newMatch.selected) toggleNew(newMatch.temp_id);
    closeAdd();
  }
  function toggle(id: string) {
    const on = rosterIds.includes(id);
    draft.update({ ...draft.value, roster_ids: on ? rosterIds.filter(value => value !== id) : [...rosterIds, id], roster_ops: on ? rosterOps : { ...rosterOps, [id]: rosterOps[id] ?? crypto.randomUUID() } });
  }
  function toggleAll() {
    if (allSelected) { draft.update({ ...draft.value, roster_ids: [] }); return; }
    const ops = { ...rosterOps };
    for (const player of roster) ops[player.id] ??= crypto.randomUUID();
    draft.update({ ...draft.value, roster_ids: roster.map(player => player.id), roster_ops: ops });
  }
  function toggleNew(tempId: string) {
    draft.update({ ...draft.value, new_players: newPlayers.map(player => player.temp_id === tempId ? { ...player, selected: !player.selected } : player) });
  }
  function addNew() {
    const name = newName.trim();
    if (!name || (duplicate && !differentPerson)) return;
    draft.update({ ...draft.value, new_players: [...newPlayers, { temp_id: crypto.randomUUID(), name, op_id: crypto.randomUUID(), selected: true }] });
    closeAdd();
  }
  async function seat(target: SeatPlan) {
    const id = target.session!.session.id;
    while (target.ids.length) {
      const playerId = target.ids[0]!;
      target.ops[playerId] ??= crypto.randomUUID();
      target.session = await api<SessionState>(`/api/sessions/${id}/players`, 'POST', { op_id: target.ops[playerId], player_id: playerId });
      target.ids = target.ids.slice(1);
    }
    while (target.fresh.length) {
      const player = target.fresh[0]!;
      target.session = await api<SessionState>(`/api/sessions/${id}/players`, 'POST', { op_id: player.op_id, new_player_name: player.name });
      target.fresh = target.fresh.slice(1);
    }
    return target.session!;
  }
  async function finish(target: SeatPlan) {
    plan.current = target;
    try {
      const final = target.ids.length || target.fresh.length ? await seat(target) : target.session!;
      plan.current = null; setSeatPending(null);
      created(final); open(null);
    } catch (problem) {
      setSeatPending({ ...target, ids: [...target.ids], fresh: [...target.fresh] });
      setError(problem instanceof Error ? problem.message : 'Seating players did not finish.');
      setBusy(false);
    }
  }
  function openWithoutSeats() {
    const session = plan.current?.session ?? seatPending?.session;
    plan.current = null; setSeatPending(null);
    if (session) { created(session); open(null); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy || !draft.ready) return;
    if (creating && plan.current?.session) { setBusy(true); setError(''); await finish(plan.current); return; }
    setBusy(true); setError(''); setBlindError('');
    let blind: string | null = null;
    try {
      if (draft.value.blind) {
        const amount = parseMoney(draft.value.blind, draft.value.currency);
        if (amount === 0n) throw new Error('Enter a big blind above zero.');
        blind = String(amount);
      }
    } catch (problem) {
      setBlindError(problem instanceof Error ? problem.message : 'Check the big blind.');
      setBusy(false); blindInput.current?.focus(); return;
    }
    try {
      const value = draft.value;
      const body: Record<string, unknown> = { op_id: value.op_id, name: value.name, played_on: value.played_on, location: value.location || null, game: value.game || null, big_blind_minor: blind };
      if (creating) {
        const target = planFrom(value, null);
        plan.current = target;
        target.session = await draft.submit<SessionState>('/api/sessions', { ...body, currency: value.currency });
        await finish(target);
        return;
      }
      const result = await draft.submit<SessionState>(`/api/sessions/${state!.session.id}`, body, 'PATCH');
      created(result); open(null);
    } catch (problem) { if (!plan.current?.session) plan.current = null; setError(problem instanceof Error ? problem.message : 'Could not save session'); setBusy(false); }
  }
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => { if (creating) plan.current = planFrom(draft.value, null); return draft.reconcile<SessionState>(); }} recovered={result => { if (creating && plan.current) void finish({ ...plan.current, session: result }); else { created(result); open(null); } }} />;
  const closed = !creating && state!.session.status === 'closed';
  if (creating && seatPending?.session) {
    const remainingCount = seatPending.ids.length + seatPending.fresh.length;
    const seatedCount = Math.max(0, seatPending.total - remainingCount);
    return <div className="sheet-form"><div className="form-body"><p className="callout callout-warning" role="alert"><strong>{seatPending.session.session.name} is created.</strong> {seatedCount} of {seatPending.total} players seated; {remainingCount} still not seated. No money was recorded.</p></div><footer className="form-actions"><ErrorText text={error} /><button type="button" className="primary wide" disabled={busy} onClick={() => { setBusy(true); setError(''); void finish(seatPending); }}>{busy ? 'Seating players…' : `Seat remaining ${remainingCount === 1 ? 'player' : `${remainingCount} players`}`}</button><button type="button" className="wide" disabled={busy} onClick={openWithoutSeats}>{seatedCount > 0 ? `Open session (${seatedCount} seated)` : 'Open session without players'}</button></footer></div>;
  }
  const rosterSection = creating && <section className="setup-roster" aria-labelledby="setup-roster-title">
    <div className="setup-roster-head"><h3 id="setup-roster-title">Roster ({selectedCount})</h3>{roster.length > 0 && <button type="button" className="text-button" onClick={toggleAll}>{allSelected ? 'Clear' : `Select all (${roster.length})`}</button>}</div>
    {rosterStatus === 'loading' && <p className="setup-roster-note" role="status">Loading saved roster…</p>}
    {rosterStatus === 'error' && <div className="setup-roster-error"><ErrorText text={`Could not load saved players. ${rosterError}`.trim()} /><button type="button" onClick={retryRoster}>Retry loading roster</button></div>}
    {rosterStatus === 'loaded' && roster.length === 0 && newPlayers.length === 0 && <p className="setup-roster-note">No saved players yet. Add someone now or after creating the session.</p>}
    <div className="setup-roster-grid">
      {visible.map(player => { const on = rosterIds.includes(player.id); return <button type="button" key={player.id} className="setup-roster-player" aria-pressed={on} data-testid={`setup-roster-${player.id}`} onClick={() => toggle(player.id)}><PlayerAvatar name={player.display_name} checked={on} /><span className="setup-roster-name">{player.display_name}</span></button>; })}
      {newPlayers.map(player => <button type="button" key={player.temp_id} className="setup-roster-player" aria-pressed={player.selected} aria-label={`${player.name}, new player`} data-testid={`setup-roster-${player.temp_id}`} onClick={() => toggleNew(player.temp_id)}><PlayerAvatar name={player.name} checked={player.selected} /><span className="setup-roster-name">{player.name}</span><small className="setup-roster-new">New</small></button>)}
      {!adding && <button type="button" className="setup-roster-player setup-add-player" data-testid="setup-add-player" onClick={() => setAdding(true)}><span className="player-avatar avatar-md setup-add-icon" aria-hidden="true"><PlusIcon /></span><span className="setup-roster-name">Add player</span></button>}
    </div>
    {roster.length > rosterPreview && <button type="button" className="text-button setup-roster-more" onClick={() => setShowAll(!showAll)}>{showAll ? 'Show fewer' : `Show all (${roster.length})`}</button>}
    {adding && <div ref={addForm} className="setup-add-form setting-stack">
      <label className="setting-row"><span className="setting-label">New player name</span><input autoFocus value={newName} maxLength={100} onChange={event => { setNewName(event.target.value); setDifferentPerson(false); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addNew(); } }} /></label>
      {duplicate && <div className="callout callout-warning" role="status"><p><strong>{(rosterMatch?.display_name ?? newMatch?.name)} is already on the roster.</strong> Select them unless this is a different person.</p><button type="button" onClick={chooseExisting}>Select {rosterMatch?.display_name ?? newMatch?.name}</button><label className="check"><input type="checkbox" checked={differentPerson} onChange={event => setDifferentPerson(event.target.checked)} />Add as a different person</label></div>}
      <div className="setup-add-actions"><button type="button" onClick={closeAdd}>Cancel</button><button type="button" className="primary" disabled={!newName.trim() || (duplicate && !differentPerson)} onClick={addNew}>Add to roster</button></div>
    </div>}
  </section>;
  return <form className="sheet-form" onSubmit={submit}><div className="form-body"><fieldset className="setting-rows setting-stack setting-fieldset" disabled={closed}>
    <label className="setting-row"><span className="setting-label">Session name</span><input value={draft.value.name} onChange={event => draft.update({ ...draft.value, name: event.target.value })} required maxLength={100} /></label>
    <label className="setting-row"><span className="setting-label">Session date</span><input type="date" value={draft.value.played_on} onChange={event => draft.update({ ...draft.value, played_on: event.target.value })} required /></label>
    <div className="setting-pair"><label className="setting-row"><span className="setting-label">Currency</span><select aria-label="Currency" value={draft.value.currency} disabled={!creating} onChange={event => draft.update({ ...draft.value, currency: event.target.value })}>{['USD', 'JPY', 'CAD', 'EUR', 'GBP', 'SGD', 'HKD', 'AUD'].map(currency => <option key={currency}>{currency}</option>)}</select>{!creating && <small>Currency is fixed after creation.</small>}</label><label className="setting-row"><span className="setting-label">Big blind</span><input ref={blindInput} aria-invalid={!!blindError} aria-describedby={blindError ? "big-blind-error" : undefined} inputMode="decimal" placeholder="Optional" value={draft.value.blind} onChange={event => { setBlindError(''); draft.update({ ...draft.value, blind: event.target.value }); }} /></label></div>
    <div className="setting-pair"><label className="setting-row"><span className="setting-label">Location</span><input list="past-locations" placeholder="Optional" value={draft.value.location} onChange={event => draft.update({ ...draft.value, location: event.target.value })} /></label><label className="setting-row"><span className="setting-label">Game</span><input list="past-games" placeholder="Optional" value={draft.value.game} onChange={event => draft.update({ ...draft.value, game: event.target.value })} /></label></div>
  </fieldset>{rosterSection}<datalist id="past-locations">{suggestions.locations.map(location => <option key={location}>{location}</option>)}</datalist><datalist id="past-games">{suggestions.games.map(game => <option key={game}>{game}</option>)}</datalist><ErrorText id="big-blind-error" text={blindError} />{closed && <p className="callout">Reopen this session to change its settings.</p>}</div><footer className="form-actions"><ErrorText text={draft.error || error} /><button className="primary wide" disabled={busy || !draft.ready || closed}>{creating ? 'Create session' : 'Save settings'}</button></footer></form>;
}
export function DeletedSessions({ choose }: { choose: (id: string | null, notice?: string) => void }) {
  const { client, online, update } = useClient();
  const [deleted, setDeleted] = useState<DeletedSession[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const deletedGeneration = useRef(0);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState('');
  useFormBusy(restoring !== null);
  useEffect(() => {
    let active = true;
    if (!online || !client) return;
    const generation = ++deletedGeneration.current;
    setError('');
    void listDeletedSessions(client).then(result => { if (active && client.isCurrent() && generation === deletedGeneration.current) { setDeleted(result.sessions); setNext(result.next); } }).catch(() => {});
    return () => { active = false; };
  }, [online, client]);
  async function more() {
    if (!client || !next || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const generation = deletedGeneration.current;
    setLoadingMore(true); setError('');
    try {
      const result = await listDeletedSessions(client, next);
      if (!client.isCurrent() || generation !== deletedGeneration.current) return;
      setDeleted(current => { const seen = new Set(current.map(item => item.id)); return [...current, ...result.sessions.filter(item => !seen.has(item.id))]; });
      setNext(result.next);
    } catch (problem) { if (client.isCurrent() && generation === deletedGeneration.current) setError(problem instanceof Error ? problem.message : 'Could not load deleted sessions'); }
    finally { loadingMoreRef.current = false; if (client.isCurrent()) setLoadingMore(false); }
  }
  async function restore(session: DeletedSession) {
    if (restoring) return;
    deletedGeneration.current++;
    setRestoring(session.id); setError('');
    try {
      const result = await client!.api<SessionState>(`/api/sessions/${session.id}/restore`, 'POST', { op_id: crypto.randomUUID() });
      if (!client!.isCurrent()) return;
      setDeleted(current => current.filter(item => item.id !== session.id));
      update(result); choose(session.id, `Restored ${session.name}`);
    } catch (problem) { if (client!.isCurrent()) { setError(problem instanceof Error ? problem.message : 'Could not restore session'); setRestoring(null); } }
  }
  if (!deleted.length) return null;
  return <details className="recover-list" data-testid="recently-deleted-sessions" onToggle={event => { const details = event.currentTarget; if (details.open) requestAnimationFrame(() => (details.querySelector('button') ?? details).scrollIntoView({ block: 'center' })); }}><summary>{next ? 'Recently deleted' : `Recently deleted (${deleted.length})`}</summary><ul>{deleted.map(session => <li key={session.id}><span className="recover-name" title={session.name}>{sessionLabel(session)}</span><button type="button" aria-label={`Restore ${session.name}`} disabled={restoring !== null || !online} onClick={() => { void restore(session); }}>{restoring === session.id ? 'Restoring…' : 'Restore'}</button></li>)}</ul>{next && <button type="button" className="text-button" disabled={loadingMore || !online} onClick={() => { void more(); }}>{loadingMore ? 'Loading…' : 'Load more deleted sessions'}</button>}<ErrorText text={error} /></details>;
}
export function HistorySheet({ choose }: { choose: (id: string | null, notice?: string) => void }) {
  const { banker, client, open, state, online } = useClient();
  const api = client!.api;
  const [search, setSearch] = useState('');
  const settledSearch = useDebouncedSearch(search, 150);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [openSessions, setOpenSessions] = useState<SessionSummary[]>([]);
  const [cache, setCache] = useState<{ bankerId: string; sessions: SessionSummary[] } | null>(null);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [openLoaded, setOpenLoaded] = useState(false);
  const [error, setError] = useState('');
  const [before, setBefore] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const sessionGeneration = useRef(0);
  useEffect(() => {
    let active = true;
    void listSnapshots(banker!.id).then(saved => {
      if (active && client!.isCurrent()) setCache({ bankerId: banker!.id, sessions: saved.map(value => ({ ...value.session, revision: value.revision })).sort((left, right) => right.played_on.localeCompare(left.played_on) || right.id.localeCompare(left.id)) });
    }).catch(problem => { if (active && client!.isCurrent()) setError(problem.message); });
    return () => { active = false; };
  }, [banker!.id, client, online]);
  useEffect(() => {
    let active = true;
    const generation = ++sessionGeneration.current;
    setHistoryLoaded(false); setBefore(null); setError(''); setLoadingMore(false); loadingMoreRef.current = false;
    if (!online) return;
    void api<{ sessions: SessionSummary[]; next: string | null }>(`/api/sessions?q=${encodeURIComponent(settledSearch)}`).then(result => { if (active && client!.isCurrent() && generation === sessionGeneration.current) { setSessions(result.sessions); setBefore(result.next); setHistoryLoaded(true); } }).catch(error => { if (active && client!.isCurrent() && generation === sessionGeneration.current) setError(error.message); });
    return () => { active = false; };
  }, [settledSearch, online, client]);
  useEffect(() => {
    let active = true;
    setOpenLoaded(false);
    if (!online) return;
    async function loadOpen() {
      let cursor: string | null = null;
      const all: SessionSummary[] = [];
      do {
        const result: { sessions: SessionSummary[]; next: string | null } = await api(`/api/sessions?status=open${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`);
        if (!active || !client!.isCurrent()) return;
        all.push(...result.sessions); setOpenSessions([...all]); cursor = result.next;
      } while (cursor);
      setOpenLoaded(true);
    }
    void loadOpen().catch(problem => { if (active && client!.isCurrent()) setError(problem.message); });
    return () => { active = false; };
  }, [online, client]);
  const known = new Map<string, SessionSummary>();
  const cached = (cache?.bankerId === banker!.id ? cache.sessions : []).filter(session => !online || (session.status === 'open' ? !openLoaded : !historyLoaded));
  for (const session of [...cached, ...(online ? [...sessions, ...openSessions] : []), ...(state ? [{ ...state.session, revision: state.revision }] : [])]) {
    const prior = known.get(session.id);
    if (!prior || BigInt(session.revision) >= BigInt(prior.revision)) known.set(session.id, session);
  }
  const current = state?.session;
  const choices = [...known.values()].filter(session => session.name.toLowerCase().includes(search.toLowerCase()));
  const pinned = choices.filter(session => session.id === current?.id || session.status === 'open').sort((left, right) => Number(right.id === current?.id) - Number(left.id === current?.id));
  const historical = choices.filter(session => !pinned.some(item => item.id === session.id));
  const months = [...new Set(historical.map(session => session.played_on.slice(0, 7)))];
  async function more() {
    if (!before || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const generation = sessionGeneration.current;
    setLoadingMore(true); setError('');
    try {
      const result = await api<{ sessions: SessionSummary[]; next: string | null }>(`/api/sessions?q=${encodeURIComponent(settledSearch)}&before=${encodeURIComponent(before)}`);
      if (!client!.isCurrent() || generation !== sessionGeneration.current) return;
      setSessions(current => { const seen = new Set(current.map(session => session.id)); return [...current, ...result.sessions.filter(session => !seen.has(session.id))]; });
      setBefore(result.next);
    } catch (problem) { if (client!.isCurrent() && generation === sessionGeneration.current) setError(problem instanceof Error ? problem.message : 'Could not load more sessions'); }
    finally { loadingMoreRef.current = false; setLoadingMore(false); }
  }
  function choice(session: SessionSummary) {
    const isCurrent = state?.session.id === session.id;
    return <li key={session.id}><button className="session-choice" data-testid={`session-tab-${session.id}`} aria-current={isCurrent ? 'true' : undefined} onClick={() => choose(session.id)}><span className="session-choice-text"><span className="session-choice-name">{session.name}</span><small>{isCurrent && <span className="session-current">Current · </span>}{sessionDate(session.played_on)} · {session.status === 'closed' ? 'Closed' : 'Open'} · {session.currency}</small></span><ChevronRightIcon /></button></li>;
  }
  return <><label className="picker-search"><span className="sr-only">Search sessions</span><input type="search" enterKeyHint="search" placeholder="Search sessions" data-autofocus="false" value={search} onChange={event => setSearch(event.target.value)} /></label>{!online && <p className="picker-status" role="status">Offline · saved sessions on this device</p>}{pinned.length > 0 && <section className="picker-section" aria-label="Current and open sessions"><h3>Current and open sessions</h3><ul className="choice-list session-list">{pinned.map(choice)}</ul></section>}{months.map(month => <section className="picker-section" key={month}><h3>{new Date(`${month}-01T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</h3><ul className="choice-list session-list">{historical.filter(session => session.played_on.startsWith(month)).map(choice)}</ul></section>)}{!choices.length && <p className="picker-empty">No matching sessions.</p>}{online && before && <button className="wide" disabled={loadingMore} onClick={() => { setError(''); void more(); }}>Load more sessions</button>}<ErrorText text={error} /><DeletedSessions choose={choose} /><div className="sticky-action"><button className="primary wide" data-initial-focus onClick={() => open({ kind: 'new' })}>New session</button></div></>;

}
export function MenuSheet() {
  const { banker, state, pending, open, notify } = useClient();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null);
  useFormBusy(busy);
  useEffect(() => { if (confirming) panel.current?.focus(); }, [confirming]);
  const session = state!.session;
  const path = `/api/sessions/${session.id}/delete`;
  async function remove() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await enqueue({ banker_id: banker!.id, session_id: session.id, path, body: { op_id: crypto.randomUUID() }, label: `Delete session · ${session.name}` });
      notify('Not saved yet'); open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not delete session'); setBusy(false); }
  }
  if (confirming) return <section className="confirmation-panel" role="alertdialog" aria-label="Delete session" tabIndex={-1} ref={panel}><h3>Delete {session.name}?</h3><p>It disappears from history and reports, and its viewer link stops working.</p>{(state!.totals.owed_to_banker_minor !== '0' || state!.totals.owed_by_banker_minor !== '0') && <p className="warning">Not settled yet: {[state!.totals.owed_to_banker_minor !== '0' ? `${money(state!.totals.owed_to_banker_minor, session.currency)} owed to you` : '', state!.totals.owed_by_banker_minor !== '0' ? `${money(state!.totals.owed_by_banker_minor, session.currency)} you owe` : ''].filter(Boolean).join(', ')}. These amounts leave player balances until you restore the session.</p>}<ErrorText text={error} /><div className="confirm-actions"><button type="button" disabled={busy} onClick={() => setConfirming(false)}>Keep session</button><button type="button" className="danger" disabled={busy} onClick={() => { void remove(); }}>Confirm delete</button></div></section>;
  const readiness = closeReadiness(state!, pending);
  const discrepancy = readiness.discrepancy ?? '0';
  const closeHint = readiness.waiting.length ? 'Close is blocked: save or discard unsaved entries first.' : readiness.blockers.length ? `Close is blocked: cash out ${readiness.blockers.length} ${readiness.blockers.length === 1 ? 'player' : 'players'} first.` : discrepancy !== '0' ? `Close will ask you to accept ${money(String(BigInt(discrepancy) < 0n ? -BigInt(discrepancy) : BigInt(discrepancy)), session.currency)} ${BigInt(discrepancy) < 0n ? 'short' : 'over'}.` : '';
  const closeHintWarns = readiness.waiting.length > 0 || (!readiness.blockers.length && discrepancy !== '0');
  return <><div className="menu-list"><button onClick={() => open({ kind: 'settings' })}><span>Session settings</span><ChevronRightIcon /></button><button onClick={() => open({ kind: 'timing' })}><span>Correct times</span><ChevronRightIcon /></button><button onClick={() => open({ kind: 'share' })}><span>Share session</span><ChevronRightIcon /></button>{session.status === 'open' ? <><button data-testid="session-close" onClick={() => open({ kind: 'close' })}><span>Close session</span><ChevronRightIcon /></button>{closeHint && <p className={`hint menu-hint${closeHintWarns ? ' warning-text' : ''}`}>{closeHint}</p>}</> : <button onClick={() => open({ kind: 'reopen' })}><span>Reopen session</span><ChevronRightIcon /></button>}</div><div className="menu-list menu-danger">{pending.some(item => item.path === path) ? <p className="hint">Delete not saved yet</p> : <button className="danger" onClick={() => setConfirming(true)}>Delete session</button>}</div></>;
}
function closeReadiness(state: SessionState, pending: { session_id: string | null }[]) {
  const waiting = pending.filter(item => item.session_id === state.session.id);
  const blockers = state.players.filter(player => player.state === 'playing' || (player.state === 'seated' && (player.payment_in_minor !== '0' || player.payment_out_minor !== '0' || player.expense_minor !== '0')));
  return { waiting, blockers, discrepancy: state.totals.discrepancy_minor };
}
export function CloseSheet() {
  const { banker, state, pending, mutate, open, notify } = useClient();
  const { waiting, blockers, discrepancy } = closeReadiness(state!, pending);
  const [acceptedRevision, setAcceptedRevision] = useState<string | null>(null);
  const accepted = acceptedRevision === state!.revision;
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const scroller = bar?.closest<HTMLElement>('.sheet-fields');
    if (!bar || !scroller || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { scroller.style.scrollPaddingBottom = `${bar.offsetHeight + 16}px`; });
    observer.observe(bar);
    return () => { observer.disconnect(); scroller.style.scrollPaddingBottom = ''; };
  }, [bar]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);

  async function close() {
    setBusy(true); setError('');
    try {
      if ((await listOutbox(banker!.id)).some(item => item.session_id === state!.session.id)) throw new Error('Save or discard the entries marked Not saved yet before closing.');
      await mutate(`/api/sessions/${state!.session.id}/close`, { op_id: crypto.randomUUID(), expected_revision: state!.revision, ...(discrepancy && discrepancy !== '0' ? { accept_discrepancy_minor: discrepancy } : {}) }); notify('Session closed'); open(null); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not close session'); setBusy(false); }
  }
  const discrepancyMinor = BigInt(discrepancy ?? '0');
  const discrepancyUnder = discrepancyMinor < 0n;
  const discrepancyMagnitude = money(String(discrepancyUnder ? -discrepancyMinor : discrepancyMinor), state!.session.currency);
  const reason = waiting.length > 0 ? 'Save or discard unsaved entries first' : blockers.length > 0 ? `Cash out ${blockers.length} ${blockers.length === 1 ? 'player' : 'players'} first` : discrepancy !== '0' && !accepted ? 'Accept the discrepancy first' : '';
  const outstanding = BigInt(state!.totals.owed_to_banker_minor) !== 0n || BigInt(state!.totals.owed_by_banker_minor) !== 0n ? `Outstanding payments stay open after closing: ${[BigInt(state!.totals.owed_to_banker_minor) !== 0n && `players owe ${money(state!.totals.owed_to_banker_minor, state!.session.currency)}`, BigInt(state!.totals.owed_by_banker_minor) !== 0n && `bank owes ${money(state!.totals.owed_by_banker_minor, state!.session.currency)}`].filter(Boolean).join(', ')}.` : '';
  return <>{waiting.length > 0 && <p className="warning">{waiting.length} {waiting.length === 1 ? 'entry is' : 'entries are'} not saved yet. Save or discard them before closing. They are excluded from these totals.</p>}{blockers.length ? <><p className="close-lead">Cash out everyone with entries before closing.</p><ul className="close-blockers">{blockers.map(player => <li key={player.id}><button className="close-blocker" aria-label={`Cash out ${player.display_name}`} onClick={() => open({ kind: 'cash_out', player: player.id })}><span><strong>{player.display_name}</strong><small>{player.state === 'playing' ? 'Still playing' : 'Not cashed out'}</small></span><span className="close-blocker-action">Cash out</span></button></li>)}</ul></> : discrepancy === '0' ? <div className="callout callout-ok"><p>Everyone has cashed out and the chip totals match. Close as balanced.</p></div> : <div className="callout callout-warning"><p>Chips returned and chips bought differ: <strong><span className="money-value">{discrepancyMagnitude}</span> {discrepancyUnder ? 'short' : 'over'}</strong>. This chip discrepancy stays in the closed recap. Payments do not change it.</p><label className="check"><input type="checkbox" checked={accepted} onChange={event => setAcceptedRevision(event.target.checked ? state!.revision : null)} /><span>Accept <span className="money-value">{discrepancyMagnitude}</span> {discrepancyUnder ? 'short' : 'over'}</span></label></div>}<div className="sticky-action" ref={setBar}><ErrorText text={error} />{reason && <p className="hint close-reason" id="close-reason">{reason}</p>}{outstanding && <p className="hint close-outstanding warning-text">{outstanding}</p>}<button className="primary wide" aria-describedby={reason ? 'close-reason' : undefined} disabled={busy || waiting.length > 0 || blockers.length > 0 || (discrepancy !== '0' && !accepted)} onClick={() => { void close(); }}>Close session</button></div></>;
}
export function ReopenSheet() {
  const { banker, state, open } = useClient();
  const draft = useDraft(draftKey(banker!.id, state!.session.id, 'reopen'), { op_id: crypto.randomUUID(), reason: '' });
  const reason = draft.value.reason;
  const setReason = (reason: string) => draft.update({ ...draft.value, reason });
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  const [error, setError] = useState('');
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  return <form className="sheet-form" onSubmit={event => { event.preventDefault(); if (busy) return; setBusy(true); void draft.submit(`/api/sessions/${state!.session.id}/reopen`, { op_id: draft.value.op_id, reason }, 'POST').then(async () => { open(null); }).catch(problem => { setError(problem.message); setBusy(false); }); }}><div className="form-body"><div className="callout"><p>Reopening removes this session from cumulative results until you close it again. The timer's end stays recorded; correct timing if play resumes.</p></div><label>Reason<input value={reason} onChange={event => setReason(event.target.value)} required /></label><ErrorText text={draft.error || error} /></div><footer className="form-actions"><button className="primary wide" disabled={busy}>Reopen session</button></footer></form>;
}
export function TimingSheet() {
  const { banker, state, open } = useClient();
  const draft = useDraft(draftKey(banker!.id, state!.session.id, 'timing'), { op_id: crypto.randomUUID(), start: localInputTime(state!.session.started_at), end: localInputTime(state!.session.ended_at) });
  const { start, end } = draft.value;
  const setStart = (start: string) => draft.update({ ...draft.value, start });
  const setEnd = (end: string) => draft.update({ ...draft.value, end });
  const [error, setError] = useState('');
  const [timeError, setTimeError] = useState('');
  const endInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setError(''); setTimeError('');
    const started = new Date(start), ended = end ? new Date(end) : null;
    if (Number.isNaN(started.getTime()) || (ended && (Number.isNaN(ended.getTime()) || ended < started))) {
      setTimeError('End must be at or after a valid start. Correct these times.'); endInput.current?.focus(); return;
    }
    setBusy(true);
    void draft.submit(`/api/sessions/${state!.session.id}/timing`, { op_id: draft.value.op_id, started_at: started.toISOString(), ended_at: ended?.toISOString() ?? null }, 'PATCH').then(() => open(null)).catch(problem => { setError(problem.message); setBusy(false); });
  }
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  const timingEvents = state!.events.filter(event => event.kind === 'timer_started' || event.kind === 'timing_corrected' || event.kind === 'closed');
  return <form className="sheet-form" onSubmit={submit}><div className="form-body"><div className="setting-rows"><label className="setting-row"><span className="setting-label">Started at</span><input type="datetime-local" step="1" value={start} onChange={event => setStart(event.target.value)} required /></label><label className="setting-row"><span className="setting-label">Ended at</span><input ref={endInput} aria-invalid={!!timeError} aria-describedby={timeError ? "timing-end-error" : undefined} type="datetime-local" step="1" value={end} onChange={event => { setTimeError(''); setEnd(event.target.value); }} /></label></div><ErrorText id="timing-end-error" text={timeError} /><p className="hint">Leave Ended at blank to keep timing. Corrections must include the recorded entry times.</p>{state!.session.status === 'closed' && <p className="callout">Reopen this session before correcting its timing.</p>}<h3 className="form-group-label">Timing history</h3>{timingEvents.length ? <ul className="event-list timing-history">{timingEvents.map(event => <li key={event.id}><strong>{event.kind === 'timer_started' ? 'Timer started' : event.kind === 'closed' ? 'Timer stopped at close' : 'Timing corrected'}</strong><small>{new Date(event.created_at).toLocaleString()}</small><TimingEvent detail={event.detail} /></li>)}</ul> : <p className="hint">No timing recorded yet.</p>}</div><footer className="form-actions"><ErrorText text={draft.error || error} /><button className="primary wide" disabled={busy || state!.session.status === 'closed'}>Save timing</button></footer></form>;
}
export function ShareSheet() {
  const { state, mutate } = useClient();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<'rotate' | 'disable' | null>(null);
  const [copyOnEnable, setCopyOnEnable] = useState(false);
  const confirmPanel = useRef<HTMLElement>(null);
  const heldCopy = useRef<{ resolve: (blob: Blob) => void; reject: (reason: unknown) => void } | null>(null);
  const selfRejected = useRef(false);
  useFormBusy(busy);
  const token = state!.session.share_token;
  const link = token ? `${location.origin}/v/${token}` : '';
  useEffect(() => { setNotice(''); }, [token]);
  function selectable() { setNotice('Select the viewer link and copy it.'); }
  function copyLink() {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') { selectable(); return; }
    void navigator.clipboard.writeText(link).then(() => setNotice('Link copied')).catch(selectable);
  }
  function beginCopy() {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.write !== 'function') return;
    let resolve: (blob: Blob) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const data = new Promise<Blob>((done, fail) => { resolve = done; reject = fail; });
    const held = { resolve, reject };
    heldCopy.current = held;
    void navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })]).then(() => setNotice('Link copied')).catch(() => { if (selfRejected.current) { selfRejected.current = false; return; } heldCopy.current = null; if (link) selectable(); });
  }
  useEffect(() => () => { selfRejected.current = true; heldCopy.current?.reject(new Error('closed')); heldCopy.current = null; }, []);
  useEffect(() => {
    if (!copyOnEnable || !link) return;
    setCopyOnEnable(false);
    const held = heldCopy.current;
    if (held) { heldCopy.current = null; held.resolve(new Blob([link], { type: 'text/plain' })); return; }
    copyLink();
  }, [copyOnEnable, link]);
  useEffect(() => { if (confirmation) confirmPanel.current?.focus(); }, [confirmation]);
  async function action(action: string) {
    setBusy(true); setError('');
    try { await mutate(`/api/sessions/${state!.session.id}/share`, { op_id: crypto.randomUUID(), action }); setConfirmation(null); return true; }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not change sharing'); return false; }
    finally { setBusy(false); }
  }
  async function enableSharing() {
    setNotice('');
    beginCopy();
    if (await action('enable')) setCopyOnEnable(true);
    else {
      const held = heldCopy.current;
      heldCopy.current = null;
      if (held) { selfRejected.current = true; held.reject(new Error('Sharing was not enabled')); }
      setCopyOnEnable(false);
    }
  }
  return <><p className="sheet-intro">Anyone with this private link can view this session. It does not expose your account or other sessions.</p>{link ? <><label className="share-link">Viewer link<input readOnly value={link} ref={element => { if (element) element.scrollLeft = 0; }} onFocus={event => { event.currentTarget.scrollLeft = 0; }} /></label>{confirmation ? <section className="confirmation-panel" role="alertdialog" aria-label={confirmation === 'rotate' ? 'Rotate viewer link' : 'Disable viewer link'} tabIndex={-1} ref={confirmPanel}><h3>{confirmation === 'rotate' ? 'Replace this viewer link?' : 'Turn off viewer access?'}</h3><p>{confirmation === 'rotate' ? 'Everyone using the old link will lose access. Share the new link to let them view this session again.' : 'Everyone using this link will lose access to this session.'}</p><div className="confirm-actions"><button disabled={busy} onClick={() => setConfirmation(null)}>{confirmation === 'rotate' ? 'Keep link' : 'Keep sharing'}</button><button className="danger" disabled={busy || state!.session.status === 'closed'} onClick={() => { void action(confirmation); }}>{confirmation === 'rotate' ? 'Confirm rotate' : 'Confirm disable'}</button></div></section> : <div className="share-actions"><button className="primary wide" onClick={copyLink}>Copy link</button><button className="wide" disabled={busy || state!.session.status === 'closed'} onClick={() => { setNotice(''); setConfirmation('rotate'); }}>Rotate link</button><p className="hint">Rotating makes the old link stop working.</p><button className="quiet-danger" disabled={busy || state!.session.status === 'closed'} onClick={() => { setNotice(''); setConfirmation('disable'); }}>Disable sharing</button></div>}</> : <button className="primary wide" disabled={busy || state!.session.status === 'closed'} onClick={() => { void enableSharing(); }}>Enable sharing</button>}{state!.session.status === 'closed' && <p className="callout">Reopen the session to change sharing.</p>}{notice && <p className="share-notice" role="status">{notice}</p>}<ErrorText text={error} /></>;
}

function TimingEvent({ detail }: { detail: Record<string, unknown> }) {
  const old = (detail.old ?? {}) as { started_at?: string | null; ended_at?: string | null };
  const next = (detail.new ?? {}) as { started_at?: string | null; ended_at?: string | null };
  const readable = (value: string | null | undefined) => value ? new Date(value).toLocaleString() : 'Not recorded';
  return <>{next.started_at !== undefined && <p className="hint">Start {readable(next.started_at)}. Previously {readable(old.started_at)}.</p>}{next.ended_at !== undefined && <p className="hint">End {readable(next.ended_at)}. Previously {readable(old.ended_at)}.</p>}</>;
}
