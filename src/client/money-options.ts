import type { LedgerEntry, PaymentMethod } from '../domain/session';

type PlayerMoneyOption = {
  lastBuy: string | undefined;
  lastBuyMethod: PaymentMethod | undefined;
  method: PaymentMethod;
};

type CachedMoneyOptions = {
  typicalBuy: string | undefined;
  byPlayer: Map<string, PlayerMoneyOption>;
};

const cache = new WeakMap<LedgerEntry[], CachedMoneyOptions>();

function compareRevision(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

function buildOptions(entries: LedgerEntry[]): CachedMoneyOptions {
  const voided = new Set<string>();
  const byId = new Map<string, LedgerEntry>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    byId.set(entry.id, entry);
    if (entry.voids_entry_id) voided.add(entry.voids_entry_id);
  }
  const effective: LedgerEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry.voids_entry_id && !voided.has(entry.id)) effective.push(entry);
  }
  effective.sort((left, right) => compareRevision(left.revision, right.revision));
  const counts = new Map<string, number>();
  let typicalBuy: string | undefined;
  let typicalCount = 0;
  const savedRevisionCache = new Map<string, string | undefined>();
  const savedRevision = (entry: LedgerEntry): string | undefined => {
    if (savedRevisionCache.has(entry.id)) return savedRevisionCache.get(entry.id);
    const seen = new Set<string>();
    let source: LedgerEntry | undefined = entry;
    while (source?.restores_entry_id && !seen.has(source.id)) {
      seen.add(source.id);
      source = byId.get(source.restores_entry_id);
    }
    const result = source && !source.restores_entry_id ? source.revision : undefined;
    savedRevisionCache.set(entry.id, result);
    return result;
  };
  const perPlayer = new Map<string, { lastBuy?: string; lastBuyEntry?: LedgerEntry; method: PaymentMethod; paymentsByRev: Map<string, LedgerEntry> }>();
  for (let i = 0; i < effective.length; i++) {
    const entry = effective[i]!;
    if (entry.kind === 'buy_in') {
      const count = (counts.get(entry.amount_minor) ?? 0) + 1;
      counts.set(entry.amount_minor, count);
      if (count > typicalCount) {
        typicalCount = count;
        typicalBuy = entry.amount_minor;
      }
    }
    let rec = perPlayer.get(entry.player_id);
    if (!rec) {
      rec = { method: 'cash', paymentsByRev: new Map() };
      perPlayer.set(entry.player_id, rec);
    }
    if (entry.method) rec.method = entry.method;
    if (entry.kind === 'buy_in') {
      rec.lastBuy = entry.amount_minor;
      rec.lastBuyEntry = entry;
    } else if (entry.kind === 'payment_in') {
      const rev = savedRevision(entry);
      if (rev !== undefined && !rec.paymentsByRev.has(rev)) rec.paymentsByRev.set(rev, entry);
    }
  }
  const byPlayer = new Map<string, PlayerMoneyOption>();
  for (const [playerId, rec] of perPlayer) {
    const lastBuySaved = rec.lastBuyEntry ? savedRevision(rec.lastBuyEntry) : undefined;
    const lastBuyPayment = lastBuySaved === undefined ? undefined : rec.paymentsByRev.get(lastBuySaved);
    const lastBuyMethod: PaymentMethod | undefined = lastBuyPayment ? lastBuyPayment.method ?? 'cash' : undefined;
    byPlayer.set(playerId, { lastBuy: rec.lastBuy, lastBuyMethod, method: rec.method });
  }
  return { typicalBuy, byPlayer };
}

export function moneyOptions(entries: LedgerEntry[], playerId: string) {
  let cached = cache.get(entries);
  if (!cached) {
    cached = buildOptions(entries);
    cache.set(entries, cached);
  }
  const player = cached.byPlayer.get(playerId);
  return {
    typicalBuy: cached.typicalBuy,
    lastBuy: player?.lastBuy,
    lastBuyMethod: player?.lastBuyMethod,
    method: player?.method ?? ('cash' as PaymentMethod),
  };
}
