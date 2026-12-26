import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type Ref } from 'react';
import { parseMoney } from '../../domain/money';
import type { SessionState } from '../../domain/session';
import {
  beginReadCacheFetch, commitReadCacheFetch, draftKey, normalizeMinimalPlayers, peekReadCache,
  ROSTER_MINIMAL_CACHE_KEY, SUGGESTIONS_CACHE_KEY, type SessionSuggestions,
} from '../data';
import { decimal, DraftRecovery, ErrorText, revealField, useClient, useDraft, useFocusRefresh, useFormBusy } from './common';
import { playerLabels } from './Seats';
import { CheckIcon, FieldGroup, PlusIcon, ReadingField, ReadingSection, ReadingSurface, StatusText } from './ui';

type SetupPlayer = { temp_id: string; name: string; selected: boolean };
type RosterPlayer = { id: string; display_name: string };

export type SessionFormStatus = {
  phase: 'restoring' | 'recovery' | 'editing';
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
  const { banker, state, client, online } = useClient();
  const api = client!.api;
  const bankerId = banker!.id;
  const initial = {
    op_id: crypto.randomUUID(),
    name: creating ? '' : state!.session.name,
    played_on: creating ? new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) : state!.session.played_on,
    currency: creating ? 'USD' : state!.session.currency,
    location: creating ? '' : state!.session.location ?? '',
    game: creating ? '' : state!.session.game ?? '',
    blind: creating ? '' : state!.session.big_blind_minor ? decimal(state!.session.big_blind_minor, state!.session.currency) : '',
    roster_ids: [] as string[],
    new_players: [] as SetupPlayer[],
  };
  const draft = useDraft(draftKey(bankerId, creating ? 'new' : state!.session.id, creating ? 'new-session' : 'settings'), initial);
  const initialSuggestions = peekReadCache<SessionSuggestions>(bankerId, SUGGESTIONS_CACHE_KEY);
  const initialRoster = creating ? peekReadCache<RosterPlayer[]>(bankerId, ROSTER_MINIMAL_CACHE_KEY) : undefined;
  const [suggestions, setSuggestions] = useState<SessionSuggestions>(() => initialSuggestions ?? { locations: [], games: [] });
  const [roster, setRoster] = useState<RosterPlayer[]>(() => initialRoster ?? []);
  const [showAll, setShowAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [differentPerson, setDifferentPerson] = useState(false);
  const [error, setError] = useState('');
  const [blindError, setBlindError] = useState('');
  const blindInput = useRef<HTMLInputElement>(null);
  const newNameInput = useRef<HTMLInputElement>(null);
  const addForm = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);

  const [rosterStatus, setRosterStatus] = useState<'loading' | 'loaded' | 'error'>(() => initialRoster !== undefined ? 'loaded' : 'loading');
  const [rosterError, setRosterError] = useState('');
  const [rosterAttempt, setRosterAttempt] = useState(0);
  const hasRosterRef = useRef(initialRoster !== undefined);
  const retryRoster = () => setRosterAttempt(attempt => attempt + 1);

  useEffect(() => {
    const onCache = (event: Event) => {
      const detail = (event as CustomEvent<{ banker?: string; resource?: string; hydrated?: boolean; cleared?: boolean }> | undefined)?.detail;
      if (detail?.banker && detail.banker !== bankerId) return;
      if (detail?.cleared) {
        setSuggestions({ locations: [], games: [] });
        if (creating) { setRoster([]); hasRosterRef.current = false; setRosterStatus('loading'); }
        return;
      }
      if (detail?.hydrated || detail?.resource === SUGGESTIONS_CACHE_KEY) {
        const cached = peekReadCache<SessionSuggestions>(bankerId, SUGGESTIONS_CACHE_KEY);
        if (cached) setSuggestions(cached);
      }
      if (creating && (detail?.hydrated || detail?.resource === ROSTER_MINIMAL_CACHE_KEY)) {
        const cached = peekReadCache<RosterPlayer[]>(bankerId, ROSTER_MINIMAL_CACHE_KEY);
        if (cached !== undefined) { setRoster(cached); hasRosterRef.current = true; setRosterStatus('loaded'); setRosterError(''); }
      }
    };
    window.addEventListener('pb-cache', onCache);
    return () => window.removeEventListener('pb-cache', onCache);
  }, [bankerId, creating]);

  useFocusRefresh(online, () => setRosterAttempt(attempt => attempt + 1));

  useEffect(() => {
    if (!online) return;
    let active = true;
    const controller = new AbortController();
    const cacheToken = beginReadCacheFetch(bankerId, SUGGESTIONS_CACHE_KEY);
    void api<SessionSuggestions>('/api/suggestions', 'GET', undefined, controller.signal)
      .then(result => {
        if (!active || !client!.isCurrent()) return;
        const clean: SessionSuggestions = { locations: [...result.locations], games: [...result.games] };
        const committed = commitReadCacheFetch(cacheToken, clean);
        const resolved = committed ? clean : (peekReadCache<SessionSuggestions>(bankerId, SUGGESTIONS_CACHE_KEY) ?? clean);
        setSuggestions(resolved);
      })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [api, bankerId, client, online, rosterAttempt]);

  useEffect(() => {
    if (!creating) return;
    const refresh = () => setRosterAttempt(attempt => attempt + 1);
    window.addEventListener('pb-roster', refresh);
    return () => window.removeEventListener('pb-roster', refresh);
  }, [creating]);

  useEffect(() => {
    if (!creating) return;
    if (!online && hasRosterRef.current) return;
    let active = true;
    const controller = new AbortController();
    if (!hasRosterRef.current) setRosterStatus('loading');
    setRosterError('');
    const cacheToken = beginReadCacheFetch(bankerId, ROSTER_MINIMAL_CACHE_KEY);
    void api<{ players: RosterPlayer[] }>('/api/players?minimal=1', 'GET', undefined, controller.signal)
      .then(result => {
        if (!active || !client!.isCurrent()) return;
        const clean = normalizeMinimalPlayers(result.players);
        const committed = commitReadCacheFetch(cacheToken, clean);
        const resolved = committed ? clean : (peekReadCache<RosterPlayer[]>(bankerId, ROSTER_MINIMAL_CACHE_KEY) ?? clean);
        setRoster(resolved);
        hasRosterRef.current = true;
        setRosterStatus('loaded');
      })
      .catch(problem => {
        if (!active || !client!.isCurrent() || controller.signal.aborted) return;
        setRosterError(problem instanceof Error ? problem.message : 'Could not load saved players.');
        setRosterStatus('error');
      });
    return () => { active = false; controller.abort(); };
  }, [api, bankerId, client, creating, online, rosterAttempt]);

  const closed = !creating && state!.session.status === 'closed';
  const phase: SessionFormStatus['phase'] = !draft.ready
    ? 'restoring'
    : draft.submitted
      ? 'recovery'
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
  const newPlayers = draft.value.new_players ?? [];
  const rosterIdSet = new Set(roster.map(player => player.id));
  const missingRosterIds = rosterStatus === 'loaded' ? rosterIds.filter(id => !rosterIdSet.has(id)) : [];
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

  function closeAdd() { setNewName(''); setDifferentPerson(false); setAdding(false); }

  function toggle(id: string) {
    const on = rosterIds.includes(id);
    draft.update({
      ...draft.value,
      roster_ids: on ? rosterIds.filter(value => value !== id) : [...rosterIds, id],
    });
  }

  function toggleAll() {
    if (allSelected) { draft.update({ ...draft.value, roster_ids: [] }); return; }
    draft.update({ ...draft.value, roster_ids: roster.map(player => player.id) });
  }

  function removeUnavailable() {
    draft.update({ ...draft.value, roster_ids: rosterIds.filter(id => rosterIdSet.has(id)) });
    setError('');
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
      new_players: [...newPlayers, { temp_id: crypto.randomUUID(), name, selected: true }],
    });
    closeAdd();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !draft.ready || closed) return;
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
    const value = draft.value;
    const playerIds = creating ? [...(value.roster_ids ?? [])] : [];
    const newPlayerNames = creating ? (value.new_players ?? []).filter(player => player.selected).map(player => player.name) : [];
    try {
      const body: Record<string, unknown> = {
        op_id: value.op_id,
        name: value.name,
        played_on: value.played_on,
        location: value.location || null,
        game: value.game || null,
        big_blind_minor: blind,
      };
      if (creating) {
        const createBody: Record<string, unknown> = {
          ...body,
          currency: value.currency,
          ...(playerIds.length ? { player_ids: playerIds } : {}),
          ...(newPlayerNames.length ? { new_player_names: newPlayerNames } : {}),
        };
        const result = await draft.submit<SessionState>('/api/sessions', createBody);
        if (!client!.isCurrent()) return;
        if (newPlayerNames.length > 0) window.dispatchEvent(new Event('pb-roster'));
        setBusy(false);
        created(result);
        return;
      }
      const result = await draft.submit<SessionState>(`/api/sessions/${state!.session.id}`, body, 'PATCH');
      if (!client!.isCurrent()) return;
      setBusy(false);
      created(result);
    } catch (problem) {
      if (!client!.isCurrent()) return;
      const status = (problem as { status?: number })?.status;
      if (creating && status === 404 && playerIds.length > 0) retryRoster();
      setError(problem instanceof Error ? problem.message : 'Could not save session');
      setBusy(false);
    }
  }

  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <StatusText role="status">Restoring draft…</StatusText>;
  if (draft.submitted) {
    return <DraftRecovery
      pending={busy}
      notice={draft.error}
      recover={() => draft.reconcile<SessionState>()}
      recovered={result => {
        if (creating && result.players.length > 0) window.dispatchEvent(new Event('pb-roster'));
        created(result);
      }}
    />;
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
    {missingRosterIds.length > 0 && <div className="session-roster-error">
      <ErrorText text={`${missingRosterIds.length} selected ${missingRosterIds.length === 1 ? 'player is' : 'players are'} no longer on the roster.`} />
      <button type="button" onClick={removeUnavailable}>Remove unavailable</button>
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
