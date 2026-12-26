import { gcd, rational, type Rational } from './rational.js';

export type PlayerReportSession = {
  id: string;
  played_on: string;
  currency: string;
  location: string | null;
  game: string | null;
  big_blind_minor: string | null;
  status: 'open' | 'closed';
  result_minor: string;
  expense_minor: string;
  duration_ms: string | null;
  has_entries: boolean;
};
export type ReportGrouping = 'overall' | 'location' | 'game' | 'weekday' | 'month';
export type ReportFilters = {
  group?: ReportGrouping;
  location?: string;
  game?: string;
  weekday?: string;
  month?: string;
  from?: string;
  to?: string;
};
export type Metric<T = Rational> = { sessions_used: number; value: T | null; unavailable: string | null };
export type SquareRoot = { sqrt_of: Rational };

function available<T>(value: T, sessions: number): Metric<T> {
  return { sessions_used: sessions, value, unavailable: null };
}

function unavailable<T>(reason: string, sessions = 0): Metric<T> {
  return { sessions_used: sessions, value: null, unavailable: reason };
}

type BigRational = { num: bigint; den: bigint };

function reducePair(num: bigint, den: bigint): BigRational {
  if (num === 0n) return { num: 0n, den: 1n };
  const d = gcd(num, den);
  return { num: num / d, den: den / d };
}

function sumPairs(values: readonly BigRational[]): BigRational {
  let num = 0n;
  let den = 1n;
  for (let i = 0; i < values.length; i++) {
    const item = values[i]!;
    if (item.num === 0n) continue;
    if (den === item.den) {
      num += item.num;
    } else {
      const common = gcd(den, item.den);
      const scaleLeft = item.den / common;
      const scaleRight = den / common;
      num = num * scaleLeft + item.num * scaleRight;
      den = den * scaleLeft;
    }
    const reduced = gcd(num, den);
    if (reduced > 1n) { num /= reduced; den /= reduced; }
  }
  return { num, den };
}

function variation(rates: readonly BigRational[]): Metric<SquareRoot> {
  if (rates.length < 2) return unavailable('insufficient_sessions', rates.length);
  const n = BigInt(rates.length);
  const total = sumPairs(rates);
  const squareItems: BigRational[] = new Array(rates.length);
  for (let i = 0; i < rates.length; i++) {
    const rate = rates[i]!;
    squareItems[i] = { num: rate.num * rate.num, den: rate.den * rate.den };
  }
  const squares = sumPairs(squareItems);
  const meanTerm = reducePair(total.num * total.num, total.den * total.den * n);
  const common = gcd(squares.den, meanTerm.den);
  const diffNum = squares.num * (meanTerm.den / common) - meanTerm.num * (squares.den / common);
  const diffDen = squares.den * (meanTerm.den / common) * (n - 1n);
  return available({ sqrt_of: rational(diffNum, diffDen) }, rates.length);
}

const WEEKDAY_OFFSETS = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4] as const;

export function weekdayOfDate(playedOn: string): string {
  let year = Number(playedOn.slice(0, 4));
  const month = Number(playedOn.slice(5, 7));
  const day = Number(playedOn.slice(8, 10));
  if (month < 3) year -= 1;
  const dow = (year + Math.floor(year / 4) - Math.floor(year / 100) + Math.floor(year / 400) + WEEKDAY_OFFSETS[month - 1]! + day) % 7;
  return String(dow === 0 ? 7 : dow);
}

function groupKey(session: PlayerReportSession, group: ReportGrouping): string | null {
  if (group === 'location') return session.location;
  if (group === 'game') return session.game;
  if (group === 'weekday') return weekdayOfDate(session.played_on);
  if (group === 'month') return session.played_on.slice(0, 7);
  return 'overall';
}

function summarize(rows: PlayerReportSession[]) {
  const count = rows.length;
  let result = 0n;
  let expenses = 0n;
  let wins = 0;
  let duration = 0n;
  let timedResult = 0n;
  let timedCount = 0;
  let blindDuration = 0n;
  const moneyRates: BigRational[] = [];
  const blindResults: BigRational[] = [];
  const blindRates: BigRational[] = [];

  for (let i = 0; i < count; i++) {
    const row = rows[i]!;
    const res = BigInt(row.result_minor);
    result += res;
    expenses += BigInt(row.expense_minor);
    if (res > 0n) wins++;
    if (row.duration_ms !== null) {
      const dur = BigInt(row.duration_ms);
      if (dur > 0n) {
        timedCount++;
        duration += dur;
        timedResult += res;
        moneyRates.push(reducePair(res * 3_600_000n, dur));
        if (row.big_blind_minor !== null) {
          const blind = BigInt(row.big_blind_minor);
          if (blind > 0n) {
            blindDuration += dur;
            blindResults.push(reducePair(res, blind));
            blindRates.push(reducePair(res * 3_600_000n, blind * dur));
          }
        }
      }
    }
  }

  let bbPerHour: Metric<Rational>;
  if (blindDuration > 0n) {
    const blindSum = sumPairs(blindResults);
    bbPerHour = available(rational(blindSum.num * 3_600_000n, blindSum.den * blindDuration), blindResults.length);
  } else {
    bbPerHour = unavailable<Rational>('no_valid_duration_and_blind');
  }

  return {
    profit_loss_minor: available(rational(result), count),
    per_hour_minor: duration > 0n ? available(rational(timedResult * 3_600_000n, duration), timedCount) : unavailable<Rational>('no_valid_duration'),
    per_session_minor: available(rational(result, BigInt(count)), count),
    duration_ms: duration > 0n ? available(rational(duration), timedCount) : unavailable<Rational>('no_valid_duration'),
    winning_sessions: available(rational(BigInt(wins)), count),
    winning_percentage: available(rational(BigInt(wins) * 100n, BigInt(count)), count),
    expenses_minor: available(rational(expenses), count),
    net_after_expenses_minor: available(rational(result - expenses), count),
    big_blinds_per_hour: bbPerHour,
    variation_per_hour_minor: variation(moneyRates),
    variation_big_blinds_per_hour: variation(blindRates),
  };
}

export function playerReport(rows: PlayerReportSession[], filters: ReportFilters = {}) {
  const group = filters.group ?? 'overall';
  const groups = new Map<string, { key: string | null; currency: string; rows: PlayerReportSession[] }>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.status !== 'closed' || !row.has_entries) continue;
    if (filters.location !== undefined && row.location !== filters.location) continue;
    if (filters.game !== undefined && row.game !== filters.game) continue;
    if (filters.weekday !== undefined && weekdayOfDate(row.played_on) !== filters.weekday) continue;
    if (filters.month !== undefined && row.played_on.slice(0, 7) !== filters.month) continue;
    if (filters.from !== undefined && row.played_on < filters.from) continue;
    if (filters.to !== undefined && row.played_on > filters.to) continue;
    const key = groupKey(row, group);
    const id = `${key === null ? '\x00' : key}\x01${row.currency}`;
    let bucket = groups.get(id);
    if (!bucket) { bucket = { key, currency: row.currency, rows: [] }; groups.set(id, bucket); }
    bucket.rows.push(row);
  }
  return {
    group,
    variation_label: 'Variation across session rates',
    rates_before_expenses: true,
    groups: [...groups.values()].sort((a, b) => {
      if (a.key === null && b.key !== null) return -1;
      if (a.key !== null && b.key === null) return 1;
      return (a.key ?? '').localeCompare(b.key ?? '') || a.currency.localeCompare(b.currency);
    }).map(bucket => ({ key: bucket.key, currency: bucket.currency, sessions_count: bucket.rows.length, metrics: summarize(bucket.rows) })),
  };
}
