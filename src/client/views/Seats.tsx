import { useEffect, useRef, useState } from 'react';
import { draftKey } from '../data';
import { useDebouncedSearch } from '../search';
import { DraftRecovery, ErrorText, type SheetState, useClient, useDraft, useFormBusy } from './common';
import { ChevronRightIcon, EmptyState, FieldGroup, FlatList, FlatRow, ReadingField, ReadingSection, ReadingSurface, StatusText } from './ui';

type Player = { id: string; display_name: string };
const nameKey = (name: string) => name.trim().normalize('NFKC').toLowerCase();

// Match the roster's name key, but never use it as the identity sent to the server.
function repeatedNames(players: Player[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const player of players) {
    const key = nameKey(player.display_name);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return duplicates;
}

export function playerLabels(players: Player[]) {
  const duplicates = repeatedNames(players);
  if (!duplicates.size) return (player: Player) => player.display_name;
  const short = (player: Player) => player.id.slice(0, 8);
  const ids = new Set(players.map(short));
  return (player: Player) => duplicates.has(nameKey(player.display_name))
    ? `${player.display_name} · ${ids.size === players.length ? short(player) : player.id}` : player.display_name;
}

function useRoster(search: string) {
  const { client, online } = useClient();
  const query = search.trim();
  const settled = useDebouncedSearch(query);
  const [result, setResult] = useState<{ query: string; players?: Player[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!online) { setResult(undefined); return; }
    let active = true;
    setResult(undefined);
    void client!.api<{ players: Player[] }>(`/api/players?q=${encodeURIComponent(settled)}&minimal=1`)
      .then(({ players }) => { if (active && client!.isCurrent()) setResult({ query: settled, players }); })
      .catch(problem => { if (active && client!.isCurrent()) setResult({ query: settled, error: problem.message || 'Could not load saved players.' }); });
    return () => { active = false; };
  }, [client, online, settled, attempt]);
  const current = online && settled === query && result?.query === query ? result : undefined;
  return {
    players: current?.players,
    problem: !online ? <StatusText role="status">Reconnect to look up saved players.</StatusText> : current?.error && <div>
      <ErrorText text={current.error} />
      <button className="text-button" onClick={() => setAttempt(value => value + 1)}>Retry</button>
    </div>,
  };
}

function suggestions(players: Player[], removed: Player[]) {
  const duplicates = repeatedNames(players);
  const excluded = new Set(removed.map(player => player.id));
  return players.filter(player => !excluded.has(player.id) && !duplicates.has(nameKey(player.display_name))).slice(0, 4);
}

export function SavedSeats() {
  const { state, open, formBusy } = useClient();
  const { players, problem } = useRoster('');
  const saved = players ? suggestions(players, state!.removed_players ?? []) : [];
  return <ReadingSurface>
    <EmptyState title="Who’s playing?">{saved.length ? 'Choose a saved name or tap Add player.' : 'Tap Add player to find or create a player.'}</EmptyState>
    {problem}
    {saved.length > 0 && <ReadingSection heading="Saved players" level="h3">
      <FlatList>{saved.map(player => <FlatRow key={player.id} label={player.display_name} actions={
        <button disabled={formBusy} aria-label={`Add ${player.display_name}`} onClick={() => open({ kind: 'add', suggestion: { id: player.id, display_name: player.display_name, session: state!.session.id } })}>Add</button>
      } />)}</FlatList>
    </ReadingSection>}
  </ReadingSurface>;
}

export function ChoosePlayerSheet() {
  const { state, open } = useClient();
  const players = state?.players ?? [];
  const label = playerLabels(players);
  return <ReadingSurface>
    <FlatList>{players.map(player => <FlatRow key={player.id} label={label(player)} testId={`choose-buy-in-${player.id}`}
      accessibleName={`Buy-in for ${label(player)}`} value={<ChevronRightIcon />}
      detail={player.state === 'playing' ? 'Playing' : player.state === 'cashed_out' ? 'Cashed out · re-entry' : 'Not bought in'}
      onOpen={() => open({ kind: 'money', player: player.id })} />)}</FlatList>
    <button className="text-button" onClick={() => open({ kind: 'add' })}>Add player</button>
  </ReadingSurface>;
}

export function AddPlayerSheet({ suggestion }: { suggestion?: NonNullable<SheetState>['suggestion'] }) {
  const { banker, state, open } = useClient();
  const session = state!.session.id;
  const draft = useDraft(draftKey(banker!.id, session, 'add-player'), { op_id: crypto.randomUUID(), search: '' });
  const [selected, setSelected] = useState(suggestion);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState('');
  useFormBusy(busy);
  const search = draft.value.search;
  const name = search.trim();
  const { players, problem } = useRoster(selected ? '' : search);
  async function add(body: { player_id: string } | { new_player_name: string }) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await draft.submit(`/api/sessions/${session}/players`, { op_id: draft.value.op_id, ...body });
      open(null);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not add player');
      setBusy(false);
    }
  }
  // Only an explicit Add on the empty table carries a selection. Check the fresh lookup
  // once, after draft restoration: a stale name or pending request must not seat anyone.
  const consumed = useRef(false);
  useEffect(() => {
    if (!selected || consumed.current || !draft.ready) return;
    if (draft.submitted) { setSelected(undefined); return; }
    if (!players && !problem) return;
    consumed.current = true;
    setSelected(undefined);
    const safe = players && suggestions(players, state!.removed_players ?? []);
    if (!draft.error && session === selected.session && !state!.players.length && state!.session.status === 'open' &&
        safe?.some(player => player.id === selected.id && player.display_name === selected.display_name)) {
      void add({ player_id: selected.id });
    } else setError('Review the saved players before adding someone.');
  }, [selected, players, problem, draft.ready, draft.submitted, draft.error, state, session]);
  if (!draft.ready && draft.error) return <ErrorText text={draft.error} />;
  if (busy) return <p role="status">Adding player…</p>;
  if (draft.submitted) return <DraftRecovery notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  if (selected) return <p role="status">Checking {selected.display_name}…</p>;
  if (!draft.ready) return <p>Restoring draft…</p>;
  const seated = new Set(state!.players.map(player => player.id));
  const removed = new Set(state!.removed_players?.map(player => player.id));
  const label = playerLabels(players ?? []);
  const exact = players?.some(player => nameKey(player.display_name) === nameKey(name));
  const ordered = players?.slice().sort((a, b) => Number(seated.has(a.id)) - Number(seated.has(b.id)));
  function edit(search: string) {
    draft.update({ ...draft.value, search });
    setConfirmed(''); setError('');
  }
  return <>
    <div className="seat-search"><FieldGroup>
      <ReadingField label="Search players"><input value={search} onChange={event => edit(event.target.value)} placeholder="Name" maxLength={100} /></ReadingField>
      <ErrorText text={draft.error || error} />
      {problem || (!players && <StatusText role="status">Searching players…</StatusText>)}
      {ordered?.length === 0 && (name ? <div><StatusText role="status">No matching players.</StatusText> <button className="text-button" onClick={() => edit('')}>Clear search</button></div>
        : <StatusText>Enter a name to add your first player.</StatusText>)}
      {exact && <>
        <StatusText tone="warning">An exact name match already exists. Add the existing player unless this is a different person.</StatusText>
        <label className="check"><input type="checkbox" checked={confirmed === name} onChange={event => setConfirmed(event.target.checked ? name : '')} />This is a different person</label>
      </>}
      {!!ordered?.length && <FlatList>{ordered.map(player => {
        const status = seated.has(player.id) ? 'In game' : removed.has(player.id) ? 'Removed from this game' : '';
        return <FlatRow key={player.id} label={label(player)} disabled={!!status}
          accessibleName={label(player) + (status ? `, ${status}` : '')}
          value={<StatusText>{status || 'Add'}</StatusText>}
          onOpen={() => { void add({ player_id: player.id }); }} />;
      })}</FlatList>}
    </FieldGroup></div>
    {name && <div className="sticky-action"><button className="primary wide" aria-label={`Add '${name}' as new`} disabled={!players || (exact && confirmed !== name)} onClick={() => { void add({ new_player_name: name }); }}>{name.length > 32 ? 'Add as new' : `Add '${name}' as new`}</button></div>}
  </>;
}
