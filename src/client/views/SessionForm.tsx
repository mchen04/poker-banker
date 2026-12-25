import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type Ref } from 'react';
import { parseMoney } from '../../domain/money';
import type { SessionState } from '../../domain/session';
import { draftKey } from '../data';
import { decimal, DraftRecovery, ErrorText, revealField, useClient, useDraft, useFormBusy } from './common';
import { playerLabels } from './Seats';
import { CheckIcon, FieldGroup, PlusIcon, ReadingField, ReadingSection, ReadingSurface, StatusText } from './ui';

type SetupPlayer = { temp_id: string; name: string; op_id: string; selected: boolean };
type RosterPlayer = { id: string; display_name: string };
type SeatPlan = { session: SessionState | null; ids: string[]; ops: Record<string, string>; fresh: SetupPlayer[]; total: number };

export type SessionFormStatus = {
  phase: 'restoring' | 'recovery' | 'editing' | 'seating';
  ready: boolean;
  busy: boolean;
  canSubmit: boolean;
};

export type SessionFormBodyProps = {
  creating: boolean;
  created: (state: SessionState) => void;
  layout?: 'sheet' | 'inline';
  formId?: string;
  formRef?: Ref<HTMLFormElement>;
  showSubmit?: boolean;
  headingLevel?: 'h2' | 'h3';
  rosterHint?: string;
  onStatusChange?: (status: SessionFormStatus) => void;
};

const CURRENCIES = ['USD', 'JPY', 'CAD', 'EUR', 'GBP', 'SGD', 'HKD', 'AUD'] as const;
const ROSTER_PREVIEW = 12;
const nameKey = (name: string) => name.trim().normalize('NFKC').toLowerCase();

export function SessionForm({ creating, created }: { creating: boolean; created: (state: SessionState) => void }) {
  const { open } = useClient();
  return <SessionFormBody creating={creating} layout="sheet" created={result => { created(result); open(null); }} />;
}

export function SessionFormBody({
  creating,
  created,
  layout = 'sheet',
  formId,
  formRef,
  showSubmit = true,
  headingLevel,
  rosterHint,
  onStatusChange,
}: SessionFormBodyProps) {
  const { banker, state, client } = useClient();
  const api = client!.api;
  const initial = {
    op_id: crypto.randomUUID(),
    name: creating ? '' : state!.session.name,
    played_on: creating ? new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) : state!.session.played_on,
    currency: creating ? 'USD' : state!.session.currency,
    location: creating ? '' : state!.session.location ?? '',
    game: creating ? '' : state!.session.game ?? '',
    blind: creating ? '' : state!.session.big_blind_minor ? decimal(state!.session.big_blind_minor, state!.session.currency) : '',
    roster_ids: [] as string[],
    roster_ops: {} as Record<string, string>,
    new_players: [] as SetupPlayer[],
  };
  const draft = useDraft(draftKey(banker!.id, creating ? 'new' : state!.session.id, creating ? 'new-session' : 'settings'), initial);
  const [suggestions, setSuggestions] = useState<{ locations: string[]; games: string[] }>({ locations: [], games: [] });
  const [roster, setRoster] = useState<RosterPlayer[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [differentPerson, setDifferentPerson] = useState(false);
  const [seatPending, setSeatPending] = useState<SeatPlan | null>(null);
  const plan = useRef<SeatPlan | null>(null);
  const [error, setError] = useState('');
  const [blindError, setBlindError] = useState('');
  const blindInput = useRef<HTMLInputElement>(null);
  const newNameInput = useRef<HTMLInputElement>(null);
  const addForm = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);

  useEffect(() => {
    let active = true;
    void api<typeof suggestions>('/api/suggestions')
      .then(result => { if (active && client!.isCurrent()) setSuggestions(result); })
      .catch(() => {});
    return () => { active = false; };
  }, [api, client]);

  const [rosterStatus, setRosterStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [rosterError, setRosterError] = useState('');
  const [rosterAttempt, setRosterAttempt] = useState(0);
  const retryRoster = () => setRosterAttempt(attempt => attempt + 1);

  useEffect(() => {
    if (!creating) return;
    const refresh = () => setRosterAttempt(attempt => attempt + 1);
    window.addEventListener('pb-roster', refresh);
    return () => window.removeEventListener('pb-roster', refresh);
  }, [creating]);

  useEffect(() => {
    if (!creating) return;
    let active = true;
    setRosterStatus('loading'); setRosterError('');
    void api<{ players: RosterPlayer[] }>('/api/players?minimal=1')
      .then(result => { if (active && client!.isCurrent()) { setRoster(result.players); setRosterStatus('loaded'); } })
      .catch(problem => { if (active && client!.isCurrent()) { setRosterError(problem instanceof Error ? problem.message : 'Could not load saved players.'); setRosterStatus('error'); } });
    return () => { active = false; };
  }, [api, client, creating, rosterAttempt]);

  const closed = !creating && state!.session.status === 'closed';
  const phase: SessionFormStatus['phase'] = !draft.ready
    ? 'restoring'
    : draft.submitted
      ? 'recovery'
      : creating && seatPending?.session
        ? 'seating'
        : 'editing';
  const canSubmit = phase === 'editing' && !busy && draft.ready && !closed;

  const statusCallback = useRef(onStatusChange);
  statusCallback.current = onStatusChange;
  // Sync status on commit so an inline host observes busy/recovery before async IndexedDB notifications arrive.
  useLayoutEffect(() => {
    statusCallback.current?.({ phase, ready: draft.ready, busy, canSubmit });
  }, [phase, draft.ready, busy, canSubmit]);

  useEffect(() => {
    if (layout === 'inline' && blindError) revealField('big-blind-error');
  }, [layout, blindError]);

  const rosterIds = draft.value.roster_ids ?? [];
  const rosterOps = draft.value.roster_ops ?? {};
  const newPlayers = draft.value.new_players ?? [];
  const selectedCount = rosterIds.length + newPlayers.filter(player => player.selected).length;
  const allSelected = roster.length > 0 && roster.every(player => rosterIds.includes(player.id));
  const visible = showAll ? roster : roster.filter((player, index) => index < ROSTER_PREVIEW || rosterIds.includes(player.id));
  const labelOf = playerLabels(roster);
  const typedKey = nameKey(newName);
  const rosterMatches = typedKey ? roster.filter(player => nameKey(player.display_name) === typedKey) : [];
  const newMatches = typedKey ? newPlayers.filter(player => nameKey(player.name) === typedKey) : [];
  const duplicate = rosterMatches.length > 0 || newMatches.length > 0;

  useEffect(() => {
    if (!adding) return;
    newNameInput.current?.focus();
    addForm.current?.scrollIntoView({ block: 'nearest' });
  }, [adding]);

  useEffect(() => {
    if (adding && duplicate) addForm.current?.scrollIntoView({ block: 'nearest' });
  }, [adding, duplicate]);

  function planFrom(value: typeof draft.value, session: SessionState | null): SeatPlan {
    const ids = [...(value.roster_ids ?? [])];
    const ops = { ...(value.roster_ops ?? {}) };
    for (const id of ids) ops[id] ??= crypto.randomUUID();
    const fresh = (value.new_players ?? []).filter(player => player.selected);
    return { session, ids, ops, fresh, total: ids.length + fresh.length };
  }

  function closeAdd() { setNewName(''); setDifferentPerson(false); setAdding(false); }

  function toggle(id: string) {
    const on = rosterIds.includes(id);
    draft.update({
      ...draft.value,
      roster_ids: on ? rosterIds.filter(value => value !== id) : [...rosterIds, id],
      roster_ops: on ? rosterOps : { ...rosterOps, [id]: rosterOps[id] ?? crypto.randomUUID() },
    });
  }

  function toggleAll() {
    if (allSelected) { draft.update({ ...draft.value, roster_ids: [] }); return; }
    const ops = { ...rosterOps };
    for (const player of roster) ops[player.id] ??= crypto.randomUUID();
    draft.update({ ...draft.value, roster_ids: roster.map(player => player.id), roster_ops: ops });
  }

  function toggleNew(tempId: string) {
    draft.update({
      ...draft.value,
      new_players: newPlayers.map(player => player.temp_id === tempId ? { ...player, selected: !player.selected } : player),
    });
  }

  function chooseExistingRoster(id: string) {
    if (!rosterIds.includes(id)) toggle(id);
    closeAdd();
  }

  function chooseExistingNew(tempId: string) {
    const match = newPlayers.find(player => player.temp_id === tempId);
    if (match && !match.selected) toggleNew(tempId);
    closeAdd();
  }

  function addNew() {
    const name = newName.trim();
    if (!name || (duplicate && !differentPerson)) return;
    draft.update({
      ...draft.value,
      new_players: [...newPlayers, { temp_id: crypto.randomUUID(), name, op_id: crypto.randomUUID(), selected: true }],
    });
    closeAdd();
  }

  async function seat(target: SeatPlan) {
    const id = target.session!.session.id;
    while (target.ids.length) {
      const playerId = target.ids[0]!;
      target.ops[playerId] ??= crypto.randomUUID();
      const next = await api<SessionState>(`/api/sessions/${id}/players`, 'POST', { op_id: target.ops[playerId], player_id: playerId });
      if (!client!.isCurrent()) return null;
      target.session = next;
      target.ids = target.ids.slice(1);
    }
    while (target.fresh.length) {
      const player = target.fresh[0]!;
      const next = await api<SessionState>(`/api/sessions/${id}/players`, 'POST', { op_id: player.op_id, new_player_name: player.name });
      if (!client!.isCurrent()) return null;
      target.session = next;
      target.fresh = target.fresh.slice(1);
    }
    return target.session!;
  }

  async function finish(target: SeatPlan) {
    plan.current = target;
    try {
      const final = target.ids.length || target.fresh.length ? await seat(target) : target.session!;
      if (!final || !client!.isCurrent()) return;
      plan.current = null; setSeatPending(null); setBusy(false);
      created(final);
    } catch (problem) {
      if (!client!.isCurrent()) return;
      const remaining: SeatPlan = { ...target, ids: [...target.ids], fresh: [...target.fresh] };
      plan.current = remaining;
      setSeatPending(remaining);
      setError(problem instanceof Error ? problem.message : 'Seating players did not finish.');
      setBusy(false);
    }
  }

  function openWithoutSeats() {
    const session = plan.current?.session ?? seatPending?.session;
    plan.current = null; setSeatPending(null); setBusy(false);
    if (session) created(session);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !draft.ready || closed) return;
    if (creating && plan.current?.session) { setBusy(true); setError(''); await finish(plan.current); return; }
    setBusy(true); setError(''); setBlindError('');
    let blind: string | null = null;
    try {
      if (draft.value.blind.trim()) {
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
      const body: Record<string, unknown> = {
        op_id: value.op_id,
        name: value.name,
        played_on: value.played_on,
        location: value.location || null,
        game: value.game || null,
        big_blind_minor: blind,
      };
      if (creating) {
        const target = planFrom(value, null);
        plan.current = target;
        target.session = await draft.submit<SessionState>('/api/sessions', { ...body, currency: value.currency });
        if (!client!.isCurrent()) return;
        await finish(target);
        return;
      }
      const result = await draft.submit<SessionState>(`/api/sessions/${state!.session.id}`, body, 'PATCH');
      if (!client!.isCurrent()) return;
      setBusy(false);
      created(result);
    } catch (problem) {
      if (!client!.isCurrent()) return;
      if (!plan.current?.session) plan.current = null;
      setError(problem instanceof Error ? problem.message : 'Could not save session');
      setBusy(false);
    }
  }

  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <StatusText role="status">Restoring draft…</StatusText>;
  if (draft.submitted) {
    return <DraftRecovery
      pending={busy}
      notice={draft.error}
      recover={() => {
        if (creating) plan.current = planFrom(draft.value, null);
        return draft.reconcile<SessionState>().catch(problem => {
          plan.current = null;
          throw problem;
        });
      }}
      recovered={result => {
        // Hold busy and seating state immediately after reconciling so the cleared draft cannot flash an editable form.
        if (creating && plan.current && (plan.current.ids.length || plan.current.fresh.length)) {
          const next: SeatPlan = { ...plan.current, session: result };
          plan.current = next;
          setSeatPending(next);
          setBusy(true);
          setError('');
          void finish(next);
        } else {
          plan.current = null;
          created(result);
        }
      }}
    />;
  }

  if (creating && seatPending?.session) {
    const remainingCount = seatPending.ids.length + seatPending.fresh.length;
    const seatedCount = Math.max(0, seatPending.total - remainingCount);
    const seatingMessage = busy && !error
      ? <p className="callout" role="status"><strong>{seatPending.session.session.name} is created.</strong> Seating {remainingCount} {remainingCount === 1 ? 'player' : 'players'}… No money was recorded.</p>
      : <p className="callout callout-warning" role="alert"><strong>{seatPending.session.session.name} is created.</strong> {seatedCount} of {seatPending.total} players seated; {remainingCount} still not seated. No money was recorded.</p>;
    const seatingButtons = <>
      <button type="button" className="primary wide" disabled={busy} onClick={() => { setBusy(true); setError(''); void finish(seatPending); }}>
        {busy ? 'Seating players…' : `Seat remaining ${remainingCount === 1 ? 'player' : `${remainingCount} players`}`}
      </button>
      <button type="button" className="wide" disabled={busy} onClick={openWithoutSeats}>
        {seatedCount > 0 ? `Open session (${seatedCount} seated)` : 'Open session without players'}
      </button>
    </>;
    if (layout === 'inline') {
      return <div className="session-form-inline">{seatingMessage}<ErrorText text={error} /><div className="session-seating-actions">{seatingButtons}</div></div>;
    }
    return <div className="sheet-form"><div className="form-body">{seatingMessage}</div><footer className="form-actions"><ErrorText text={error} />{seatingButtons}</footer></div>;
  }

  const level = headingLevel ?? (layout === 'inline' ? 'h2' : 'h3');
  const firstMatchName = rosterMatches[0]?.display_name ?? newMatches[0]?.name ?? newName.trim();
  const rosterSection = creating && <ReadingSection
    level={level}
    heading={selectedCount > 0 ? `Players · ${selectedCount}` : 'Players'}
    label="Players"
    actions={roster.length > 0 ? <button type="button" className="text-button" onClick={toggleAll}>{allSelected ? 'Clear' : `Select all (${roster.length})`}</button> : undefined}
  >
    {rosterStatus === 'loading' && <StatusText role="status">Loading saved roster…</StatusText>}
    {rosterStatus === 'error' && <div className="session-roster-error">
      <ErrorText text={`Could not load saved players. ${rosterError}`.trim()} />
      <button type="button" onClick={retryRoster}>Retry loading roster</button>
    </div>}
    {rosterStatus === 'loaded' && roster.length === 0 && newPlayers.length === 0 && !rosterHint && (
      <StatusText>No saved players yet. Add someone now or after creating the session.</StatusText>
    )}
    {(visible.length > 0 || newPlayers.length > 0) && <div className="session-roster-choices">
      {visible.map(player => {
        const on = rosterIds.includes(player.id);
        return <button type="button" key={player.id} className="session-roster-choice" aria-pressed={on} data-testid={`setup-roster-${player.id}`} onClick={() => toggle(player.id)}>
          {on && <CheckIcon />}<span>{labelOf(player)}</span>
        </button>;
      })}
      {newPlayers.map(player => <button type="button" key={player.temp_id} className="session-roster-choice" aria-pressed={player.selected} aria-label={`${player.name}, new player`} data-testid={`setup-roster-${player.temp_id}`} onClick={() => toggleNew(player.temp_id)}>
        {player.selected && <CheckIcon />}<span>{player.name}</span><small className="session-roster-tag">New</small>
      </button>)}
    </div>}
    {roster.length > ROSTER_PREVIEW && <button type="button" className="text-button session-roster-more" onClick={() => setShowAll(!showAll)}>
      {showAll ? 'Show fewer' : `Show all (${roster.length})`}
    </button>}
    {!adding && <button type="button" className="text-button session-add-trigger" data-testid="setup-add-player" onClick={() => setAdding(true)}>
      <PlusIcon /><span>Add player</span>
    </button>}
    {adding && <div ref={addForm} className="session-add-panel">
      <ReadingField label="New player name">
        <input ref={newNameInput} value={newName} maxLength={100} placeholder="Name" onChange={event => { setNewName(event.target.value); setDifferentPerson(false); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addNew(); } }} />
      </ReadingField>
      {duplicate && <div className="callout callout-warning" role="status">
        <p><strong>{rosterMatches.length > 1 ? `${rosterMatches.length} players named ${newName.trim()} are already on the roster.` : `${firstMatchName} is already on the roster.`}</strong> Select them unless this is a different person.</p>
        <div className="session-duplicate-choices">
          {rosterMatches.map(match => {
            const on = rosterIds.includes(match.id);
            return <button type="button" key={match.id} onClick={() => chooseExistingRoster(match.id)}>
              {on ? `Keep ${labelOf(match)} selected` : `Select ${labelOf(match)}`}
            </button>;
          })}
          {newMatches.map(match => <button type="button" key={match.temp_id} onClick={() => chooseExistingNew(match.temp_id)}>
            {match.selected ? `Keep ${match.name} selected` : `Select ${match.name}`}
          </button>)}
        </div>
        <label className="check">
          <input type="checkbox" checked={differentPerson} onChange={event => setDifferentPerson(event.target.checked)} />
          Add as a different person
        </label>
      </div>}
      <div className="session-add-actions">
        <button type="button" onClick={closeAdd}>Cancel</button>
        <button type="button" className="primary" disabled={!newName.trim() || (duplicate && !differentPerson)} onClick={addNew}>Add to roster</button>
      </div>
    </div>}
    {rosterHint && <StatusText>{rosterHint}</StatusText>}
  </ReadingSection>;

  const body = <ReadingSurface>
    <fieldset className="session-fields" disabled={closed}>
      <FieldGroup>
        <ReadingField label="Session name">
          <input value={draft.value.name} onChange={event => draft.update({ ...draft.value, name: event.target.value })} required maxLength={100} />
        </ReadingField>
        <div className="session-field-pair">
          <ReadingField label="Session date">
            <input type="date" value={draft.value.played_on} onChange={event => draft.update({ ...draft.value, played_on: event.target.value })} required />
          </ReadingField>
          <div className="session-field-block">
            <ReadingField label="Currency">
              <select aria-label="Currency" value={draft.value.currency} disabled={!creating} onChange={event => { setBlindError(''); draft.update({ ...draft.value, currency: event.target.value }); }}>
                {CURRENCIES.map(currency => <option key={currency}>{currency}</option>)}
              </select>
            </ReadingField>
            {!creating && <StatusText>Currency is fixed after creation.</StatusText>}
          </div>
        </div>
        <div className="session-field-optional">
          <ReadingField label="Location">
            <input list="past-locations" placeholder="Optional" value={draft.value.location} onChange={event => draft.update({ ...draft.value, location: event.target.value })} />
          </ReadingField>
          <ReadingField label="Game">
            <input list="past-games" placeholder="Optional" value={draft.value.game} onChange={event => draft.update({ ...draft.value, game: event.target.value })} />
          </ReadingField>
          <div className="session-field-blind">
            <ReadingField label="Big blind">
              <input ref={blindInput} aria-invalid={!!blindError} aria-describedby={blindError ? 'big-blind-error' : undefined} inputMode="decimal" placeholder="Optional" value={draft.value.blind} onChange={event => { setBlindError(''); draft.update({ ...draft.value, blind: event.target.value }); }} />
            </ReadingField>
          </div>
        </div>
        <ErrorText id="big-blind-error" text={blindError} />
      </FieldGroup>
    </fieldset>
    {rosterSection}
    <datalist id="past-locations">{suggestions.locations.map(location => <option key={location}>{location}</option>)}</datalist>
    <datalist id="past-games">{suggestions.games.map(game => <option key={game}>{game}</option>)}</datalist>
    {closed && <p className="callout session-closed-note">Reopen this session to change its settings.</p>}
  </ReadingSurface>;

  const submitLabel = creating ? 'Create session' : 'Save settings';
  if (layout === 'inline') {
    return <form id={formId} ref={formRef} className="session-form-inline" onSubmit={submit}>
      {body}
      <ErrorText text={draft.error || error} />
      {showSubmit
        ? <button className="primary wide" disabled={!canSubmit}>{submitLabel}</button>
        : <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" disabled={!canSubmit}>{submitLabel}</button>}
    </form>;
  }

  return <form id={formId} ref={formRef} className="sheet-form" onSubmit={submit}>
    <div className="form-body">{body}</div>
    <footer className="form-actions">
      <ErrorText text={draft.error || error} />
      {showSubmit && <button className="primary wide" disabled={!canSubmit}>{submitLabel}</button>}
    </footer>
  </form>;
}
