import { effectiveEntries, playingTime, type PlayingInterval } from './timing.js';

export type EntryKind = 'buy_in' | 'cash_out' | 'payment_in' | 'payment_out' | 'expense';
const ENTRY_ORDER: Record<EntryKind, number> = { buy_in: 0, cash_out: 1, expense: 2, payment_in: 3, payment_out: 4 };
export type PaymentMethod = 'cash' | 'venmo' | 'zelle';
export type LedgerEntry = {
  id: string;
  player_id: string;
  kind: EntryKind;
  amount_minor: string;
  note: string | null;
  method: PaymentMethod | null;
  occurred_at: string | null;
  voids_entry_id: string | null;
  restores_entry_id?: string | null;
  removal_id?: string | null;
  created_at: string;
  revision: string;
};
export type SessionSettings = {
  id: string;
  name: string;
  played_on: string;
  currency: string;
  status: 'open' | 'closed';
  location: string | null;
  game: string | null;
  big_blind_minor: string | null;
  started_at: string | null;
  ended_at: string | null;
  closed_balanced: boolean | null;
  closed_at: string | null;
  share_token: string | null;
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
};
export type SessionEvent = {
  id: string;
  kind: string;
  detail: Record<string, unknown>;
  created_at: string;
  revision: string;
};
type PlayerAmounts = {
  id: string;
  display_name: string;
  bought_in_minor: string;
  cashed_out_minor: string;
  payment_in_minor: string;
  payment_out_minor: string;
  balance_minor: string;
  buy_in_count: number;
  expense_minor: string;
  intervals: PlayingInterval[];
  duration_ms: string | null;
  performance: {
    result_minor: string | null;
    duration_ms: string | null;
    big_blind_minor: string | null;
    per_hour: { numerator: string; denominator: string } | null;
    big_blinds: { numerator: string; denominator: string } | null;
  };
};
export type PlayerState = PlayerAmounts & (
  | { state: 'seated' }
  | { state: 'playing' }
  | { state: 'cashed_out'; result_minor: string }
);
export type RemovedPlayer = { id: string; display_name: string; removed_at?: string };
export type SessionState = {
  session: SessionSettings;
  revision: string;
  server_now: string;
  timing: { started_at: string | null; ended_at: string | null; elapsed_ms: string | null };
  players: PlayerState[];
  removed_players: RemovedPlayer[];
  entries: LedgerEntry[];
  events: SessionEvent[];
  totals: {
    total_in_minor: string;
    total_out_minor: string;
    on_table_minor: string | null;
    discrepancy_minor: string | null;
    owed_to_banker_minor: string;
    owed_by_banker_minor: string;
  };
};

export function deriveSession(
  session: SessionSettings,
  revision: string,
  players: { id: string; display_name: string }[],
  entries: LedgerEntry[],
  events: SessionEvent[] = [],
  serverNow = session.updated_at || '1970-01-01T00:00:00.000Z',
  removedPlayers: RemovedPlayer[] = [],
): SessionState {
  const effective = effectiveEntries(entries);
  const amounts = new Map(players.map(player => [player.id, {
    ...player, buy_in: 0n, cash_out: 0n, payment_in: 0n, payment_out: 0n, expense: 0n,
    buy_in_count: 0, state: 'seated' as 'seated' | 'playing' | 'cashed_out', entries: [] as LedgerEntry[],
  }]));
  for (let i = 0; i < effective.length; i++) {
    const entry = effective[i]!;
    const player = amounts.get(entry.player_id);
    if (!player) throw new Error('Entry has no seated player');
    player.entries.push(entry);
    player[entry.kind] += BigInt(entry.amount_minor);
    if (entry.kind === 'buy_in') { player.state = 'playing'; player.buy_in_count++; }
    if (entry.kind === 'cash_out') player.state = 'cashed_out';
  }
  const states: PlayerState[] = [];
  let totalIn = 0n;
  let totalOut = 0n;
  let playing = false;
  let owedToBanker = 0n;
  let owedByBanker = 0n;
  for (const player of amounts.values()) {
    const timing = playingTime(player.entries, session.ended_at, serverNow);
    const resultMinor = player.cash_out - player.buy_in;
    const result = player.state === 'cashed_out' ? String(resultMinor) : null;
    const balance = player.buy_in - player.cash_out - player.payment_in + player.payment_out;
    totalIn += player.buy_in;
    totalOut += player.cash_out;
    if (player.state === 'playing') playing = true;
    if (balance > 0n) owedToBanker += balance;
    else if (balance < 0n) owedByBanker -= balance;
    const base: PlayerAmounts = {
      id: player.id, display_name: player.display_name,
      bought_in_minor: String(player.buy_in), cashed_out_minor: String(player.cash_out),
      payment_in_minor: String(player.payment_in), payment_out_minor: String(player.payment_out),
      balance_minor: String(balance),
      buy_in_count: player.buy_in_count,
      expense_minor: String(player.expense),
      ...timing,
      performance: {
        result_minor: result, duration_ms: timing.duration_ms, big_blind_minor: session.big_blind_minor,
        per_hour: result !== null && timing.duration_ms !== null && BigInt(timing.duration_ms) > 0n
          ? { numerator: String(resultMinor * 3600000n), denominator: timing.duration_ms } : null,
        big_blinds: result !== null && session.big_blind_minor !== null && BigInt(session.big_blind_minor) > 0n
          ? { numerator: result, denominator: session.big_blind_minor } : null,
      },
    };
    states.push(player.state === 'cashed_out'
      ? { ...base, state: 'cashed_out', result_minor: result! }
      : { ...base, state: player.state });
  }
  const elapsed = session.started_at === null ? null : Date.parse(session.ended_at ?? serverNow) - Date.parse(session.started_at);
  return {
    session, revision, players: states, removed_players: removedPlayers, server_now: serverNow,
    timing: {
      started_at: session.started_at, ended_at: session.ended_at,
      elapsed_ms: elapsed !== null && Number.isSafeInteger(elapsed) && elapsed >= 0 ? String(BigInt(elapsed)) : null,
    },
    entries: [...entries].sort((a, b) => a.revision.length !== b.revision.length ? b.revision.length - a.revision.length : a.revision !== b.revision ? (a.revision > b.revision ? -1 : 1) : ENTRY_ORDER[a.kind] !== ENTRY_ORDER[b.kind] ? ENTRY_ORDER[a.kind] - ENTRY_ORDER[b.kind] : Number(Boolean(a.voids_entry_id)) - Number(Boolean(b.voids_entry_id)) || b.id.localeCompare(a.id)),
    events,
    totals: {
      total_in_minor: String(totalIn), total_out_minor: String(totalOut),
      on_table_minor: playing ? String(totalIn - totalOut) : null,
      discrepancy_minor: playing ? null : String(totalOut - totalIn),
      owed_to_banker_minor: String(owedToBanker),
      owed_by_banker_minor: String(owedByBanker),
    },
  };
}

export function viewerState(state: SessionState) {
  const { share_token: _, ...session } = state.session;
  return { ...state, session, removed_players: state.removed_players.map(({ id, display_name }) => ({ id, display_name })) };
}
