import { useEffect, useRef, useState, type FormEvent } from 'react';
import { parseMoney } from '../../domain/money';
import { draftKey, enqueue, listOutbox } from '../data';
import type { SessionState } from '../../domain/session';
import { localInputTime } from '../clock';
import { decimal, DraftRecovery, ErrorText, money, useClient, useDraft, useFormBusy, useRevealError } from './common';
import { playerLabels } from './Seats';
import { Amount, ChevronRightIcon, FieldGroup, FlatList, FlatRow, PlayerAvatar, PlusIcon, ReadingField, ReadingSection, ReadingSurface, StatusText } from './ui';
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
    <ErrorText id="big-blind-error" text={blindError} />
    <div className="setting-pair"><label className="setting-row"><span className="setting-label">Location</span><input list="past-locations" placeholder="Optional" value={draft.value.location} onChange={event => draft.update({ ...draft.value, location: event.target.value })} /></label><label className="setting-row"><span className="setting-label">Game</span><input list="past-games" placeholder="Optional" value={draft.value.game} onChange={event => draft.update({ ...draft.value, game: event.target.value })} /></label></div>
  </fieldset>{rosterSection}<datalist id="past-locations">{suggestions.locations.map(location => <option key={location}>{location}</option>)}</datalist><datalist id="past-games">{suggestions.games.map(game => <option key={game}>{game}</option>)}</datalist>{closed && <p className="callout">Reopen this session to change its settings.</p>}</div><footer className="form-actions"><ErrorText text={draft.error || error} /><button className="primary wide" disabled={busy || !draft.ready || closed}>{creating ? 'Create session' : 'Save settings'}</button></footer></form>;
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
  return <ReadingSurface>
    <FlatList>
      <FlatRow label="Session settings" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'settings' })} />
      <FlatRow label="Correct times" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'timing' })} />
      <FlatRow label="Share session" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'share' })} />
      {session.status === 'open'
        ? <FlatRow
            label="Close session"
            accessibleName="Close session"
            testId="session-close"
            detail={closeHint ? <StatusText tone={closeHintWarns ? 'warning' : 'muted'}>{closeHint}</StatusText> : undefined}
            value={<ChevronRightIcon />}
            onOpen={() => open({ kind: 'close' })}
          />
        : <FlatRow label="Reopen session" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'reopen' })} />}
    </FlatList>
    <div className="menu-danger">
      {pending.some(item => item.path === path)
        ? <StatusText tone="warning" role="status">Delete not saved yet</StatusText>
        : <button type="button" className="quiet-danger" onClick={() => setConfirming(true)}>Delete session</button>}
    </div>
  </ReadingSurface>;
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
  const currency = state!.session.currency;
  const label = playerLabels(state!.players);
  const unsettledPlayers = state!.players.filter(player => BigInt(player.balance_minor) !== 0n);
  const discrepancyMinor = BigInt(discrepancy ?? '0');
  const discrepancyUnder = discrepancyMinor < 0n;
  const discrepancyMagnitude = money(String(discrepancyUnder ? -discrepancyMinor : discrepancyMinor), currency);
  const reason = waiting.length > 0 ? 'Save or discard unsaved entries first' : blockers.length > 0 ? `Cash out ${blockers.length} ${blockers.length === 1 ? 'player' : 'players'} first` : discrepancy !== '0' && !accepted ? 'Accept the discrepancy first' : '';
  return <>
    <ReadingSurface>
      {waiting.length > 0 && <div className="close-aside" role="status">
        <p>{waiting.length} {waiting.length === 1 ? 'entry is' : 'entries are'} not saved yet. Save or discard them before closing. They are excluded from these totals.</p>
      </div>}
      {blockers.length > 0 ? <div className="close-section" data-testid="close-blockers">
        <p className="sheet-copy">Cash out everyone with entries before closing.</p>
        <FlatList>
          {blockers.map(player => <FlatRow
            key={player.id}
            label={label(player)}
            accessibleName={`Cash out ${label(player)}`}
            detail={player.state === 'playing' ? 'Still playing' : 'Not cashed out'}
            value={<span className="close-row-action">Cash out</span>}
            onOpen={() => open({ kind: 'cash_out', player: player.id })}
          />)}
        </FlatList>
      </div> : <>
        <FlatList>
          <FlatRow label="Bought in" value={<Amount text={money(state!.totals.total_in_minor, currency)} />} />
          <FlatRow label="Cashed out" value={<Amount text={money(state!.totals.total_out_minor, currency)} />} />
        </FlatList>
        {discrepancy === '0'
          ? <div className="close-balanced">
              <h3>All chips accounted for</h3>
              <p className="sheet-copy">Everyone has cashed out and the chip totals match. Close as balanced.</p>
            </div>
          : <div className="close-mismatch">
              <div className="close-aside">
                <p><strong className="close-diff"><span className="money-value">{discrepancyMagnitude}</span> {discrepancyUnder ? 'short' : 'over'}</strong>. Chips returned and chips bought differ. This chip discrepancy stays in the closed recap. Payments do not change it.</p>
              </div>
              <label className="check close-accept">
                <input type="checkbox" checked={accepted} onChange={event => setAcceptedRevision(event.target.checked ? state!.revision : null)} />
                <span>Accept <span className="money-value">{discrepancyMagnitude}</span> {discrepancyUnder ? 'short' : 'over'}</span>
              </label>
            </div>}
      </>}
      {unsettledPlayers.length > 0 && <ReadingSection heading="Payments still open" level="h3" label="Payments still open">
        <FlatList>
          {unsettledPlayers.map(player => {
            const balance = BigInt(player.balance_minor);
            const amount = money(String(balance > 0n ? balance : -balance), currency);
            const direction = balance > 0n ? 'Owes bank' : 'Bank owes';
            const tone = balance > 0n ? 'collect' : 'pay';
            return <FlatRow
              key={player.id}
              label={label(player)}
              accessibleName={`Settle ${label(player)}, ${direction} ${amount}`}
              detail={<StatusText tone={tone}>{direction}</StatusText>}
              value={<Amount text={amount} tone={tone} />}
              onOpen={() => open({ kind: balance < 0n ? 'payment_out' : 'payment_in', player: player.id, amount: String(balance < 0n ? -balance : balance) })}
            />;
          })}
        </FlatList>
        <p className="sheet-copy">Closing does not settle these payments. They stay open after closing.</p>
      </ReadingSection>}
    </ReadingSurface>
    <div className="sticky-action" ref={setBar}>
      <ErrorText text={error} />
      {reason && <p className="hint" id="close-reason">{reason}</p>}
      <button type="button" className="primary wide" aria-describedby={reason ? 'close-reason' : undefined} disabled={busy || waiting.length > 0 || blockers.length > 0 || (discrepancy !== '0' && !accepted)} onClick={() => { void close(); }}>Close session</button>
    </div>
  </>;
}
export function ReopenSheet() {
  const { banker, state, open } = useClient();
  const draft = useDraft(draftKey(banker!.id, state!.session.id, 'reopen'), { op_id: crypto.randomUUID(), reason: '' });
  const reason = draft.value.reason;
  const setReason = (reason: string) => draft.update({ ...draft.value, reason });
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  const [error, setError] = useState('');
  const [reasonError, setReasonError] = useState('');
  const reasonInput = useRef<HTMLInputElement>(null);
  useRevealError('reopen-reason-error', reasonError);
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setError(''); setReasonError('');
    if (!reason.trim()) {
      setReasonError('Enter a reason to reopen.');
      reasonInput.current?.focus();
      return;
    }
    setBusy(true);
    void draft.submit(`/api/sessions/${state!.session.id}/reopen`, { op_id: draft.value.op_id, reason: reason.trim() }, 'POST').then(() => { open(null); }).catch(problem => { setError(problem.message); setBusy(false); });
  }
  return <form className="sheet-form" onSubmit={submit}>
    <div className="form-body">
      <ReadingSurface>
        <p className="sheet-copy">Reopening removes this session from finalized reports until you close it again. The timer’s end stays recorded; correct timing if play resumes.</p>
        <FieldGroup>
          <ReadingField label="Reason">
            <input ref={reasonInput} value={reason} placeholder="Correct an entry" maxLength={500} aria-invalid={!!reasonError} aria-describedby={reasonError ? 'reopen-reason-error' : undefined} onChange={event => { setReasonError(''); setReason(event.target.value); }} required />
          </ReadingField>
          <ErrorText id="reopen-reason-error" text={reasonError} />
        </FieldGroup>
      </ReadingSurface>
    </div>
    <footer className="form-actions">
      <ErrorText text={draft.error || error} />
      <button className="primary wide" disabled={busy}>Reopen session</button>
    </footer>
  </form>;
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
  useRevealError('timing-end-error', timeError);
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
  const closed = state!.session.status === 'closed';
  const timingEvents = state!.events.filter(event => event.kind === 'timer_started' || event.kind === 'timing_corrected' || event.kind === 'closed');
  return <form className="sheet-form" onSubmit={submit}>
    <div className="form-body">
      <ReadingSurface>
        {closed && <p className="sheet-copy">Reopen this session before correcting its timing.</p>}
        <fieldset className="timing-fieldset" disabled={closed}>
          <FieldGroup>
            <ReadingField label="Started at">
              <input type="datetime-local" step="1" value={start} onChange={event => { setTimeError(''); setStart(event.target.value); }} required />
            </ReadingField>
            <ReadingField label="Ended at">
              <input ref={endInput} aria-invalid={!!timeError} aria-describedby={timeError ? 'timing-end-error' : undefined} type="datetime-local" step="1" value={end} onChange={event => { setTimeError(''); setEnd(event.target.value); }} />
            </ReadingField>
            <ErrorText id="timing-end-error" text={timeError} />
          </FieldGroup>
        </fieldset>
        <p className="sheet-copy">Leave Ended at blank to keep timing. Corrections must include the recorded entry times.</p>
        <ReadingSection heading="Timing history" level="h3">
          {timingEvents.length
            ? <FlatList>
                {timingEvents.map(event => <FlatRow
                  key={event.id}
                  label={event.kind === 'timer_started' ? 'Timer started' : event.kind === 'closed' ? 'Timer stopped at close' : 'Timing corrected'}
                  value={<StatusText>{new Date(event.created_at).toLocaleString()}</StatusText>}
                  detail={<TimingEvent detail={event.detail} />}
                />)}
              </FlatList>
            : <StatusText>No timing recorded yet.</StatusText>}
        </ReadingSection>
      </ReadingSurface>
    </div>
    <footer className="form-actions">
      <ErrorText text={draft.error || error} />
      <button className="primary wide" disabled={busy || closed}>Save timing</button>
    </footer>
  </form>;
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
  const lines = [
    next.started_at !== undefined ? `Start ${readable(next.started_at)}. Previously ${readable(old.started_at)}.` : '',
    next.ended_at !== undefined ? `End ${readable(next.ended_at)}. Previously ${readable(old.ended_at)}.` : '',
  ].filter(Boolean);
  if (!lines.length) return null;
  return <span className="timing-changes">{lines.map((line, index) => <span key={index} className="timing-change">{line}</span>)}</span>;
}
