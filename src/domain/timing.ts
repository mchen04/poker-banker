import type { LedgerEntry } from './session.js';

export type PlayingInterval = { started_at: string; ended_at: string | null };

function compareNumericString(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function effectiveEntries(entries: LedgerEntry[]): LedgerEntry[] {
  const voided = new Set<string>();
  const byId = new Map<string, LedgerEntry>();
  const corrected = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    byId.set(entry.id, entry);
    if (entry.voids_entry_id !== null) {
      voided.add(entry.voids_entry_id);
      corrected.set(`${entry.revision}/${entry.player_id}/${entry.kind}`, entry.voids_entry_id);
    }
  }
  const origRevCache = new Map<string, string>();
  const originalRevision = (entry: LedgerEntry): string => {
    const cached = origRevCache.get(entry.id);
    if (cached !== undefined) return cached;
    let current = entry;
    const seen = new Set<string>();
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const restored = current.restores_entry_id ? byId.get(current.restores_entry_id) : undefined;
      if (restored && compareNumericString(restored.revision, current.revision) < 0) {
        current = restored;
        continue;
      }
      const originalId = corrected.get(`${current.revision}/${current.player_id}/${current.kind}`);
      const original = originalId ? byId.get(originalId) : undefined;
      if (!original || compareNumericString(original.revision, current.revision) >= 0) break;
      current = original;
    }
    origRevCache.set(entry.id, current.revision);
    return current.revision;
  };
  const live: LedgerEntry[] = [];
  const unknownPlayers = new Set<string>();
  const parsedTime = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.voids_entry_id || voided.has(entry.id)) continue;
    live.push(entry);
    if (entry.kind === 'buy_in' || entry.kind === 'cash_out') {
      if (entry.occurred_at === null) unknownPlayers.add(entry.player_id);
      else parsedTime.set(entry.id, Date.parse(entry.occurred_at));
    }
  }
  return live.sort((a, b) => {
    if (a.player_id !== b.player_id) return a.player_id.localeCompare(b.player_id);
    const leftChip = a.kind === 'buy_in' || a.kind === 'cash_out', rightChip = b.kind === 'buy_in' || b.kind === 'cash_out';
    if (leftChip !== rightChip) return leftChip ? -1 : 1;
    const time = leftChip && !unknownPlayers.has(a.player_id) && a.occurred_at !== null && b.occurred_at !== null
      ? parsedTime.get(a.id)! - parsedTime.get(b.id)! : 0;
    if (time) return time;
    const revCmp = compareNumericString(originalRevision(a), originalRevision(b));
    return revCmp || a.id.localeCompare(b.id);
  });
}

export function playingTime(entries: LedgerEntry[], endedAt: string | null, serverNow: string) {
  const intervals: PlayingInterval[] = [];
  if (entries.some(entry => (entry.kind === 'buy_in' || entry.kind === 'cash_out') && entry.occurred_at === null)) return { intervals, duration_ms: null };
  let start: string | null = null;
  for (const entry of entries) {
    if (entry.occurred_at === null) continue;
    if (entry.kind === 'buy_in' && start === null) start = entry.occurred_at;
    if (entry.kind === 'cash_out' && start !== null) {
      intervals.push({ started_at: start, ended_at: entry.occurred_at });
      start = null;
    }
  }
  if (start !== null) intervals.push({ started_at: start, ended_at: endedAt });
  let duration = 0n;
  for (const interval of intervals) {
    const elapsed = Date.parse(interval.ended_at ?? serverNow) - Date.parse(interval.started_at);
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) return { intervals, duration_ms: null };
    duration += BigInt(elapsed);
  }
  return { intervals, duration_ms: intervals.length ? String(duration) : null };
}
