import type { PlayerState, SessionSettings, SessionState } from '../domain/session';

export type CachedSessionSummary = { id: string; name: string; played_on: string; currency: string; status: string; revision: string };
export type CachedSessionsPage = { sessions: CachedSessionSummary[]; next: string | null; nextKnown?: boolean };
export type MinimalPlayer = { id: string; display_name: string };
export type CachedCurrencyResult = { currency: string; result_minor: string };
export type CachedOutstanding = { currency: string; owed_to_banker_minor: string; owed_by_banker_minor: string };
export type CachedRosterPlayer = { id: string; display_name: string; cumulative: CachedCurrencyResult[]; outstanding: CachedOutstanding[] };
export type CachedPlayerHistory = {
  player: { id: string; display_name: string };
  cumulative: CachedCurrencyResult[];
  outstanding: CachedOutstanding[];
  sessions: { session: SessionSettings; player: PlayerState; has_entries: boolean }[];
};
export type SessionSuggestions = { locations: string[]; games: string[] };

export const SESSIONS_CACHE_KEY = 'sessions';
export const OPEN_SESSIONS_CACHE_KEY = 'open-sessions';
export const ROSTER_MINIMAL_CACHE_KEY = 'roster-minimal';
export const SUGGESTIONS_CACHE_KEY = 'suggestions';
export const PLAYERS_ROSTER_CACHE_KEY = 'players-roster';
export const playerReportCacheKey = (playerId: string) => `player-report:${playerId}`;

export type ReadCacheFetchToken = { readonly bankerId: string; readonly resource: string; readonly epoch: number; readonly seq: number };
export type ReadCacheBroadcast = { banker: string; cleared?: boolean; deleted?: boolean; resource?: string; value?: unknown; updatedAt?: number };

type CacheRecord = { key: string; banker_id: string; resource: string; value: unknown; updated_at: number };
type MemoryEntry = { value: unknown; serialized: string; updatedAt: number; commitSeq: number; fromNetwork: boolean; persisted: boolean };
type BankerReadCache = { bankerId: string; hydrated: boolean; entries: Map<string, MemoryEntry>; watermarks: Map<string, number> };
type ReadCacheHost = { epoch: (banker: string) => number; isBlocked: (banker: string) => boolean; broadcast: (message: ReadCacheBroadcast) => void };
type PrefetchClient = { bankerId: string; isCurrent: () => boolean; api: <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T> };

const CACHE_DB_NAME = 'poker-banker-cache';
const CACHE_STORE = 'entries';

let host: ReadCacheHost = { epoch: () => 0, isBlocked: () => false, broadcast: () => {} };
let cacheDbPromise: Promise<IDBDatabase | null> | undefined;
let globalSeq = 0;
let lastTimestamp = 0;
const caches = new Map<string, BankerReadCache>();
const hydrating = new Map<string, Promise<void>>();
const prefetchedEpochs = new Map<string, number>();

export function configureReadCache(nextHost: ReadCacheHost): void { host = nextHost; }
export const readCacheKey = (bankerId: string, resource: string) => `${bankerId}/${resource}`;
const nextTimestamp = () => (lastTimestamp = Math.max(Date.now(), lastTimestamp + 1));

export const byNewestSession = (left: CachedSessionSummary, right: CachedSessionSummary) =>
  right.played_on.localeCompare(left.played_on) || right.id.localeCompare(left.id);
export const playerNameKey = (name: string) => name.normalize('NFKC').toLowerCase();
export const byPlayerNameKey = (left: MinimalPlayer, right: MinimalPlayer) =>
  playerNameKey(left.display_name).localeCompare(playerNameKey(right.display_name)) || left.id.localeCompare(right.id);

export const normalizeSessionSummary = (item: CachedSessionSummary): CachedSessionSummary => ({
  id: item.id, name: item.name, played_on: item.played_on, currency: item.currency, status: item.status, revision: item.revision,
});
export const normalizeMinimalPlayers = (players: readonly MinimalPlayer[]): MinimalPlayer[] =>
  players.map(player => ({ id: player.id, display_name: player.display_name }));
export const normalizeRosterPlayers = (players: readonly CachedRosterPlayer[]): CachedRosterPlayer[] =>
  players.map(player => ({
    id: player.id,
    display_name: player.display_name,
    cumulative: player.cumulative.map(item => ({ currency: item.currency, result_minor: item.result_minor })),
    // Omit zero-balance currency rows so server roster responses match locally seeded players and skip no-op IDB writes.
    outstanding: player.outstanding
      .filter(item => item.owed_to_banker_minor !== '0' || item.owed_by_banker_minor !== '0')
      .map(item => ({
        currency: item.currency,
        owed_to_banker_minor: item.owed_to_banker_minor,
        owed_by_banker_minor: item.owed_by_banker_minor,
      })),
  }));

function mergeSessionSummary(existing: CachedSessionSummary | undefined, incoming: CachedSessionSummary): CachedSessionSummary {
  const clean = normalizeSessionSummary(incoming);
  if (!existing) return clean;
  try { return BigInt(existing.revision) > BigInt(clean.revision) ? existing : clean; }
  catch { return clean; }
}

function getOrCreateCache(bankerId: string): BankerReadCache {
  let cache = caches.get(bankerId);
  if (!cache) {
    cache = { bankerId, hydrated: false, entries: new Map(), watermarks: new Map() };
    caches.set(bankerId, cache);
  }
  return cache;
}

function dispatchCacheEvent(detail: { banker: string; resource?: string; cleared?: boolean; deleted?: boolean; hydrated?: boolean; remote?: boolean }): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(typeof CustomEvent === 'function' ? new CustomEvent('pb-cache', { detail }) : new Event('pb-cache'));
}

function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Cache storage request failed'));
  });
}

function idbComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('Cache storage transaction failed'));
  });
}

function hasEntriesStore(db: IDBDatabase | null | undefined): boolean {
  return Boolean(db && db.objectStoreNames && typeof db.objectStoreNames.contains === 'function' && db.objectStoreNames.contains(CACHE_STORE));
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.open !== 'function') return Promise.resolve(null);
  cacheDbPromise ??= new Promise<IDBDatabase | null>(resolve => {
    let opening: IDBOpenDBRequest;
    try { opening = indexedDB.open(CACHE_DB_NAME, 1); }
    catch { cacheDbPromise = undefined; resolve(null); return; }
    opening.onerror = opening.onblocked = () => { cacheDbPromise = undefined; resolve(null); };
    opening.onupgradeneeded = () => {
      try {
        const db = opening.result;
        if (!hasEntriesStore(db)) db.createObjectStore(CACHE_STORE, { keyPath: 'key' }).createIndex('banker_id', 'banker_id');
      } catch {}
    };
    opening.onsuccess = () => {
      const db = opening.result;
      if (!hasEntriesStore(db)) {
        // Test fakes for the primary poker-banker DB ignore the DB name and lack the entries store.
        cacheDbPromise = undefined;
        resolve(null);
        return;
      }
      db.onversionchange = () => { try { db.close(); } catch {} cacheDbPromise = undefined; };
      resolve(db);
    };
  });
  return cacheDbPromise;
}

export async function hydrateReadCache(bankerId: string): Promise<void> {
  if (!bankerId || host.isBlocked(bankerId)) return;
  const inFlight = hydrating.get(bankerId);
  if (inFlight) return inFlight;
  const run = (async () => {
    const epoch = host.epoch(bankerId);
    const db = await openCacheDb();
    if (!db || host.epoch(bankerId) !== epoch || host.isBlocked(bankerId)) return;
    let records: CacheRecord[];
    try {
      const store = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE);
      const index = store.indexNames?.contains('banker_id') ? store.index('banker_id') : null;
      records = (await idbReq(index ? index.getAll(bankerId) : store.getAll())) as CacheRecord[];
    } catch { return; }
    if (host.epoch(bankerId) !== epoch || host.isBlocked(bankerId)) return;
    const cache = getOrCreateCache(bankerId);
    let added = false;
    for (const record of records) {
      if (!record || record.banker_id !== bankerId || typeof record.resource !== 'string') continue;
      // Never let saved IndexedDB data overwrite live in-memory data or a post-mutation watermark.
      if (cache.watermarks.has(record.resource)) continue;
      const existing = cache.entries.get(record.resource);
      if (existing && (existing.fromNetwork || existing.updatedAt >= record.updated_at)) continue;
      let serialized: string;
      try { serialized = JSON.stringify(record.value); }
      catch { continue; }
      cache.entries.set(record.resource, {
        value: record.value, serialized, updatedAt: typeof record.updated_at === 'number' ? record.updated_at : 0,
        commitSeq: 0, fromNetwork: false, persisted: true,
      });
      added = true;
    }
    cache.hydrated = true;
    if (added) dispatchCacheEvent({ banker: bankerId, hydrated: true });
  })();
  hydrating.set(bankerId, run);
  try { await run; }
  finally { if (hydrating.get(bankerId) === run) hydrating.delete(bankerId); }
}

export const isReadCacheHydrated = (bankerId: string) => caches.get(bankerId)?.hydrated === true;

export function peekReadCache<T>(bankerId: string, resource: string): T | undefined {
  if (!bankerId || host.isBlocked(bankerId)) return undefined;
  const entry = caches.get(bankerId)?.entries.get(resource);
  return entry ? structuredClone(entry.value) as T : undefined;
}

export function beginReadCacheFetch(bankerId: string, resource: string): ReadCacheFetchToken {
  return { bankerId, resource, epoch: host.epoch(bankerId), seq: ++globalSeq };
}

async function persistCacheEntry(bankerId: string, epoch: number, resource: string, value: unknown, serialized: string, updatedAt: number): Promise<void> {
  const db = await openCacheDb();
  const activeEntry = caches.get(bankerId)?.entries.get(resource);
  if (!db || host.epoch(bankerId) !== epoch || host.isBlocked(bankerId) || !activeEntry || activeEntry.updatedAt !== updatedAt) return;
  try {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    const done = idbComplete(tx);
    const store = tx.objectStore(CACHE_STORE);
    const key = readCacheKey(bankerId, resource);
    const existing = await idbReq(store.get(key)) as CacheRecord | undefined;
    const latestEntry = caches.get(bankerId)?.entries.get(resource);
    if (host.epoch(bankerId) !== epoch || host.isBlocked(bankerId) || !latestEntry || latestEntry.updatedAt !== updatedAt || (existing && typeof existing.updated_at === 'number' && existing.updated_at > updatedAt)) {
      await done;
      return;
    }
    store.put({ key, banker_id: bankerId, resource, value, updated_at: updatedAt } satisfies CacheRecord);
    await done;
    const current = caches.get(bankerId)?.entries.get(resource);
    if (current && current.serialized === serialized && current.updatedAt === updatedAt) current.persisted = true;
  } catch {
    // Read-cache persistence is best-effort and must never surface draft-save errors or block updates.
  }
}

function storeCacheEntry<T>(bankerId: string, resource: string, epoch: number, seq: number, value: T, options?: { broadcast?: boolean; bumpWatermark?: boolean }): boolean {
  const cache = getOrCreateCache(bankerId);
  if (options?.bumpWatermark !== false) cache.watermarks.set(resource, seq);
  const cloned = structuredClone(value);
  const serialized = JSON.stringify(cloned);
  const existing = cache.entries.get(resource);
  if (existing && existing.persisted && existing.serialized === serialized) {
    existing.fromNetwork = true;
    existing.commitSeq = seq;
    return true;
  }
  const updatedAt = nextTimestamp();
  cache.entries.set(resource, { value: cloned, serialized, updatedAt, commitSeq: seq, fromNetwork: true, persisted: false });
  void persistCacheEntry(bankerId, epoch, resource, cloned, serialized, updatedAt);
  if (options?.broadcast !== false) host.broadcast({ banker: bankerId, resource, value: cloned, updatedAt });
  dispatchCacheEvent({ banker: bankerId, resource });
  return true;
}

export function commitReadCacheFetch<T>(token: ReadCacheFetchToken, value: T, options?: { broadcast?: boolean }): boolean {
  const { bankerId, resource, epoch, seq } = token;
  if (!bankerId || host.isBlocked(bankerId) || host.epoch(bankerId) !== epoch) return false;
  const cache = getOrCreateCache(bankerId);
  if (seq < (cache.watermarks.get(resource) ?? 0)) return false;
  return storeCacheEntry(bankerId, resource, epoch, seq, value, { broadcast: options?.broadcast, bumpWatermark: true });
}

export function writeReadCache<T>(bankerId: string, resource: string, value: T, options?: { broadcast?: boolean; bumpWatermark?: boolean }): boolean {
  if (!bankerId || host.isBlocked(bankerId)) return false;
  const seq = ++globalSeq;
  return storeCacheEntry(bankerId, resource, host.epoch(bankerId), seq, value, options);
}

export function patchReadCache<T>(
  bankerId: string,
  resource: string,
  updater: (current: T | undefined) => T | undefined,
  options?: { invalidateIfMissing?: boolean; bumpWatermark?: boolean },
): boolean {
  if (!bankerId || host.isBlocked(bankerId)) return false;
  const existingEntry = caches.get(bankerId)?.entries.get(resource);
  const current = existingEntry ? structuredClone(existingEntry.value) as T : undefined;
  const next = updater(current);
  if (next === undefined) {
    if (options?.invalidateIfMissing) getOrCreateCache(bankerId).watermarks.set(resource, ++globalSeq);
    return false;
  }
  if (existingEntry && JSON.stringify(next) === existingEntry.serialized) return false;
  return writeReadCache(bankerId, resource, next, { bumpWatermark: options?.bumpWatermark });
}

async function deletePersistedCacheEntry(bankerId: string, epoch: number, resource: string, deletedAt: number): Promise<void> {
  const db = await openCacheDb();
  const activeEntry = caches.get(bankerId)?.entries.get(resource);
  if (!db || host.epoch(bankerId) !== epoch || host.isBlocked(bankerId) || (activeEntry && activeEntry.updatedAt >= deletedAt)) return;
  try {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    const done = idbComplete(tx);
    const store = tx.objectStore(CACHE_STORE);
    const key = readCacheKey(bankerId, resource);
    const existing = await idbReq(store.get(key)) as CacheRecord | undefined;
    const latestEntry = caches.get(bankerId)?.entries.get(resource);
    if (host.epoch(bankerId) !== epoch || host.isBlocked(bankerId) || (latestEntry && latestEntry.updatedAt >= deletedAt) || (existing && typeof existing.updated_at === 'number' && existing.updated_at > deletedAt)) {
      await done;
      return;
    }
    store.delete(key);
    await done;
  } catch {}
}

export function deleteReadCache(bankerId: string, resource: string, options?: { broadcast?: boolean }): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  const cache = getOrCreateCache(bankerId);
  const seq = ++globalSeq;
  const updatedAt = nextTimestamp();
  cache.watermarks.set(resource, seq);
  const existed = cache.entries.delete(resource);
  void deletePersistedCacheEntry(bankerId, host.epoch(bankerId), resource, updatedAt);
  if (options?.broadcast !== false) host.broadcast({ banker: bankerId, resource, deleted: true, updatedAt });
  if (existed) dispatchCacheEvent({ banker: bankerId, resource, deleted: true });
}

export function applyReadCacheBroadcast(message: ReadCacheBroadcast): void {
  if (!message?.banker) return;
  if (message.cleared) {
    clearReadCacheMemory(message.banker);
    dispatchCacheEvent({ banker: message.banker, cleared: true, remote: true });
    return;
  }
  if (!message.resource || host.isBlocked(message.banker)) return;
  const cache = caches.get(message.banker);
  if (!cache) return;
  const incomingAt = typeof message.updatedAt === 'number' ? message.updatedAt : 0;
  const existing = cache.entries.get(message.resource);
  if (existing && existing.updatedAt >= incomingAt) return;
  if (message.deleted) {
    cache.watermarks.set(message.resource, ++globalSeq);
    cache.entries.delete(message.resource);
    dispatchCacheEvent({ banker: message.banker, resource: message.resource, deleted: true, remote: true });
    return;
  }
  let serialized: string;
  try { serialized = JSON.stringify(message.value); }
  catch { return; }
  const nextSeq = ++globalSeq;
  cache.watermarks.set(message.resource, nextSeq);
  cache.entries.set(message.resource, { value: structuredClone(message.value), serialized, updatedAt: incomingAt, commitSeq: nextSeq, fromNetwork: true, persisted: true });
  dispatchCacheEvent({ banker: message.banker, resource: message.resource, remote: true });
}

export function clearReadCacheMemory(bankerId?: string): void {
  if (!bankerId) { caches.clear(); hydrating.clear(); prefetchedEpochs.clear(); return; }
  caches.delete(bankerId);
  hydrating.delete(bankerId);
  prefetchedEpochs.delete(bankerId);
}

export async function clearBankerReadCache(bankerId: string, options?: { broadcast?: boolean }): Promise<void> {
  if (!bankerId) return;
  clearReadCacheMemory(bankerId);
  const epoch = host.epoch(bankerId);
  const db = await openCacheDb();
  if (!db || host.epoch(bankerId) !== epoch) return;
  try {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    const done = idbComplete(tx);
    const store = tx.objectStore(CACHE_STORE);
    const records = await idbReq(store.getAll()) as CacheRecord[];
    if (host.epoch(bankerId) !== epoch) { await done; return; }
    for (const record of records) {
      if (record?.banker_id === bankerId || (typeof record?.key === 'string' && record.key.startsWith(`${bankerId}/`))) store.delete(record.key);
    }
    await done;
    if (options?.broadcast !== false && host.epoch(bankerId) === epoch) host.broadcast({ banker: bankerId, cleared: true });
  } catch {}
}

export function seedSessionsFromBootstrap(bankerId: string, rows: CachedSessionSummary[]): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  patchReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY, existing => {
    const existingById = new Map((existing?.sessions ?? []).map(row => [row.id, row]));
    const merged = rows.map(row => mergeSessionSummary(existingById.get(row.id), row)).sort(byNewestSession);
    const completePage = rows.length < 30;
    const sameTail = !completePage && existing?.nextKnown && existing.sessions.at(-1)?.id === merged.at(-1)?.id;
    return { sessions: merged, next: completePage ? null : sameTail ? existing!.next : null, nextKnown: completePage || Boolean(sameTail) };
  }, { bumpWatermark: false });
  if (rows.length < 30) {
    patchReadCache<CachedSessionSummary[]>(bankerId, OPEN_SESSIONS_CACHE_KEY, existing => {
      const existingById = new Map((existing ?? []).map(row => [row.id, row]));
      return rows.map(row => mergeSessionSummary(existingById.get(row.id), row)).filter(row => row.status === 'open').sort(byNewestSession);
    }, { bumpWatermark: false });
  }
}

export function syncSessionStateToCache(bankerId: string, state: SessionState, options?: { fromMutation?: boolean }): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  // Background single-session reads must not advance list watermarks and reject concurrent list refreshes.
  const patchOptions = { bumpWatermark: Boolean(options?.fromMutation) };
  const summary: CachedSessionSummary = {
    id: state.session.id, name: state.session.name, played_on: state.session.played_on,
    currency: state.session.currency, status: state.session.status, revision: state.revision,
  };
  const deleted = Boolean(state.session.deleted_at);
  patchReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY, existing => {
    if (!existing) return undefined;
    if (deleted) {
      const filtered = existing.sessions.filter(item => item.id !== summary.id);
      return filtered.length === existing.sessions.length ? existing : { ...existing, sessions: filtered };
    }
    const nextSummary = mergeSessionSummary(existing.sessions.find(item => item.id === summary.id), summary);
    return { ...existing, sessions: [nextSummary, ...existing.sessions.filter(item => item.id !== summary.id)].sort(byNewestSession) };
  }, patchOptions);
  patchReadCache<CachedSessionSummary[]>(bankerId, OPEN_SESSIONS_CACHE_KEY, existing => {
    if (!existing) return undefined;
    if (deleted || summary.status !== 'open') {
      const filtered = existing.filter(item => item.id !== summary.id);
      return filtered.length === existing.length ? existing : filtered;
    }
    const nextSummary = mergeSessionSummary(existing.find(item => item.id === summary.id), summary);
    return [nextSummary, ...existing.filter(item => item.id !== summary.id)].sort(byNewestSession);
  }, patchOptions);
  if (!deleted && state.players.length > 0) {
    patchReadCache<MinimalPlayer[]>(bankerId, ROSTER_MINIMAL_CACHE_KEY, existing => {
      if (!existing) return undefined;
      const byId = new Map(existing.map(player => [player.id, player]));
      let changed = false;
      for (const player of state.players) {
        const prior = byId.get(player.id);
        if (!prior || prior.display_name !== player.display_name) {
          byId.set(player.id, { id: player.id, display_name: player.display_name });
          changed = true;
        }
      }
      return changed ? [...byId.values()].sort(byPlayerNameKey) : existing;
    }, patchOptions);
    patchReadCache<CachedRosterPlayer[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY, existing => {
      if (!existing) return undefined;
      const byId = new Map(existing.map(player => [player.id, player]));
      let changed = false;
      for (const player of state.players) {
        const prior = byId.get(player.id);
        if (!prior) {
          byId.set(player.id, { id: player.id, display_name: player.display_name, cumulative: [], outstanding: [] });
          changed = true;
        } else if (prior.display_name !== player.display_name) {
          byId.set(player.id, { ...prior, display_name: player.display_name });
          changed = true;
        }
      }
      return changed ? [...byId.values()].sort(byPlayerNameKey) : existing;
    }, patchOptions);
    for (const player of state.players) {
      patchReadCache<CachedPlayerHistory>(bankerId, playerReportCacheKey(player.id), existing => {
        if (!existing || existing.player.display_name === player.display_name) return existing;
        return { ...existing, player: { ...existing.player, display_name: player.display_name } };
      }, patchOptions);
    }
  }
  if (options?.fromMutation) {
    // Reject in-flight pre-mutation roster/report reads so older balances cannot overwrite post-mutation refreshes.
    const cache = getOrCreateCache(bankerId);
    cache.watermarks.set(PLAYERS_ROSTER_CACHE_KEY, ++globalSeq);
    for (const player of [...state.players, ...(state.removed_players ?? [])]) {
      cache.watermarks.set(playerReportCacheKey(player.id), ++globalSeq);
    }
  }
  if (!deleted && (state.session.location || state.session.game)) {
    patchReadCache<SessionSuggestions>(bankerId, SUGGESTIONS_CACHE_KEY, existing => {
      if (!existing) return undefined;
      const loc = state.session.location?.trim();
      const game = state.session.game?.trim();
      const addLoc = loc && !existing.locations.includes(loc);
      const addGame = game && !existing.games.includes(game);
      if (!addLoc && !addGame) return existing;
      return { locations: addLoc ? [loc, ...existing.locations] : existing.locations, games: addGame ? [game, ...existing.games] : existing.games };
    }, patchOptions);
  }
}

export function evictSessionFromCache(bankerId: string, sessionId: string): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  patchReadCache<CachedSessionsPage>(bankerId, SESSIONS_CACHE_KEY, existing => {
    if (!existing) return undefined;
    const filtered = existing.sessions.filter(item => item.id !== sessionId);
    return filtered.length === existing.sessions.length ? existing : { ...existing, sessions: filtered };
  }, { invalidateIfMissing: true });
  patchReadCache<CachedSessionSummary[]>(bankerId, OPEN_SESSIONS_CACHE_KEY, existing => {
    if (!existing) return undefined;
    const filtered = existing.filter(item => item.id !== sessionId);
    return filtered.length === existing.length ? existing : filtered;
  }, { invalidateIfMissing: true });
}

export function patchMinimalRosterPlayer(bankerId: string, action: { kind: 'upsert'; player: MinimalPlayer } | { kind: 'delete'; id: string }): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  patchReadCache<MinimalPlayer[]>(bankerId, ROSTER_MINIMAL_CACHE_KEY, existing => {
    if (!existing) return undefined;
    if (action.kind === 'delete') {
      const filtered = existing.filter(item => item.id !== action.id);
      return filtered.length === existing.length ? existing : filtered;
    }
    return [...existing.filter(item => item.id !== action.player.id), { id: action.player.id, display_name: action.player.display_name }].sort(byPlayerNameKey);
  }, { invalidateIfMissing: true });
}

export function patchPlayersCacheOnRename(bankerId: string, player: MinimalPlayer): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  patchMinimalRosterPlayer(bankerId, { kind: 'upsert', player });
  patchReadCache<CachedRosterPlayer[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY, existing => {
    if (!existing) return undefined;
    let changed = false;
    const next = existing.map(item => {
      if (item.id !== player.id || item.display_name === player.display_name) return item;
      changed = true;
      return { ...item, display_name: player.display_name };
    });
    return changed ? next.sort(byPlayerNameKey) : existing;
  }, { invalidateIfMissing: true });
  patchReadCache<CachedPlayerHistory>(bankerId, playerReportCacheKey(player.id), existing => {
    if (!existing || existing.player.display_name === player.display_name) return existing;
    return { ...existing, player: { ...existing.player, display_name: player.display_name } };
  }, { invalidateIfMissing: true });
}

export function patchPlayersCacheOnDelete(bankerId: string, playerId: string): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  patchMinimalRosterPlayer(bankerId, { kind: 'delete', id: playerId });
  patchReadCache<CachedRosterPlayer[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY, existing => {
    if (!existing) return undefined;
    const filtered = existing.filter(item => item.id !== playerId);
    return filtered.length === existing.length ? existing : filtered;
  }, { invalidateIfMissing: true });
  deleteReadCache(bankerId, playerReportCacheKey(playerId));
}

export function patchPlayersCacheOnRestore(bankerId: string, player: MinimalPlayer): void {
  if (!bankerId || host.isBlocked(bankerId)) return;
  patchMinimalRosterPlayer(bankerId, { kind: 'upsert', player });
  patchReadCache<CachedRosterPlayer[]>(bankerId, PLAYERS_ROSTER_CACHE_KEY, existing => {
    if (!existing) return undefined;
    const current = existing.find(item => item.id === player.id);
    if (current) {
      if (current.display_name === player.display_name) return existing;
      return existing.map(item => item.id === player.id ? { ...item, display_name: player.display_name } : item).sort(byPlayerNameKey);
    }
    return [...existing, { id: player.id, display_name: player.display_name, cumulative: [], outstanding: [] }].sort(byPlayerNameKey);
  }, { invalidateIfMissing: true });
  getOrCreateCache(bankerId).watermarks.set(playerReportCacheKey(player.id), ++globalSeq);
}

export async function prefetchBankerCaches(bankerId: string, client: PrefetchClient, options?: { signal?: AbortSignal; force?: boolean }): Promise<void> {
  const signal = options?.signal;
  if (!bankerId || client.bankerId !== bankerId || !client.isCurrent() || host.isBlocked(bankerId)) return;
  const epoch = host.epoch(bankerId);
  if (!options?.force && prefetchedEpochs.get(bankerId) === epoch) return;
  prefetchedEpochs.set(bankerId, epoch);

  const sessionsToken = beginReadCacheFetch(bankerId, SESSIONS_CACHE_KEY);
  const openToken = beginReadCacheFetch(bankerId, OPEN_SESSIONS_CACHE_KEY);
  const rosterToken = beginReadCacheFetch(bankerId, ROSTER_MINIMAL_CACHE_KEY);
  const playersToken = beginReadCacheFetch(bankerId, PLAYERS_ROSTER_CACHE_KEY);
  const suggestionsToken = beginReadCacheFetch(bankerId, SUGGESTIONS_CACHE_KEY);

  const loadSessions = client.api<{ sessions: CachedSessionSummary[]; next: string | null }>('/api/sessions?q=', 'GET', undefined, signal)
    .then(result => {
      if (client.isCurrent()) commitReadCacheFetch(sessionsToken, { sessions: result.sessions.map(normalizeSessionSummary), next: result.next, nextKnown: true });
    }).catch(() => {});

  const loadOpen = (async () => {
    let cursor: string | null = null;
    const all: CachedSessionSummary[] = [];
    do {
      const page: { sessions: CachedSessionSummary[]; next: string | null } = await client.api(
        `/api/sessions?status=open${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`, 'GET', undefined, signal,
      );
      if (!client.isCurrent() || signal?.aborted) return;
      all.push(...page.sessions.map(normalizeSessionSummary));
      cursor = page.next;
    } while (cursor);
    if (client.isCurrent()) commitReadCacheFetch(openToken, all);
  })().catch(() => {});

  const loadRoster = client.api<{ players: MinimalPlayer[] }>('/api/players?minimal=1', 'GET', undefined, signal)
    .then(result => { if (client.isCurrent()) commitReadCacheFetch(rosterToken, normalizeMinimalPlayers(result.players)); })
    .catch(() => {});

  const loadPlayers = client.api<{ players: CachedRosterPlayer[] }>('/api/players?q=', 'GET', undefined, signal)
    .then(result => { if (client.isCurrent()) commitReadCacheFetch(playersToken, normalizeRosterPlayers(result.players)); })
    .catch(() => {});

  const loadSuggestions = client.api<SessionSuggestions>('/api/suggestions', 'GET', undefined, signal)
    .then(result => { if (client.isCurrent()) commitReadCacheFetch(suggestionsToken, { locations: [...result.locations], games: [...result.games] }); })
    .catch(() => {});

  await Promise.allSettled([loadSessions, loadOpen, loadRoster, loadPlayers, loadSuggestions]);
  if (signal?.aborted && prefetchedEpochs.get(bankerId) === epoch) prefetchedEpochs.delete(bankerId);
}
