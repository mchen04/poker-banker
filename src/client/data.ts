import { observeServerTime } from './clock';
import { clearReloadScroll, currentTableScroll } from './scroll';
import { MAX_MINOR, parseMoney } from '../domain/money';
import type { SessionState } from '../domain/session';
import type { ChatMessageRecord } from '../server/chat/service';
import {
  applyReadCacheBroadcast, byNewestSession, clearBankerReadCache, clearReadCacheMemory, configureReadCache,
  hydrateReadCache, patchPlayersCacheOnRename, type MinimalPlayer, type ReadCacheBroadcast,
} from './cache';

export {
  beginReadCacheFetch, byNewestSession, byPlayerNameKey, clearBankerReadCache, commitReadCacheFetch,
  deleteReadCache, evictSessionFromCache, hydrateReadCache, isReadCacheHydrated,
  normalizeMinimalPlayers, normalizeRosterPlayers, normalizeSessionSummary, OPEN_SESSIONS_CACHE_KEY,
  patchMinimalRosterPlayer, patchPlayersCacheOnDelete, patchPlayersCacheOnRename,
  patchPlayersCacheOnRestore, patchReadCache, peekReadCache, playerNameKey, playerReportCacheKey,
  PLAYERS_ROSTER_CACHE_KEY, prefetchBankerCaches, readCacheKey, ROSTER_MINIMAL_CACHE_KEY,
  seedSessionsFromBootstrap, SESSIONS_CACHE_KEY, SUGGESTIONS_CACHE_KEY, syncSessionStateToCache,
  writeReadCache,
  type CachedCurrencyResult, type CachedOutstanding, type CachedPlayerHistory,
  type CachedRosterPlayer, type CachedSessionSummary, type CachedSessionsPage, type MinimalPlayer,
  type ReadCacheFetchToken, type SessionSuggestions,
} from './cache';

export type Banker = { id: string; username: string };
export class ApiError extends Error {
  constructor(message: string, public status: number, public code: string, public details?: Record<string, unknown>) { super(message); }
}
export class AccountChangedError extends ApiError {
  constructor(public bankerId: string) { super('Account changed. Reload account state to continue.', 409, 'account_changed'); }
}
export class UnverifiedResponseError extends Error {
  constructor(public responseStatus: number) {
    super('Response could not be verified. Reconnect and check the saved result.');
    this.name = 'UnverifiedResponseError';
  }
}
export function isProvenNotApplied(problem: unknown): boolean {
  return problem instanceof ApiError && problem.status >= 400 && problem.status < 500
    && ![401, 403, 408, 415, 429].includes(problem.status)
    && typeof problem.code === 'string' && problem.code.trim().length > 0
    && !['request_failed', 'idempotency_mismatch', 'account_changed'].includes(problem.code);
}
export type OutboxItem = {
  op_id: string;
  banker_id: string;
  session_id: string;
  path: string;
  method: 'POST' | 'PATCH';
  body: Record<string, unknown>;
  label: string;
  order: number;
  status: 'pending' | 'sending' | 'uncertain' | 'rejected';
  delivery?: 'not_sent' | 'uncertain' | 'not_applied';
  error?: string;
  attempts: number;
  next_attempt_at: number;
  lease_until?: number;
  draft_key?: string;
  draft_value?: unknown;
};
export type DraftRequest = { path: string; method: string; body: Record<string, unknown> };
export type DraftCursor = { version?: string | null; submitted?: DraftRequest };
export type DraftConflict = { draft_conflict: true; key: string; value: unknown; version: string | null; message: string };
export class DraftConflictError extends Error {
  readonly draft_conflict = true;
  constructor(public key: string, public value: unknown, public version: string | null, message = 'This draft was edited in another tab. Review the latest draft and submit again.') {
    super(message);
    this.name = 'DraftConflictError';
  }
}
export type SubmittedDraft = { key: string; form: string; request: DraftRequest; cursor: DraftCursor };
type DraftValue = Record<string, unknown> & { __submitted?: DraftRequest; __recovery_request?: DraftRequest; __recovery_currency?: string };
type DraftRecord = { key: string; value: unknown; next_value?: unknown; banker_id: string; updated_at: number; kind?: 'operation_request' | 'acknowledged_operation' | 'recovered_edit'; replay_id?: string };
const acknowledgedKey = (key: string, request: DraftRequest) => `${key.split('/')[0]}/_operations/confirmed/${String(request.body.op_id)}`;
const operationKey = (banker: string, op: unknown) => `${banker}/_operations/requests/${String(op)}`;
const operationMessage = 'An earlier save may already exist. Your edit is kept. Review the game before saving again.';
type SnapshotRecord = { key: string; banker_id: string; state: SessionState; saved_at?: string };
export type ViewerSnapshot = { state: SessionState; savedAt: string };
export type EarlyFetchEntry = {
  path: string;
  startedAt: number;
  respondedAt: number;
  abort: () => void;
  promise: Promise<Response>;
};
export type ColdBootState =
  | { kind: 'banker'; banker: Banker; sessionId: string; remembered: string | null; snapshot: SessionState }
  | { kind: 'viewer'; token: string; snapshot: SessionState; savedAt: string }
  | null;
const EARLY_FETCH_MAX_AGE_MS = 5000;
const COLD_BOOT_HYDRATE_TIMEOUT_MS = 150;
const VIEWER_SNAPSHOT_OWNER = 'viewer';
export const ONLINE_PENDING_DELAY_MS = 150;
export function pendingNoticeDelay(
  item: Pick<OutboxItem, 'op_id' | 'status' | 'attempts'>,
  online: boolean,
  enqueued: { at: number } | undefined,
  now = Date.now(),
): number {
  if (!online || item.status === 'rejected' || item.status === 'uncertain' || item.attempts > 1) return 0;
  if (!enqueued || enqueued.at <= 0) return 0;
  return Math.max(0, ONLINE_PENDING_DELAY_MS - (now - enqueued.at));
}
type PersistedSnapshotMeta = { revision: string; serverNow: string; deletedAt: string | null };
type BankerMirror = {
  bankerId: string;
  hydrated: boolean;
  outboxStale: boolean;
  hasPendingRecoveryCodes: boolean;
  drafts: Map<string, DraftRecord>;
  outbox: Map<string, OutboxItem>;
  snapshots: Map<string, SessionState>;
  persistedSnapshots: Map<string, PersistedSnapshotMeta>;
};
type ChangeScope = 'draft' | 'outbox' | 'both';
type MirrorDelta = {
  banker: string;
  draftPuts?: DraftRecord[];
  draftDeletes?: string[];
  outboxPuts?: OutboxItem[];
  outboxDeletes?: string[];
  cleared?: boolean;
};
type ChannelMessage =
  | 'snapshot'
  | 'changed'
  | { scope: ChangeScope; delta?: MirrorDelta }
  | { scope: 'snapshot'; snapshot: { banker: string; state: SessionState } }
  | { scope: 'viewer-snapshot'; token: string; state: SessionState; savedAt: string }
  | { scope: 'viewer-revoked'; token: string }
  | { scope: 'player-rename'; banker: string; player: MinimalPlayer }
  | { scope: 'cache'; cache: ReadCacheBroadcast };
type PendingDraftEntry = {
  intent: DraftIntent;
  restoreAbsent: boolean;
  resolvers: { resolve: () => void; reject: (error: unknown) => void }[];
};
let database: Promise<IDBDatabase> | undefined;
const draftWrites = new Map<string, Promise<void>>();
const pendingDraftEntries = new Map<string, PendingDraftEntry>();
const enqueueWrites = new Set<Promise<OutboxItem | DraftConflict>>();
export const enqueuedAt = new Map<string, { at: number; scrollY: number }>();
const mirrors = new Map<string, BankerMirror>();
const hydratingMirrors = new Map<string, Promise<void>>();
const mirrorMutations = new Map<string, number>();
const viewerSnapshots = new Map<string, ViewerSnapshot>();
const viewerGenerations = new Map<string, number>();
let coldBootState: ColdBootState = null;
const activeDraftSubmissions = new Map<string, number>();
const playerRenameSeq = new Map<string, number>();
const externalDataWindows = new WeakSet<object>();
type DraftIntent = { value: unknown; revision: number; cursor: DraftCursor; expectedVersion?: string | null; error?: unknown; observations?: Set<DraftCursor> };
type DraftConflictNotice = { key: string; value: unknown; error: DraftConflictError; cursor: DraftCursor };
const draftConflicts = new WeakMap<DraftCursor, DraftConflictNotice>();
const draftConflictNotifications = new Map<string, DraftConflictNotice>();
const observedDraftIntents = new WeakMap<DraftCursor, { key: string; intent: DraftIntent }>();
const unknownDraftVersion = 'unknown';
const draftCursors = new Map<string, DraftCursor>();
const queuedDraftIntents = new Set<DraftIntent>();
type DraftReservation = { cursor: DraftCursor; version?: string | null; value?: unknown; throughRevision: number };
const draftReservations = new Set<DraftReservation>();
const draftIntents = new Map<string, DraftIntent>();
let draftRevision = 0;
const activeClears = new Map<string, IDBTransaction>();
let channel: BroadcastChannel | undefined;
const generations = new Map<string, number>();
const blockedOwners = new Set<string>();
const ownerRequests = new Map<string, Set<AbortController>>();
let inFlightRequests = 0;
export function hasInFlightRequests(): boolean { return inFlightRequests > 0; }
const generation = (banker: string) => generations.get(banker) ?? 0;
const syncRuns = new Map<string, symbol>();
const draftReplays = new Map<string, symbol>();
function bumpMirrorMutation(banker: string): void {
  mirrorMutations.set(banker, (mirrorMutations.get(banker) ?? 0) + 1);
}
export function clearBankerMirror(banker?: string): void {
  clearReadCacheMemory(banker);
  clearAskHistory(banker);
  if (!banker) {
    mirrors.clear();
    hydratingMirrors.clear();
    mirrorMutations.clear();
    activeDraftSubmissions.clear();
    return;
  }
  mirrors.delete(banker);
  hydratingMirrors.delete(banker);
  mirrorMutations.delete(banker);
  for (const key of [...activeDraftSubmissions.keys()]) {
    if (key.startsWith(`${banker}/`)) activeDraftSubmissions.delete(key);
  }
}
export function isMirrorHydrated(banker: string): boolean {
  return mirrors.get(banker)?.hydrated === true;
}
export function beginDraftSubmission(key: string): () => void {
  activeDraftSubmissions.set(key, (activeDraftSubmissions.get(key) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const count = (activeDraftSubmissions.get(key) ?? 1) - 1;
    if (count <= 0) activeDraftSubmissions.delete(key);
    else activeDraftSubmissions.set(key, count);
    const banker = key.split('/')[0]!;
    const mirror = mirrors.get(banker);
    const record = mirror?.hydrated ? mirror.drafts.get(key) : undefined;
    const stillSubmitted = !mirror?.hydrated || Boolean((record?.value as DraftValue | undefined)?.__submitted);
    if (stillSubmitted) emitChange('draft', false);
  };
}
export function isDraftSubmissionInFlight(key: string): boolean {
  return (activeDraftSubmissions.get(key) ?? 0) > 0;
}
function stageMirror(banker: string) {
  const draftPuts: DraftRecord[] = [];
  const draftDeletes: string[] = [];
  const outboxPuts: OutboxItem[] = [];
  const outboxDeletes: string[] = [];
  return {
    putDraft(store: IDBObjectStore, record: DraftRecord) {
      store.put(record);
      draftPuts.push(structuredClone(record));
    },
    delDraft(store: IDBObjectStore, key: string) {
      store.delete(key);
      draftDeletes.push(key);
    },
    putOutbox(store: IDBObjectStore, item: OutboxItem) {
      store.put(item);
      outboxPuts.push(structuredClone(item));
    },
    addOutbox(store: IDBObjectStore, item: OutboxItem) {
      store.add(item);
      outboxPuts.push(structuredClone(item));
    },
    delOutbox(store: IDBObjectStore, op: string) {
      store.delete(op);
      outboxDeletes.push(op);
    },
    recordDraft(record: DraftRecord | undefined) {
      if (record) draftPuts.push(structuredClone(record));
    },
    commit(expectedEpoch?: number): MirrorDelta {
      bumpMirrorMutation(banker);
      const delta: MirrorDelta = {
        banker,
        ...(draftPuts.length ? { draftPuts } : {}),
        ...(draftDeletes.length ? { draftDeletes } : {}),
        ...(outboxPuts.length ? { outboxPuts } : {}),
        ...(outboxDeletes.length ? { outboxDeletes } : {}),
      };
      if (expectedEpoch === undefined || generation(banker) === expectedEpoch) {
        applyMirrorDelta(delta);
      }
      return delta;
    },
  };
}
function applyMirrorDelta(delta: MirrorDelta): void {
  const mirror = mirrors.get(delta.banker);
  if (!mirror?.hydrated) return;
  if (delta.cleared) {
    mirror.drafts.clear();
    mirror.outbox.clear();
    mirror.snapshots.clear();
    mirror.persistedSnapshots.clear();
    mirror.outboxStale = false;
    mirror.hasPendingRecoveryCodes = false;
    return;
  }
  const recoveryKey = draftKey(delta.banker, 'account', 'recovery-codes');
  for (const key of delta.draftDeletes ?? []) {
    mirror.drafts.delete(key);
    if (key === recoveryKey) mirror.hasPendingRecoveryCodes = false;
  }
  for (const record of delta.draftPuts ?? []) {
    if (record.banker_id === delta.banker) {
      mirror.drafts.set(record.key, structuredClone(record));
      if (record.key === recoveryKey) mirror.hasPendingRecoveryCodes = true;
    }
  }
  for (const op of delta.outboxDeletes ?? []) mirror.outbox.delete(op);
  for (const item of delta.outboxPuts ?? []) {
    if (item.banker_id === delta.banker) mirror.outbox.set(item.op_id, structuredClone(item));
  }
}
function recordPersistedSnapshot(mirror: BankerMirror, state: SessionState): void {
  const existing = mirror.persistedSnapshots.get(state.session.id);
  if (existing) {
    const oldRevision = BigInt(existing.revision), newRevision = BigInt(state.revision);
    if (oldRevision > newRevision || (oldRevision === newRevision && Date.parse(existing.serverNow) > Date.parse(state.server_now))) return;
  }
  mirror.persistedSnapshots.set(state.session.id, {
    revision: state.revision,
    serverNow: state.server_now,
    deletedAt: state.session.deleted_at ?? null,
  });
}
function recordSnapshotInMemory(banker: string, state: SessionState, options?: { persisted?: boolean }): SessionState {
  if (!banker || blockedOwners.has(banker)) return state;
  let mirror = mirrors.get(banker);
  if (!mirror) {
    mirror = {
      bankerId: banker, hydrated: false, outboxStale: true, hasPendingRecoveryCodes: false,
      drafts: new Map(), outbox: new Map(), snapshots: new Map(), persistedSnapshots: new Map(),
    };
    mirrors.set(banker, mirror);
  }
  const next = newerSnapshot(mirror.snapshots.get(state.session.id), state);
  mirror.snapshots.set(state.session.id, next);
  if (options?.persisted) recordPersistedSnapshot(mirror, next);
  return next;
}
export function renamePlayerInSessionState(state: SessionState, player: MinimalPlayer): SessionState | null {
  let changed = false;
  const players = state.players.map(item => {
    if (item.id !== player.id || item.display_name === player.display_name) return item;
    changed = true;
    return { ...item, display_name: player.display_name };
  });
  const removed = state.removed_players?.map(item => {
    if (item.id !== player.id || item.display_name === player.display_name) return item;
    changed = true;
    return { ...item, display_name: player.display_name };
  });
  if (!changed) return null;
  return { ...state, players, ...(removed ? { removed_players: removed } : {}) };
}
function patchSnapshotsInMemoryForRename(banker: string, player: MinimalPlayer): void {
  if (!banker || blockedOwners.has(banker)) return;
  const mirror = mirrors.get(banker);
  if (!mirror) return;
  for (const [sessionId, snap] of mirror.snapshots.entries()) {
    const patched = renamePlayerInSessionState(snap, player);
    if (patched) mirror.snapshots.set(sessionId, patched);
  }
}
function dispatchPlayerRenamed(bankerId: string, player: MinimalPlayer, remote: boolean): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(typeof CustomEvent === 'function'
    ? new CustomEvent('pb-player-renamed', { detail: { bankerId, player, remote } })
    : new Event('pb-player-renamed'));
}
export async function patchRenamedPlayer(banker: string, player: MinimalPlayer): Promise<void> {
  if (!banker || blockedOwners.has(banker)) return;
  const clean: MinimalPlayer = { id: player.id, display_name: player.display_name };
  const epoch = generation(banker);
  const seqKey = `${banker}/${clean.id}`;
  const seq = (playerRenameSeq.get(seqKey) ?? 0) + 1;
  playerRenameSeq.set(seqKey, seq);
  patchPlayersCacheOnRename(banker, clean);
  patchSnapshotsInMemoryForRename(banker, clean);
  dispatchPlayerRenamed(banker, clean, false);
  ensureChannel()?.postMessage({ scope: 'player-rename', banker, player: clean } satisfies ChannelMessage);
  try {
    const db = await storage();
    if (blockedOwners.has(banker) || generation(banker) !== epoch || playerRenameSeq.get(seqKey) !== seq) return;
    const transaction = db.transaction('snapshots', 'readwrite');
    const done = complete(transaction);
    const store = transaction.objectStore('snapshots');
    const records = await req(store.getAll()) as SnapshotRecord[];
    if (blockedOwners.has(banker) || generation(banker) !== epoch || playerRenameSeq.get(seqKey) !== seq) { await done; return; }
    for (const record of records) {
      if (!record || record.banker_id !== banker) continue;
      const snap = snapshotState(record);
      if (!snap) continue;
      const patched = renamePlayerInSessionState(snap, clean);
      if (patched) store.put({ ...record, state: patched } satisfies SnapshotRecord);
    }
    await done;
  } catch {}
}
export function peekSnapshot(banker: string, session: string): SessionState | undefined {
  if (!banker || blockedOwners.has(banker)) return undefined;
  return mirrors.get(banker)?.snapshots.get(session);
}
export function peekSnapshots(banker: string): SessionState[] | null {
  if (!banker || blockedOwners.has(banker)) return null;
  const mirror = mirrors.get(banker);
  if (!mirror?.hydrated) return null;
  const states: SessionState[] = [];
  for (const state of mirror.snapshots.values()) {
    if (!state.session.deleted_at) states.push(state);
  }
  return states;
}
function invalidateAllMirrors(): void {
  const bankers = [...mirrors.keys()];
  for (const mirror of mirrors.values()) {
    mirror.hydrated = false;
    mirror.outboxStale = true;
    mirror.persistedSnapshots.clear();
  }
  for (const banker of bankers) void hydrateBankerMirror(banker).catch(() => {});
}
function ensureExternalDataListener(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || externalDataWindows.has(window)) return;
  externalDataWindows.add(window);
  window.addEventListener('pb-data', () => {
    invalidateAllMirrors();
    dispatchLocal('draft', false);
    dispatchLocal('outbox', false);
  });
}
function dispatchLocal(scope: ChangeScope, remote: boolean): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const make = (type: string) => typeof CustomEvent === 'function' ? new CustomEvent(type, { detail: { remote } }) : new Event(type);
  if (scope === 'draft' || scope === 'both') window.dispatchEvent(make('pb-draft'));
  if (scope === 'outbox' || scope === 'both') window.dispatchEvent(make('pb-outbox'));
}
export function invalidateBankerWork(banker: string, options?: { keepMirror?: boolean }): void {
  generations.set(banker, generation(banker) + 1);
  if (!options?.keepMirror) clearBankerMirror(banker);
  for (const controller of ownerRequests.get(banker) ?? []) controller.abort();
}
export function resumeBankerWork(banker: string): void {
  // Always advance generation so any in-flight snapshot clear from a prior reset aborts before deleting new sign-in data.
  invalidateBankerWork(banker, { keepMirror: true });
  blockedOwners.delete(banker);
}
export function blockBankerWork(banker: string): void {
  if (!blockedOwners.has(banker)) {
    blockedOwners.add(banker);
    invalidateBankerWork(banker);
    window.dispatchEvent(Object.assign(new Event('pb-account-changed'), { detail: { bankerId: banker } }));
  }
}
function accountChanged(banker: string): never { blockBankerWork(banker); throw new AccountChangedError(banker); }

function ensureChannel(): BroadcastChannel | undefined {
  if (!channel && typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    channel = new BroadcastChannel('poker-banker');
    channel.onmessage = event => {
      const payload = event.data as ChannelMessage | undefined;
      if (payload === 'snapshot') {
        window.dispatchEvent(new Event('pb-snapshot'));
        return;
      }
      if (payload && typeof payload === 'object' && 'scope' in payload) {
        if (payload.scope === 'snapshot') {
          const applied = Boolean(payload.snapshot?.banker && payload.snapshot.state);
          if (applied) recordSnapshotInMemory(payload.snapshot.banker, payload.snapshot.state, { persisted: true });
          const ev = typeof CustomEvent === 'function' ? new CustomEvent('pb-snapshot', { detail: { inMemory: applied } }) : new Event('pb-snapshot');
          window.dispatchEvent(ev);
          return;
        }
        if (payload.scope === 'viewer-snapshot') {
          if (payload.token && payload.state) {
            const existing = viewerSnapshots.get(payload.token);
            const next = newerSnapshot(existing?.state, payload.state);
            const savedAt = next === payload.state ? payload.savedAt : (existing?.savedAt ?? payload.savedAt);
            viewerSnapshots.set(payload.token, { state: next, savedAt });
            window.dispatchEvent(typeof CustomEvent === 'function'
              ? new CustomEvent('pb-viewer-snapshot', { detail: { token: payload.token, state: next, savedAt } })
              : new Event('pb-viewer-snapshot'));
          }
          return;
        }
        if (payload.scope === 'viewer-revoked') {
          if (payload.token) {
            viewerGenerations.set(payload.token, (viewerGenerations.get(payload.token) ?? 0) + 1);
            viewerSnapshots.delete(payload.token);
            if (coldBootState?.kind === 'viewer' && coldBootState.token === payload.token) coldBootState = null;
            window.dispatchEvent(typeof CustomEvent === 'function'
              ? new CustomEvent('pb-viewer-revoked', { detail: { token: payload.token } })
              : new Event('pb-viewer-revoked'));
          }
          return;
        }
        if (payload.scope === 'player-rename') {
          if (payload.banker && payload.player) {
            patchSnapshotsInMemoryForRename(payload.banker, payload.player);
            dispatchPlayerRenamed(payload.banker, payload.player, true);
          }
          return;
        }
        if (payload.scope === 'cache') {
          applyReadCacheBroadcast(payload.cache);
          return;
        }
        if (payload.delta) applyMirrorDelta(payload.delta);
        else invalidateAllMirrors();
        dispatchLocal(payload.scope, true);
        return;
      }
      invalidateAllMirrors();
      dispatchLocal('both', true);
    };
  }
  return channel;
}
configureReadCache({
  epoch: generation,
  isBlocked: banker => blockedOwners.has(banker),
  broadcast: cache => { ensureChannel()?.postMessage({ scope: 'cache', cache } satisfies ChannelMessage); },
});
function emitChange(scope: ChangeScope, broadcast = true, delta?: MirrorDelta) {
  dispatchLocal(scope, false);
  if (broadcast) {
    ensureChannel()?.postMessage({ scope, ...(delta ? { delta } : {}) } satisfies ChannelMessage);
  }
}
function snapshotChanged(banker?: string, state?: SessionState) {
  ensureChannel()?.postMessage(banker && state ? ({ scope: 'snapshot', snapshot: { banker, state } } satisfies ChannelMessage) : 'snapshot');
}
function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Storage request failed'));
  });
}
function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('Storage transaction failed'));
  });
}
function storage(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const opening = indexedDB.open('poker-banker', 2);
    opening.onerror = () => { database = undefined; reject(opening.error ?? new Error('Could not open local storage')); };
    opening.onblocked = () => window.dispatchEvent(new CustomEvent('pb-storage-blocked'));
    opening.onupgradeneeded = event => {
      const db = opening.result;
      const transaction = opening.transaction!;
      if (event.oldVersion < 1) {
        db.createObjectStore('drafts', { keyPath: 'key' });
        db.createObjectStore('outbox', { keyPath: 'op_id' });
        db.createObjectStore('snapshots', { keyPath: 'key' });
      }
      if (event.oldVersion < 2) {
        for (const name of ['drafts', 'outbox', 'snapshots']) {
          const store = transaction.objectStore(name);
          if (!store.indexNames.contains('banker_id')) store.createIndex('banker_id', 'banker_id');
          const cursor = store.openCursor();
          let order = 0;
          cursor.onsuccess = () => {
            const current = cursor.result;
            if (!current) return;
            const value = current.value as Record<string, unknown>;
            const key = String(value.key ?? current.key);
            const migrated = { ...value, banker_id: value.banker_id ?? key.split('/')[0] };
            if (name === 'drafts') current.update({ ...migrated, updated_at: value.updated_at ?? 0 });
            else if (name === 'outbox') current.update({ order: ++order, attempts: 0, next_attempt_at: 0, status: 'pending', ...migrated });
            else current.update(migrated);
            current.continue();
          };
        }
      }
    };
    opening.onsuccess = () => {
      const db = opening.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
  });
  return database;
}
export async function hydrateBankerMirror(banker: string): Promise<void> {
  if (!banker) return;
  ensureChannel();
  ensureExternalDataListener();
  const inFlight = hydratingMirrors.get(banker);
  if (inFlight) return inFlight;
  const run = (async () => {
    const epoch = generation(banker);
    const beforeMutation = mirrorMutations.get(banker) ?? 0;
    const readCacheReady = hydrateReadCache(banker).catch(() => {});
    const db = await storage();
    if (generation(banker) !== epoch || blockedOwners.has(banker)) { await readCacheReady; return; }
    const transaction = db.transaction(['drafts', 'outbox', 'snapshots'], 'readonly');
    const draftsStore = transaction.objectStore('drafts');
    const recoveryKey = draftKey(banker, 'account', 'recovery-codes');
    const [drafts, outbox, snapshots, recoveryRecord] = await Promise.all([
      req(draftsStore.getAll()) as Promise<DraftRecord[]>,
      req(transaction.objectStore('outbox').getAll()) as Promise<OutboxItem[]>,
      req(transaction.objectStore('snapshots').getAll()) as Promise<SnapshotRecord[]>,
      // Read the exact recovery-codes key in the same transaction so startup fails closed if owner recovery reads are blocked.
      req(draftsStore.get(recoveryKey)) as Promise<DraftRecord | undefined>,
      readCacheReady,
    ]);
    if (generation(banker) !== epoch || blockedOwners.has(banker)) return;
    if ((mirrorMutations.get(banker) ?? 0) !== beforeMutation) {
      hydratingMirrors.delete(banker);
      return hydrateBankerMirror(banker);
    }
    const draftMap = new Map<string, DraftRecord>();
    for (const record of drafts) if (record?.banker_id === banker) draftMap.set(record.key, record);
    const outboxMap = new Map<string, OutboxItem>();
    for (const item of outbox) if (item?.banker_id === banker) outboxMap.set(item.op_id, item);
    const existingMirror = mirrors.get(banker);
    const snapshotMap = new Map<string, SessionState>(existingMirror ? [...existingMirror.snapshots.entries()] : []);
    const persistedSnapshots = new Map<string, PersistedSnapshotMeta>(existingMirror ? [...existingMirror.persistedSnapshots.entries()] : []);
    const nextMirror: BankerMirror = {
      bankerId: banker, hydrated: true, outboxStale: false,
      hasPendingRecoveryCodes: Boolean(recoveryRecord || draftMap.has(recoveryKey)),
      drafts: draftMap, outbox: outboxMap, snapshots: snapshotMap, persistedSnapshots,
    };
    for (const record of snapshots) {
      if (!record || record.banker_id !== banker) continue;
      const state = snapshotState(record);
      if (state) {
        snapshotMap.set(state.session.id, newerSnapshot(snapshotMap.get(state.session.id), state));
        recordPersistedSnapshot(nextMirror, state);
      }
    }
    mirrors.set(banker, nextMirror);
  })();
  hydratingMirrors.set(banker, run);
  try { await run; }
  finally { if (hydratingMirrors.get(banker) === run) hydratingMirrors.delete(banker); }
}
export function warmStorage(bankerId?: string): Promise<void> {
  ensureChannel();
  ensureExternalDataListener();
  return (bankerId ? hydrateBankerMirror(bankerId) : storage().then(() => {})).catch(() => {});
}
async function all<T>(name: string): Promise<T[]> {
  const db = await storage();
  const transaction = db.transaction(name, 'readonly');
  return req(transaction.objectStore(name).getAll()) as Promise<T[]>;
}
function observedServerTime(path: string, method: string, result: unknown, response?: Response): string | null {
  // Idempotent mutations return live clock_timestamp() in X-PB-Server-Now even on cached replays,
  // while their JSON bodies stay excluded because replays can carry stale server_now.
  const header = response?.ok ? response.headers.get('X-PB-Server-Now') : null;
  if (header && Number.isFinite(Date.parse(header))) return header;
  if (result === null || typeof result !== 'object') return null;
  if (method === 'GET' && 'server_now' in result && typeof result.server_now === 'string') return result.server_now;
  // Bootstrap replies read live clock_timestamp() and skip the initial session GET.
  if ((method === 'GET' || (method === 'POST' && path === '/api/auth/login')) && 'initial_session' in result) {
    const initial = result.initial_session;
    if (initial !== null && typeof initial === 'object' && 'server_now' in initial && typeof initial.server_now === 'string') return initial.server_now;
  }
  return null;
}
const EARLY_AUTH_PATTERN = /^\/api\/auth\/me(?:[?#]|$)/;
const EARLY_VIEW_PATTERN = /^\/api\/view\/[^/?]+(?:[?#]|$)/;
function takeEarlyFetch(path: string, allowBaseMatch = false): EarlyFetchEntry | null {
  if (typeof window === 'undefined') return null;
  const holder = window as Window & { __pbEarlyFetch?: EarlyFetchEntry };
  const entry = holder.__pbEarlyFetch;
  if (!entry) return null;
  const matches = entry.path === path || (allowBaseMatch && entry.path === path.split('?')[0]);
  if (!matches) {
    if ((EARLY_AUTH_PATTERN.test(entry.path) && EARLY_AUTH_PATTERN.test(path))
      || (EARLY_VIEW_PATTERN.test(entry.path) && EARLY_VIEW_PATTERN.test(path))) {
      delete holder.__pbEarlyFetch;
      entry.abort();
    }
    return null;
  }
  delete holder.__pbEarlyFetch;
  if (entry.respondedAt > 0 && Date.now() - entry.respondedAt > EARLY_FETCH_MAX_AGE_MS) return null;
  return entry;
}
async function http<T>(path: string, method: string, body: unknown, consume: (response: Response) => Promise<T>, banker?: string, isCurrent = () => true, unchangedPoll = false, signal?: AbortSignal, options?: { timeoutMs?: number | null; headers?: Record<string, string> }): Promise<T> {
  const ensureCurrent = () => { if (!isCurrent()) throw new AccountChangedError(banker!); };
  ensureCurrent();
  const early = !banker && method === 'GET' && body === undefined ? takeEarlyFetch(path, EARLY_VIEW_PATTERN.test(path)) : null;
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs === undefined ? 15000 : options.timeoutMs;
  const remainingTimeoutMs = timeoutMs === null ? null : early ? Math.max(0, timeoutMs - Math.max(0, Date.now() - early.startedAt)) : timeoutMs;
  const timeout = remainingTimeoutMs === null ? undefined : window.setTimeout(() => controller.abort(), remainingTimeoutMs);
  const relay = signal ? () => controller.abort() : undefined;
  const abortEarly = early ? () => early.abort() : undefined;
  if (abortEarly) controller.signal.addEventListener('abort', abortEarly, { once: true });
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relay!, { once: true });
  }
  if (banker) {
    let requests = ownerRequests.get(banker);
    if (!requests) { requests = new Set(); ownerRequests.set(banker, requests); }
    requests.add(controller);
  }
  inFlightRequests++;
  try {
    const response = early
      ? await early.promise
      : await fetch(path, {
          method, credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
          headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(banker ? { 'X-PB-Expected-Banker-ID': banker } : {}), ...(options?.headers ?? {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    if (early && controller.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    ensureCurrent();
    const owner = response.headers.get('X-PB-Banker-ID');
    if (banker && owner && owner !== banker) {
      controller.abort();
      accountChanged(banker);
    }
    if (banker) {
      const unchanged = response.status === 304 && unchangedPoll && method === 'GET' && body === undefined;
      if (!owner && response.status === 401) {
        controller.abort();
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(Object.assign(new Event('pb-unauthorized'), { detail: { bankerId: banker } }));
        }
        throw new ApiError('Sign in to continue', 401, 'unauthorized');
      }
      if ((!owner && !unchanged) || (response.status === 304 && !unchanged) || [204, 205].includes(response.status) || method === 'HEAD') {
        controller.abort();
        throw new UnverifiedResponseError(response.status);
      }
    }
    let result: T;
    try { result = await consume(response); }
    catch (problem) {
      ensureCurrent();
      if (banker && problem instanceof ApiError && problem.status === 409 && problem.code === 'account_changed') accountChanged(banker);
      throw problem;
    }
    ensureCurrent();
    const serverNow = observedServerTime(path, method, result, response);
    if (serverNow) observeServerTime(serverNow);
    return result;
  } finally {
    inFlightRequests--;
    if (timeout !== undefined) window.clearTimeout(timeout);
    if (abortEarly) controller.signal.removeEventListener('abort', abortEarly);
    if (signal && relay) signal.removeEventListener('abort', relay);
    if (banker) {
      const requests = ownerRequests.get(banker);
      requests?.delete(controller);
      if (!requests?.size) ownerRequests.delete(banker);
    }
    if (inFlightRequests === 0) window.dispatchEvent?.(new Event('pb-requests-idle'));
  }
}
async function parse<T>(response: Response): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = body as { error?: { message?: string; code?: string; details?: Record<string, unknown> } };
    throw new ApiError(error.error?.message ?? 'Request failed', response.status, error.error?.code ?? 'request_failed', error.error?.details);
  }
  return body as T;
}
export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  if (!publicRequest(path, method)) throw new Error('This request requires an account-bound client');
  return http(path, method, body, parse<T>, undefined, undefined, false, signal);
}
function publicRequest(path: string, method: string): boolean {
  return (method === 'POST' && ['/api/auth/signup', '/api/auth/login', '/api/auth/recover'].includes(path))
    || (method === 'GET' && /^\/api\/view\/[^/?]+(?:\?.*)?$/.test(path));
}
export type AccountSessions = {
  sessions: { id: string; name: string; played_on: string; currency: string; status: string; revision: string }[];
  initial_session: SessionState | null;
  has_deleted_sessions?: boolean;
  ask_allowed?: boolean;
  ask_history?: ChatMessageRecord[];
};
export function discoverAccount(options: { bootstrap?: boolean; session?: string | null } = {}): Promise<{ banker: Banker } & Partial<AccountSessions>> {
  const params = new URLSearchParams();
  if (options.bootstrap) {
    params.set('bootstrap', '1');
    if (options.session) params.set('session', options.session);
  }
  const query = params.toString();
  return http(query ? `/api/auth/me?${query}` : '/api/auth/me', 'GET', undefined, parse<{ banker: Banker } & Partial<AccountSessions>>);
}
export type BankerClient = {
  bankerId: string;
  isCurrent: () => boolean;
  api: <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  pollSession: (path: string, revision?: string) => Promise<SessionState | undefined>;
  stream: <T>(path: string, body: unknown, consume: (response: Response) => Promise<T>, options?: { signal?: AbortSignal; idempotencyKey?: string }) => Promise<T>;
};
export function bankerClient(banker: string, current = () => true): BankerClient {
  if (typeof banker !== 'string' || !banker || banker.trim() !== banker) throw new Error('An account-bound client requires a banker');
  const epoch = generation(banker);
  const isCurrent = () => !blockedOwners.has(banker) && generation(banker) === epoch && current();
  return Object.freeze({
    bankerId: banker, isCurrent,
    api: <T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) => publicRequest(path, method) ? api<T>(path, method, body, signal) : http(path, method, body, parse<T>, banker, isCurrent, false, signal),
    pollSession: (path: string, revision?: string) => publicRequest(path, 'GET') ? pollSession(path, revision) : http(pollPath(path, revision), 'GET', undefined, consumePoll, banker, isCurrent, !!revision && !/[?#]/.test(path)),
    stream: <T>(path: string, body: unknown, consume: (response: Response) => Promise<T>, options?: { signal?: AbortSignal; idempotencyKey?: string }) =>
      http(path, 'POST', body, async response => {
        if (!response.ok) await parse(response);
        return consume(response);
      }, banker, isCurrent, false, options?.signal, { timeoutMs: null, headers: options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : undefined }),
  });
}
function ownerApi<T>(banker: string, request: DraftRequest, isCurrent: () => boolean): Promise<T> {
  return bankerClient(banker, isCurrent).api<T>(request.path, request.method, request.body);
}
const pollPath = (path: string, revision?: string) => revision ? `${path}?since=${encodeURIComponent(revision)}` : path;
const consumePoll = (response: Response) => response.status === 304 ? Promise.resolve(undefined) : parse<SessionState>(response);
export async function pollSession(path: string, revision?: string): Promise<SessionState | undefined> {
  if (!publicRequest(path, 'GET')) throw new Error('This request requires an account-bound client');
  return http(pollPath(path, revision), 'GET', undefined, consumePoll);
}
export const draftKey = (bankerId: string, sessionId: string, form: string, playerId = '') => `${bankerId}/${sessionId}/${form}/${playerId}`;
function draftVersion(record: DraftRecord | undefined): string | null {
  if (!record) return null;
  const value = record.value;
  const editable = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } as DraftValue : value;
  if (editable && typeof editable === 'object' && !Array.isArray(editable)) delete (editable as DraftValue).__submitted;
  return JSON.stringify([editable, record.next_value]);
}
function cursorFor(key: string, cursor?: DraftCursor): DraftCursor {
  if (cursor) return cursor;
  let existing = draftCursors.get(key);
  if (!existing) { existing = {}; draftCursors.set(key, existing); }
  return existing;
}
function observedDraftIntent(key: string, cursor: DraftCursor): DraftIntent | undefined {
  const intent = draftIntents.get(key);
  const observed = observedDraftIntents.get(cursor);
  return intent && (intent.cursor === cursor || (observed?.key === key && observed.intent === intent)) ? intent : undefined;
}
function rejectDraftIntent(key: string, cursor: DraftCursor, intent: DraftIntent | undefined, problem: unknown): void {
  if (!(problem instanceof DraftConflictError) || !intent || draftIntents.get(key) !== intent) return;
  draftIntents.delete(key);
  const notice = { key, value: intent.value, error: problem, cursor };
  draftConflicts.set(cursor, notice);
  draftConflictNotifications.set(key, notice);
  emitChange('draft', false);
}
function assertDraftVersion(key: string, record: DraftRecord | undefined, expected: string | null | undefined): void {
  const actual = draftVersion(record);
  if (expected === undefined ? record !== undefined : expected !== actual) throw new DraftConflictError(key, record?.value, actual);
}
function editableOperation(value: unknown, review = false): DraftValue | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const editable = value as DraftValue;
  return typeof editable.op_id === 'string' && !editable.__submitted ? { ...editable, op_id: crypto.randomUUID(), ...(review ? { __operation_conflict: operationMessage } : {}) } : undefined;
}
function preserveEntryTime(value: DraftValue, body: Record<string, unknown>): DraftValue {
  const time = typeof body.occurred_at === 'string' && Number.isFinite(Date.parse(body.occurred_at)) ? body.occurred_at : null;
  return { ...value, __recovered_occurred_at: time };
}
function recoveredEntry(value: unknown, body: Record<string, unknown>, currency?: string): DraftValue {
  if (value) return preserveEntryTime(editableOperation(value, true)!, body);
  const exponent = currency ? new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits! : undefined;
  const minor = typeof body.amount_minor === 'string' && /^-?\d+$/.test(body.amount_minor) ? BigInt(body.amount_minor) : undefined;
  const scale = exponent === undefined ? undefined : 10n ** BigInt(exponent);
  const amount = minor !== undefined && scale !== undefined ? `${minor / scale}${exponent ? `.${String(minor % scale).padStart(exponent, '0')}` : ''}` : '';
  return preserveEntryTime(editableOperation({ ...body, amount, __recovery_raw_amount: exponent === undefined, paid_now: body.paid_now ?? body.kind === 'buy_in', method: body.method ?? 'cash', occurred_at: '', note: body.note ?? '' }, true)!, body);
}
function recoverySourceKey(banker: string, session: string, request: DraftRequest): string {
  if (/^\/api\/sessions\/[^/]+\/entries$/.test(request.path)) return draftKey(banker, session, String(request.body.kind ?? 'entry-recovery'), String(request.body.player_id ?? ''));
  const routes: [RegExp, string][] = [
    [/^\/api\/sessions$/, 'new-session'], [/^\/api\/sessions\/[^/]+$/, 'settings'],
    [/\/players$/, 'add-player'], [/\/timing$/, 'timing'], [/\/close$/, 'close'], [/\/reopen$/, 'reopen'],
    [/\/share$/, 'share'], [/\/start$/, 'start'], [/\/void$/, 'correction'], [/^\/api\/players\/[^/]+$/, 'rename'],
    [/\/delete$/, 'delete'], [/\/remove$/, 'remove'], [/\/restore$/, 'restore'],
  ];
  return draftKey(banker, session, routes.find(([pattern]) => pattern.test(request.path))?.[1] ?? 'legacy-command', String(request.body.op_id));
}
function recoveryFormValue(value: unknown, request: DraftRequest): DraftValue {
  if (!value) return request.body;
  const selectedPlayer = /^\/api\/sessions\/[^/]+\/players$/.test(request.path) && typeof request.body.player_id === 'string' ? { player_id: request.body.player_id } : {};
  return { ...selectedPlayer, ...(value as DraftValue) };
}
function recoverOperation(value: unknown, request: DraftRequest, currency?: string): DraftValue {
  const entry = /^\/api\/sessions\/[^/]+\/entries$/.test(request.path);
  const editable = entry ? recoveredEntry(value, request.body, currency) : editableOperation(recoveryFormValue(value, request), true)!;
  return { ...editable, __recovery_request: request, ...(currency ? { __recovery_currency: currency } : {}) };
}
function recoveryMinor(value: unknown, currency: string | undefined): string {
  if (!currency) throw new Error('The session currency is unavailable. Review the amount in minor units.');
  return String(parseMoney(String(value), currency));
}
function recoveryWholeMinor(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) throw new Error(`${label}: use digits only, without decimal points, commas or currency symbols.`);
  const minor = BigInt(value.trim());
  if (minor > MAX_MINOR) throw new Error(`${label}: enter ${MAX_MINOR} minor units or less.`);
  return String(minor);
}
function recoveryRequest(value: DraftValue, request: DraftRequest, currency?: string): DraftRequest {
  const body: Record<string, unknown> = { ...request.body, op_id: value.op_id };
  const entry = /^\/api\/sessions\/[^/]+\/entries$/.test(request.path);
  for (const field of Object.keys(request.body)) if (field in value && field !== 'op_id' && (!entry || !['amount_minor', 'occurred_at'].includes(field))) body[field] = value[field];
  const fields: Record<string, string> = entry ? { kind: 'kind', note: 'note' }
    : /\/timing$/.test(request.path) ? {}
    : /\/void$/.test(request.path) ? {}
    : /\/players$/.test(request.path) ? { search: 'new_player_name' }
    : /^\/api\/players\/[^/]+$/.test(request.path) ? { name: 'display_name' }
    : { name: 'name', played_on: 'played_on', currency: 'currency', location: 'location', game: 'game', reason: 'reason', action: 'action', expected_revision: 'expected_revision', accept_discrepancy_minor: 'accept_discrepancy_minor' };
  for (const [field, target] of Object.entries(fields)) if (field in value && (target in body || (target === 'note' && value[field]))) body[target] = value[field];
  if (entry) {
    const rawAmount = value.__recovery_raw_amount === true || (!value.__recovery_currency && value.amount === '' && typeof value.amount_minor === 'string');
    if (rawAmount) body.amount_minor = value.amount_minor;
    else if ('amount' in value) {
      if (typeof value.amount !== 'string' || !value.amount.trim()) throw new Error('Enter an amount before resubmitting.');
      body.amount_minor = recoveryMinor(value.amount, currency);
    }
    const chip = body.kind === 'buy_in' || body.kind === 'cash_out';
    if (chip && 'paid_now' in value) body.paid_now = value.paid_now;
    if (value.occurred_at) body.occurred_at = new Date(String(value.occurred_at)).toISOString();
    else if ('__recovered_occurred_at' in value) body.occurred_at = value.__recovered_occurred_at;
  }
  if (/\/timing$/.test(request.path)) {
    if ('start' in value) body.started_at = value.start ? new Date(String(value.start)).toISOString() : null;
    if ('end' in value) body.ended_at = value.end ? new Date(String(value.end)).toISOString() : null;
  }
  if (/\/void$/.test(request.path) && 'replacement_amount_minor' in body) {
    if ('amount' in value) body.replacement_amount_minor = recoveryMinor(value.amount, currency);
    if ('replacement_method' in body && 'method' in value) body.replacement_method = value.method;
    if (value.time) body.replacement_occurred_at = new Date(String(value.time)).toISOString();
  }
  if (request.path === '/api/sessions' && request.method === 'POST') {
    if (!('player_ids' in value) && Array.isArray(value.roster_ids)) {
      const ids = value.roster_ids.filter((item): item is string => typeof item === 'string');
      if (ids.length) body.player_ids = ids; else delete body.player_ids;
    }
    if (!('new_player_names' in value) && Array.isArray(value.new_players)) {
      const names = value.new_players
        .filter((item): item is { name: string; selected?: boolean } => !!item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string' && (item as { selected?: unknown }).selected !== false)
        .map(item => item.name);
      if (names.length) body.new_player_names = names; else delete body.new_player_names;
    }
  }
  if ('big_blind_minor' in body && 'blind' in value) body.big_blind_minor = value.blind ? recoveryMinor(value.blind, request.method === 'PATCH' ? currency : String(value.currency ?? currency ?? '')) : null;
  for (const [field, label] of [['amount_minor', 'Amount'], ['replacement_amount_minor', 'Replacement amount'], ['big_blind_minor', 'Big blind']] as const) {
    if (field in body && !(field === 'big_blind_minor' && body[field] === null)) body[field] = recoveryWholeMinor(body[field], label);
  }
  if (body.big_blind_minor === '0') throw new Error('Enter a big blind above zero.');
  if (entry) {
    if (body.amount_minor === '0' && ['buy_in', 'payment_in', 'payment_out', 'expense'].includes(String(body.kind))) throw new Error('Enter an amount above zero. Only a cash-out may be zero.');
    const payment = body.kind === 'payment_in' || body.kind === 'payment_out';
    const paidChip = (body.kind === 'buy_in' || body.kind === 'cash_out') && body.paid_now;
    if ((payment || paidChip) && typeof body.amount_minor === 'string' && body.amount_minor !== '0' && 'method' in value) body.method = value.method;
    else delete body.method;
  }
  return { ...request, body };
}
async function operationRecord(store: IDBObjectStore, banker: string, request: DraftRequest): Promise<DraftRecord | undefined> {
  const current = await req(store.get(operationKey(banker, request.body.op_id))) as DraftRecord | undefined;
  return current ?? await req(store.get(acknowledgedKey(banker, request))) as DraftRecord | undefined;
}
function operationRequest(record: DraftRecord | undefined): DraftRequest | undefined {
  return (record?.value as { request?: DraftRequest } | undefined)?.request;
}
function operationSource(record: DraftRecord | undefined): { key: string; value: unknown } | undefined {
  return (record?.value as { source?: { key: string; value: unknown } } | undefined)?.source;
}
function requestIdentity(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(requestIdentity).join(',')}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${requestIdentity(item)}`).join(',')}}`;
}
const sameRequest = (left: unknown, right: unknown) => requestIdentity(JSON.parse(JSON.stringify(left))) === requestIdentity(JSON.parse(JSON.stringify(right)));
function rememberOperation(store: IDBObjectStore, banker: string, request: DraftRequest, existing: DraftRecord | undefined, acknowledged = false, source?: { key: string; value: unknown }): DraftRecord | undefined {
  const previous = operationRequest(existing);
  if (previous && !sameRequest(previous, request)) throw new Error('This operation belongs to a different request. Review the saved result before continuing.');
  if (existing?.kind === 'acknowledged_operation' && !acknowledged) return;
  const record: DraftRecord = { key: operationKey(banker, request.body.op_id), banker_id: banker, kind: acknowledged ? 'acknowledged_operation' : 'operation_request', value: { request, ...(operationSource(existing) || source ? { source: operationSource(existing) ?? source } : {}) }, updated_at: Date.now() };
  store.put(record);
  return record;
}
function operationNotice(key: string, value: unknown, version: string | null, cursor: DraftCursor): DraftConflictError {
  const error = new DraftConflictError(key, value, version, operationMessage);
  const notice = { key, value, error, cursor };
  draftConflicts.set(cursor, notice);
  draftConflictNotifications.set(key, notice);
  emitChange('draft', false);
  return error;
}
function reserveDraft(cursor: DraftCursor, value?: unknown): DraftReservation {
  const reservation = { cursor, version: cursor.version, value, throughRevision: draftRevision };
  draftReservations.add(reservation);
  return reservation;
}
function advanceDraftCursor(cursor: DraftCursor, previous: string | null | undefined, next: string | null, revision?: number): void {
  const intents = new Set([...queuedDraftIntents, ...draftIntents.values()]);
  const observations = new Set([cursor]);
  for (const intent of intents) {
    if (intent.cursor !== cursor || intent.expectedVersion !== previous) continue;
    for (const observation of intent.observations ?? []) if (observedDraftIntents.get(observation)?.intent === intent) observations.add(observation);
  }
  for (const observation of observations) if (observation.version === previous) observation.version = next;
  for (const reservation of draftReservations) {
    if (revision !== undefined && revision <= reservation.throughRevision && observations.has(reservation.cursor) && reservation.version === previous) reservation.version = next;
  }
  for (const intent of intents) {
    if (observations.has(intent.cursor) && intent.expectedVersion === previous) intent.expectedVersion = next;
  }
}
export function acceptDraftConflict(key: string, cursor: DraftCursor, conflict: Pick<DraftConflict, 'value' | 'version'>): void {
  cursor.version = conflict.version;
  const notice = draftConflicts.get(cursor);
  if (notice?.key === key && notice.error === conflict) draftConflicts.delete(cursor);
  if (conflict instanceof DraftConflictError) forgetDraftConflict(conflict);
  emitChange('draft', false);
}
function forgetDraftConflict(problem: DraftConflictError): boolean {
  const notice = draftConflictNotifications.get(problem.key);
  if (notice?.error !== problem) return false;
  draftConflictNotifications.delete(problem.key);
  if (draftConflicts.get(notice.cursor) === notice) draftConflicts.delete(notice.cursor);
  return true;
}
export function draftConflictNotice(key: string): DraftConflictError | undefined {
  return draftConflictNotifications.get(key)?.error;
}
export function draftConflictNotices(banker?: string): DraftConflictError[] {
  return [...draftConflictNotifications.values()].filter(notice => !banker || notice.key.split('/')[0] === banker).map(notice => notice.error);
}
export function dismissDraftConflict(problem: DraftConflictError): void {
  if (forgetDraftConflict(problem)) emitChange('draft', false);
}
export function peekDraft<T>(key: string, cursor?: DraftCursor, options?: { includeNext?: boolean }): { hit: true; value: T | undefined } | { hit: false } {
  const banker = key.split('/')[0]!;
  const mirror = mirrors.get(banker);
  if (!mirror?.hydrated || draftWrites.has(key)) return { hit: false };
  const record = mirror.drafts.get(key);
  const intent = draftIntents.get(key);
  const stored = record?.value as DraftValue | undefined;
  if (record && !intent && stored?.op_id && !stored.__submitted) {
    if (mirror.drafts.has(operationKey(banker, stored.op_id)) || mirror.drafts.has(acknowledgedKey(key, { path: '', method: '', body: { op_id: stored.op_id } }))) {
      return { hit: false };
    }
  }
  if (!record && intent?.error !== undefined) return { hit: false };
  if (stored?.__operation_conflict && !draftConflictNotice(key)) return { hit: false };
  const observation = cursorFor(key, cursor);
  if (stored?.__submitted) {
    observedDraftIntents.delete(observation);
    observation.version = draftVersion(record);
    if (options?.includeNext && record!.next_value !== undefined) {
      observation.submitted = stored.__submitted;
      return { hit: true, value: structuredClone(record!.next_value) as T };
    }
    return { hit: true, value: structuredClone(record!.value) as T };
  }
  if (intent) {
    observedDraftIntents.set(observation, { key, intent });
    (intent.observations ??= new Set()).add(observation);
    observation.version = intent.expectedVersion;
    return { hit: true, value: structuredClone(intent.value) as T };
  }
  observedDraftIntents.delete(observation);
  observation.version = draftVersion(record);
  return { hit: true, value: record ? structuredClone(record.value) as T : undefined };
}
export async function readDraft<T>(key: string, cursor?: DraftCursor, options?: { includeNext?: boolean }): Promise<T | undefined> {
  await draftWrites.get(key)?.catch(() => {});
  try {
    const db = await storage();
    const store = db.transaction('drafts').objectStore('drafts');
    const record = await req(store.get(key)) as DraftRecord | undefined;
    const banker = key.split('/')[0]!;
    const mirror = mirrors.get(banker);
    if (mirror?.hydrated && !draftWrites.has(key)) {
      if (record) mirror.drafts.set(key, structuredClone(record));
      else mirror.drafts.delete(key);
    }
    const intent = draftIntents.get(key);
    const stored = record?.value as DraftValue | undefined;
    if (record && !intent && stored?.op_id && !stored.__submitted) {
      const claim = await operationRecord(store, key.split('/')[0]!, { path: '', method: '', body: { op_id: stored.op_id } });
      if (claim && !draftIntents.has(key)) {
        const observation = cursorFor(key, cursor);
        observation.version = draftVersion(record);
        const fresh = editableOperation(stored, true)!;
        operationNotice(key, fresh, observation.version, observation);
        await writeDraft(key, fresh, observation);
        operationNotice(key, fresh, observation.version ?? null, observation);
        return readDraft<T>(key, observation, options);
      }
    }
    if (!record && intent?.error !== undefined) {
      const previous = intent.expectedVersion;
      const fresh = editableOperation(intent.value, true);
      if (fresh) { intent.value = fresh; intent.revision = ++draftRevision; }
      intent.expectedVersion = null;
      if (intent.cursor.version === previous) intent.cursor.version = null;
      if (fresh) operationNotice(key, fresh, null, intent.cursor);
      try { await saveDraftIntent(key, intent); }
      catch (problem) { if (!(problem instanceof DraftConflictError)) throw problem; }
      return readDraft<T>(key, cursor, options);
    }
    const observation = cursorFor(key, cursor);
    if (stored?.__operation_conflict && !draftConflictNotice(key)) operationNotice(key, stored, draftVersion(record), observation);
    if ((record?.value as DraftValue | undefined)?.__submitted) {
      observedDraftIntents.delete(observation); observation.version = draftVersion(record);
      if (options?.includeNext && record!.next_value !== undefined) { observation.submitted = stored!.__submitted; return record!.next_value as T; }
      return record!.value as T;
    }
    if (intent) { observedDraftIntents.set(observation, { key, intent }); (intent.observations ??= new Set()).add(observation); }
    else observedDraftIntents.delete(observation);
    observation.version = intent ? intent.expectedVersion : draftVersion(record);
    return (intent ? intent.value : record?.value) as T | undefined;
  } catch (problem) {
    if (problem instanceof DraftConflictError) return readDraft<T>(key, cursor, options);
    const intent = draftIntents.get(key);
    if (intent) {
      const observation = cursorFor(key, cursor);
      const fresh = editableOperation(intent.value, true);
      if (fresh) {
        intent.value = fresh;
        intent.revision = ++draftRevision;
        operationNotice(key, fresh, intent.expectedVersion ?? null, observation);
      }
      observedDraftIntents.set(observation, { key, intent });
      (intent.observations ??= new Set()).add(observation);
      observation.version = intent.expectedVersion;
      return intent.value as T;
    }
    throw problem;
  }
}
function draftWrite(key: string, action: () => Promise<void>): Promise<void> {
  const previous = draftWrites.get(key) ?? Promise.resolve();
  let pending!: Promise<void>;
  pending = previous.catch(() => {}).then(async () => {
    try { await action(); }
    finally { if (draftWrites.get(key) === pending) draftWrites.delete(key); }
  });
  draftWrites.set(key, pending);
  return pending;
}
export function writeDraft(key: string, value: unknown, observation?: DraftCursor): Promise<void> {
  const cursor = cursorFor(key, observation);
  draftConflicts.delete(cursor);
  const intent: DraftIntent = { value: structuredClone(value), revision: ++draftRevision, cursor, expectedVersion: cursor.version, error: draftIntents.get(key)?.error };
  draftIntents.set(key, intent);
  return saveDraftIntent(key, intent);
}
async function executeDraftIntent(key: string, intent: DraftIntent, restoreAbsent: boolean): Promise<void> {
  const banker = key.split('/')[0]!;
  let completion: Promise<void> | undefined;
  try {
    const db = await storage();
    const transaction = db.transaction('drafts', 'readwrite');
    const done = complete(transaction);
    completion = done;
    const store = transaction.objectStore('drafts');
    const existing = await req(store.get(key)) as DraftRecord | undefined;
    const restoring = restoreAbsent && !existing && intent.error !== undefined && draftIntents.get(key) === intent;
    const fresh = restoring ? editableOperation(intent.value, true) : undefined;
    const value = fresh ?? intent.value;
    if (!restoring && (intent.expectedVersion === undefined || (intent.expectedVersion === unknownDraftVersion && !existing))) {
      const observed = draftVersion(existing);
      advanceDraftCursor(intent.cursor, intent.expectedVersion, observed, intent.revision);
      intent.expectedVersion = observed;
    }
    try { assertDraftVersion(key, existing, restoring ? null : intent.expectedVersion); } catch (problem) {
      await done;
      const mirror = mirrors.get(banker);
      if (mirror?.hydrated) {
        if (existing) mirror.drafts.set(key, structuredClone(existing));
        else mirror.drafts.delete(key);
      }
      throw problem;
    }
    let next: DraftRecord;
    if ((existing?.value as DraftValue | undefined)?.__submitted) next = { ...existing!, next_value: value, updated_at: Date.now() };
    else {
      next = { key, banker_id: banker, value, updated_at: Date.now() };
    }
    const staged = stageMirror(banker);
    staged.putDraft(store, next);
    await done;
    const delta = staged.commit();
    intent.cursor.submitted = (next.value as DraftValue | undefined)?.__submitted;
    if (restoring) { intent.value = value; intent.revision = ++draftRevision; }
    advanceDraftCursor(intent.cursor, intent.expectedVersion, draftVersion(next), intent.revision);
    if (draftIntents.get(key) === intent) draftIntents.delete(key);
    if (fresh) operationNotice(key, fresh, draftVersion(next), intent.cursor);
    emitChange('draft', true, delta);
  } catch (problem) {
    await completion?.catch(() => {});
    if (intent.expectedVersion === undefined) {
      advanceDraftCursor(intent.cursor, undefined, unknownDraftVersion, intent.revision);
      intent.expectedVersion = unknownDraftVersion;
    }
    const latest = draftIntents.get(key);
    if (problem instanceof DraftConflictError) {
      rejectDraftIntent(key, intent.cursor, intent, problem);
    } else {
      intent.error = problem;
      if (latest) latest.error ??= problem;
    }
    emitChange('draft', false);
    throw problem;
  }
}
function saveDraftIntent(key: string, intent: DraftIntent, restoreAbsent = false): Promise<void> {
  const banker = key.split('/')[0]!;
  activeClears.get(banker)?.abort();
  queuedDraftIntents.add(intent);
  // Coalesce rapid edits arriving while a previous IDB write is in flight for the same form
  // without delaying the leading write or reporting an uncommitted write as saved.
  const waiting = pendingDraftEntries.get(key);
  if (waiting && !restoreAbsent && !waiting.restoreAbsent && waiting.intent.cursor === intent.cursor) {
    queuedDraftIntents.delete(waiting.intent);
    waiting.intent = intent;
    return new Promise<void>((resolve, reject) => { waiting.resolvers.push({ resolve, reject }); });
  }
  if (draftWrites.has(key) && !restoreAbsent) {
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const promise = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    const entry: PendingDraftEntry = { intent, restoreAbsent, resolvers: [settle] };
    pendingDraftEntries.set(key, entry);
    const pending = draftWrite(key, async () => {
      if (pendingDraftEntries.get(key) === entry) pendingDraftEntries.delete(key);
      try { await executeDraftIntent(key, entry.intent, entry.restoreAbsent); }
      finally { queuedDraftIntents.delete(entry.intent); }
    });
    void pending.then(
      () => { for (const waiter of entry.resolvers) waiter.resolve(); },
      problem => { for (const waiter of entry.resolvers) waiter.reject(problem); },
    );
    return promise;
  }
  const pending = draftWrite(key, () => executeDraftIntent(key, intent, restoreAbsent));
  void pending.finally(() => queuedDraftIntents.delete(intent)).catch(() => {});
  return pending;
}
export function hasPendingLocalWrites(): boolean { return draftIntents.size > 0 || draftWrites.size > 0 || enqueueWrites.size > 0; }
export function draftSaveFailed(key?: string): boolean {
  return key ? draftIntents.get(key)?.error !== undefined : [...draftIntents.values()].some(intent => intent.error !== undefined);
}
export function hasRetainedDraft(key: string, value: unknown): boolean {
  const intent = draftIntents.get(key);
  return intent?.error !== undefined && JSON.stringify(intent.value) === JSON.stringify(value);
}
export function draftConflict(key: string, cursor: DraftCursor, value?: unknown): DraftConflictError | undefined {
  const notice = draftConflicts.get(cursor);
  return notice?.key === key && (value === undefined || JSON.stringify(notice.value) === JSON.stringify(value)) ? notice.error : undefined;
}
export function deleteDraft(key: string, isCurrent = () => true, observation?: DraftCursor): Promise<void> {
  const cursor = cursorFor(key, observation);
  const reservation = reserveDraft(cursor, draftIntents.get(key)?.value);
  const banker = key.split('/')[0]!;
  const epoch = generation(banker);
  const intent = observedDraftIntent(key, cursor);
  const pending = draftWrite(key, async () => {
    const expected = reservation.version;
    const db = await storage();
    if (generation(banker) !== epoch || !isCurrent()) return;
    const transaction = db.transaction('drafts', 'readwrite');
    const done = complete(transaction);
    const store = transaction.objectStore('drafts');
    const existing = await req(store.get(key)) as DraftRecord | undefined;
    if (generation(banker) !== epoch || !isCurrent()) { await done; return; }
    try { assertDraftVersion(key, existing, expected); } catch (problem) { await done; if (isCurrent()) rejectDraftIntent(key, cursor, intent, problem); throw problem; }
    if ((existing?.value as DraftValue | undefined)?.__submitted) { await done; throw new Error('Check the saved result before discarding this submitted form'); }
    const staged = stageMirror(banker);
    staged.delDraft(store, key);
    await done;
    const delta = staged.commit(epoch);
    advanceDraftCursor(cursor, expected, null);
    if (draftIntents.get(key) === intent) draftIntents.delete(key);
    emitChange('draft', true, delta);
  });
  void pending.finally(() => draftReservations.delete(reservation)).catch(() => {});
  return pending;
}
export async function prepareDraftSubmission<T extends object>(key: string, value: T, request: DraftRequest, isCurrent = () => true, observation?: DraftCursor) {
  const cursor = cursorFor(key, observation);
  const reservation = reserveDraft(cursor, value);
  try {
  const banker = key.split('/')[0]!;
  const epoch = generation(banker);
  await draftWrites.get(key);
  const intent = draftIntents.get(key);
  if (intent) await saveDraftIntent(key, intent);
  const expected = reservation.version;
  const db = await storage();
  const current = () => generation(banker) === epoch && isCurrent();
  if (!current()) throw new Error('Account changed. Sign in to check this form.');
  const transaction = db.transaction('drafts', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('drafts');
  const existing = await req(store.get(key)) as DraftRecord | undefined;
  const previous = (existing?.value as DraftValue | undefined)?.__submitted;
  const claimedOperation = await operationRecord(store, banker, request);
  if (!current()) { await done; throw new Error('Account changed. Sign in to check this form.'); }
  const priorRequest = operationRequest(claimedOperation);
  const stored = existing?.value as DraftValue | undefined;
  if ((expected !== undefined && expected !== draftVersion(existing)) || (stored && !previous && JSON.stringify(stored) !== JSON.stringify(value))) {
    await done;
    cursor.version = draftVersion(existing);
    return { request, first: false, value: (stored ?? { ...value, op_id: crypto.randomUUID() }) as T, previouslyConfirmed: true };
  }
  if (!previous && stored?.op_id && stored.op_id !== request.body.op_id) {
    const fresh = stored as T;
    await done;
    cursor.version = draftVersion(existing);
    return { request, first: false, value: fresh, previouslyConfirmed: true };
  }
  if (!previous && priorRequest && !sameRequest(priorRequest, request)) {
    const fresh = { ...recoveryFormValue(value, request), ...value, op_id: crypto.randomUUID(), __operation_conflict: operationMessage, __recovery_request: request };
    const nextRecord = { key, banker_id: banker, value: fresh, updated_at: Date.now() } satisfies DraftRecord;
    const staged = stageMirror(banker);
    staged.putDraft(store, nextRecord);
    await done;
    const delta = staged.commit(epoch);
    advanceDraftCursor(cursor, expected, draftVersion(nextRecord));
    operationNotice(key, fresh, draftVersion(nextRecord), cursor);
    emitChange('draft', true, delta);
    return { request, first: false, value: fresh, previouslyConfirmed: true };
  }
  const selected = previous ?? priorRequest ?? structuredClone(request);
  const next = previous ? existing!.value as T & { __submitted: DraftRequest } : { ...value, __submitted: selected };
  const nextRecord = previous ? existing : { key, banker_id: banker, value: next, updated_at: Date.now() };
  const staged = stageMirror(banker);
  if (!previous) staged.putDraft(store, nextRecord!);
  if (!claimedOperation) staged.recordDraft(rememberOperation(store, banker, selected, claimedOperation, false, { key, value }));
  await done;
  const delta = staged.commit(epoch);
  advanceDraftCursor(cursor, expected, draftVersion(nextRecord));
  emitChange('draft', true, delta);
  return { request: selected, first: !previous && !priorRequest, value: next, previouslyConfirmed: false };
  } finally { draftReservations.delete(reservation); }
}
async function claimDraftReplay(key: string, replayId: string, isCurrent: () => boolean, cursor: DraftCursor, intent: DraftIntent | undefined): Promise<{ value: DraftValue; version: string | null } | undefined> {
  const expected = cursor.version;
  const banker = key.split('/')[0]!;
  await draftWrites.get(key);
  const db = await storage();
  if (!isCurrent()) return;
  const transaction = db.transaction('drafts', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('drafts');
  const existing = await req(store.get(key)) as DraftRecord | undefined;
  const value = existing?.value as DraftValue | undefined;
  if (!isCurrent() || (existing && existing.banker_id !== banker)) { await done; return; }
  try { assertDraftVersion(key, existing, expected); } catch (problem) { await done; if (isCurrent()) rejectDraftIntent(key, cursor, intent, problem); throw problem; }
  if (!value?.__submitted) { await done; return; }
  const staged = stageMirror(banker);
  staged.putDraft(store, { ...existing!, replay_id: replayId });
  await done;
  staged.commit();
  const version = draftVersion(existing);
  advanceDraftCursor(cursor, expected, version);
  return { value, version };
}
async function finishDraftSubmission(key: string, request: DraftRequest, replayId: string, isCurrent: () => boolean, cursor: DraftCursor, expected: string | null, capturedIntent: DraftIntent | undefined, replacement?: object, acknowledge = false, mismatch = false) {
  const banker = key.split('/')[0]!;
  const db = await storage();
  if (!isCurrent()) throw new Error('Account changed. Sign in to check this form.');
  const transaction = db.transaction(['drafts', 'snapshots'], 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('drafts');
  const existing = await req(store.get(key)) as DraftRecord | undefined;
  const operation = mismatch || acknowledge ? await operationRecord(store, banker, request) : undefined;
  const session = /^\/api\/sessions\/([^/]+)/.exec(request.path)?.[1];
  const recoveredSource = mismatch && key.includes('/_operations/uncertain/') ? operationSource(operation)?.key ?? recoverySourceKey(banker, session ?? 'new', request) : undefined;
  const recoveredExisting = recoveredSource ? await req(store.get(recoveredSource)) as DraftRecord | undefined : undefined;
  const recoveredSnapshot = recoveredSource && session ? await req(transaction.objectStore('snapshots').get(snapshotKey(banker, session))) as SnapshotRecord | undefined : undefined;
  const previous = (existing?.value as DraftValue | undefined)?.__submitted;
  const matched = isCurrent() && existing?.banker_id === banker && existing?.replay_id === replayId && !!previous && JSON.stringify(previous) === JSON.stringify(request);
  if (matched) {
    try { assertDraftVersion(key, existing, expected); } catch (problem) { await done; if (isCurrent()) rejectDraftIntent(key, cursor, capturedIntent, problem); throw problem; }
  }
  const editable = existing?.next_value !== undefined ? { ...(existing.next_value as DraftValue), op_id: crypto.randomUUID(), ...(mismatch ? { __operation_conflict: operationMessage } : {}) } : replacement;
  let nextRecord: DraftRecord | undefined;
  const staged = stageMirror(banker);
  if (matched) {
    if (acknowledge) staged.recordDraft(rememberOperation(store, banker, request, operation, true));
    if (editable && recoveredSource) {
      const fresh = recoverOperation(operationSource(operation)?.value, request, snapshotState(recoveredSnapshot)?.session.currency);
      nextRecord = recoveredExisting ?? { key: recoveredSource, banker_id: banker, value: fresh, updated_at: Date.now() };
      if (!recoveredExisting) staged.putDraft(store, nextRecord);
      else staged.putDraft(store, { key: `${banker}/_operations/recovered/${String(request.body.op_id)}/${String(fresh.op_id)}`, banker_id: banker, kind: 'recovered_edit', value: { source_key: recoveredSource, editable: fresh }, updated_at: Date.now() } satisfies DraftRecord);
      staged.delDraft(store, key);
    }
    else if (editable) { nextRecord = { key, banker_id: banker, value: mismatch ? { ...recoveryFormValue(editable, request), __recovery_request: request } : editable, updated_at: Date.now() }; staged.putDraft(store, nextRecord); }
    else staged.delDraft(store, key);
    const original = operationRequest(operation);
    if (mismatch && original && operation?.kind !== 'acknowledged_operation' && !sameRequest(original, request)) {
      const originalKey = `${banker}/_operations/uncertain/${String(request.body.op_id)}`;
      const retained = await req(store.get(originalKey));
      if (!isCurrent()) { transaction.abort(); await done.catch(() => {}); throw new Error('Account changed. Sign in to check this form.'); }
      if (!retained) staged.putDraft(store, { key: originalKey, banker_id: banker, value: { ...(operationSource(operation)?.value as DraftValue | undefined), op_id: original.body.op_id, __submitted: original }, updated_at: Date.now() } satisfies DraftRecord);
    }
  }
  await done;
  const delta = matched ? staged.commit() : undefined;
  if (matched) advanceDraftCursor(cursor, expected, recoveredSource ? null : draftVersion(nextRecord));
  if (matched && mismatch && nextRecord) operationNotice(nextRecord.key, nextRecord.value, draftVersion(nextRecord), recoveredSource ? cursorFor(recoveredSource) : cursor);
  if (matched && mismatch && isCurrent()) window.dispatchEvent(new Event('pb-session-stale'));
  const intent = draftIntents.get(key);
  const retained = intent?.value as DraftValue | undefined;
  if (matched && isCurrent() && intent && retained && !retained.__submitted && retained.op_id === request.body.op_id && (replacement || acknowledge)) {
    draftIntents.set(key, { ...intent, value: { ...retained, op_id: editable ? (editable as DraftValue).op_id : crypto.randomUUID() }, revision: ++draftRevision });
  }
  emitChange('draft', true, delta);
  return matched;
}
function submittedFromRecords(banker: string, records: Iterable<DraftRecord>): SubmittedDraft[] {
  const result: SubmittedDraft[] = [];
  for (const record of records) {
    if (record.banker_id !== banker) continue;
    const request = (record.value as DraftValue | null)?.__submitted;
    if (!request) continue;
    const version = draftVersion(record);
    cursorFor(record.key).version = version;
    result.push({ key: record.key, form: record.key.split('/')[2] ?? 'form', request: structuredClone(request), cursor: { version } });
  }
  return result;
}
export function peekSubmittedDrafts(banker: string): SubmittedDraft[] | null {
  const mirror = mirrors.get(banker);
  if (!mirror?.hydrated) return null;
  return submittedFromRecords(banker, mirror.drafts.values());
}
export async function listSubmittedDrafts(banker: string): Promise<SubmittedDraft[]> {
  return submittedFromRecords(banker, await all<DraftRecord>('drafts'));
}
export type RecoveredDraft = { key: string; source_key: string; value: unknown; source_value: unknown; version: string | null; source_version: string | null; collision: boolean; uncertain: boolean; request?: DraftRequest; request_error?: string; currency?: string; label: string };
function hasRecoveredCandidates(banker: string, records: Iterable<DraftRecord>): boolean {
  for (const record of records) {
    if (record.banker_id !== banker || !record.key.startsWith(`${banker}/`)) continue;
    if (record.kind === 'operation_request' || record.kind === 'acknowledged_operation') continue;
    if (record.kind === 'recovered_edit') return true;
    const raw = record.value;
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as DraftValue : record.key.includes('/_operations/') ? { saved_value: raw } as DraftValue : undefined;
    if (value && !value.__submitted && (value.__operation_conflict || value.__recovery_request || record.key.includes('/_operations/'))) return true;
  }
  return false;
}
export function peekRecoveredDrafts(banker: string): RecoveredDraft[] | null {
  const mirror = mirrors.get(banker);
  if (!mirror?.hydrated) return null;
  return hasRecoveredCandidates(banker, mirror.drafts.values()) ? null : [];
}
export async function listRecoveredDrafts(banker: string): Promise<RecoveredDraft[]> {
  const records = (await all<DraftRecord>('drafts')).filter(record => record.banker_id === banker && record.key.startsWith(`${banker}/`));
  if (!hasRecoveredCandidates(banker, records)) return [];
  const byKey = new Map(records.map(record => [record.key, record]));
  const collisions = new Set(records.filter(record => record.kind === 'recovered_edit').map(record => (record.value as { source_key?: string } | null)?.source_key));
  const snapshots = await all<SnapshotRecord>('snapshots');
  return records.flatMap(record => {
    if (record.kind === 'operation_request' || record.kind === 'acknowledged_operation') return [];
    const collision = record.kind === 'recovered_edit';
    const retained = record.value as { source_key?: string; editable?: unknown } | null;
    const raw = collision ? retained?.editable : record.value;
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as DraftValue : record.key.includes('/_operations/') ? { saved_value: raw } as DraftValue : undefined;
    if (!value || value.__submitted || (!collision && collisions.has(record.key))) return [];
    if (!collision && !value.__operation_conflict && !value.__recovery_request && !record.key.includes('/_operations/')) return [];
    const sourceKey = collision ? retained?.source_key : record.key;
    if (!sourceKey?.startsWith(`${banker}/`)) return [];
    const source = byKey.get(sourceKey);
    const savedRequest = value.__recovery_request;
    const session = savedRequest ? /^\/api\/sessions\/([^/]+)/.exec(savedRequest.path)?.[1] : sourceKey.split('/')[1];
    const currency = value.__recovery_currency ?? snapshotFor(snapshots, banker, session)?.session.currency;
    let request: DraftRequest | undefined;
    let requestError: string | undefined;
    if (savedRequest && typeof savedRequest.path === 'string' && ['POST', 'PATCH'].includes(savedRequest.method) && savedRequest.body && typeof savedRequest.body === 'object' && !Array.isArray(savedRequest.body)) {
      try { request = recoveryRequest(value, savedRequest, currency); }
      catch (problem) { requestError = problem instanceof Error ? problem.message : 'Review the saved fields before resubmitting.'; }
    }
    const label = String(request?.body.kind ?? sourceKey.split('/')[2] ?? 'Saved command').replaceAll('_', ' ');
    return [{ key: record.key, source_key: sourceKey, value, source_value: collision ? source?.value : undefined, version: draftVersion(record), source_version: draftVersion(source), collision, uncertain: !savedRequest, request, request_error: requestError, currency, label }];
  });
}
export async function editRecoveredDraft(recovery: RecoveredDraft, value: unknown, action: 'save' | 'discard' | 'submit', isCurrent = () => true, acceptUncertainDiscard = false): Promise<unknown> {
  const banker = recovery.key.split('/')[0]!;
  const epoch = generation(banker);
  const current = () => generation(banker) === epoch && !blockedOwners.has(banker) && isCurrent();
  if (!current() || !recovery.source_key.startsWith(`${banker}/`)) throw new AccountChangedError(banker);
  if (action === 'discard' && recovery.uncertain && !acceptUncertainDiscard) throw new Error('This operation may already be saved. Confirm that discarding it does not undo a saved operation.');
  await flushOnlyDrafts();
  const db = await storage();
  if (!current()) throw new AccountChangedError(banker);
  const transaction = db.transaction('drafts', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('drafts');
  const record = await req(store.get(recovery.key)) as DraftRecord | undefined;
  const source = recovery.source_key === recovery.key ? record : await req(store.get(recovery.source_key)) as DraftRecord | undefined;
  if (!current()) { await done; throw new AccountChangedError(banker); }
  try {
    assertDraftVersion(recovery.key, record, recovery.version);
    assertDraftVersion(recovery.source_key, source, recovery.source_version);
  } catch (problem) { await done; throw problem; }
  if (!record || record.banker_id !== banker || (source && source.banker_id !== banker)) { await done; throw new AccountChangedError(banker); }
  if ((record.value as DraftValue | undefined)?.__submitted) { await done; throw new Error('This draft was submitted in another tab. Check its saved result before editing or discarding.'); }
  const editable = value as DraftValue;
  if (!editable || typeof editable !== 'object' || Array.isArray(editable) || editable.__submitted) { await done; throw new Error('This recovered draft is not editable.'); }
  let next: DraftRecord | undefined;
  let request: DraftRequest | undefined;
  const staged = stageMirror(banker);
  if (action === 'submit') {
    const original = editable.__recovery_request;
    if (!original) { await done; throw new Error('The original request is unavailable. Keep or discard this draft.'); }
    request = recoveryRequest(editable, original, editable.__recovery_currency ?? recovery.currency);
    if (!request.path.startsWith('/api/') || !['POST', 'PATCH'].includes(request.method)) { await done; throw new Error('The original request cannot be resubmitted.'); }
    request.body.op_id = crypto.randomUUID();
    const claimed = await operationRecord(store, banker, request);
    if (!current()) { await done; throw new AccountChangedError(banker); }
    staged.recordDraft(rememberOperation(store, banker, request, claimed, false, { key: record.key, value: editable }));
    next = { key: record.key, banker_id: banker, value: { ...editable, op_id: request.body.op_id, __recovery_request: request, __submitted: request }, updated_at: Date.now() };
    staged.putDraft(store, next);
  } else if (action === 'discard') staged.delDraft(store, record.key);
  else {
    const saved = { ...editable };
    next = { ...record, value: recovery.collision ? { source_key: recovery.source_key, editable: saved } : saved, updated_at: Date.now() };
    staged.putDraft(store, next);
  }
  await done;
  const delta = staged.commit(epoch);
  if (!current()) throw new AccountChangedError(banker);
  const notice = draftConflictNotice(recovery.key);
  if (notice) forgetDraftConflict(notice);
  emitChange('draft', true, delta);
  if (action === 'submit') return replaySubmittedDraft(record.key, current, { version: draftVersion(next) });
}

export async function resolveRecoveredDraft(recovery: RecoveredDraft, useRecovered: boolean, isCurrent = () => true): Promise<void> {
  const banker = recovery.key.split('/')[0]!;
  const epoch = generation(banker);
  const current = () => generation(banker) === epoch && !blockedOwners.has(banker) && isCurrent();
  if (!current() || !recovery.source_key.startsWith(`${banker}/`)) throw new AccountChangedError(banker);
  await flushOnlyDrafts();
  const db = await storage();
  if (!current()) throw new AccountChangedError(banker);
  const transaction = db.transaction('drafts', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('drafts');
  const record = await req(store.get(recovery.key)) as DraftRecord | undefined;
  const source = await req(store.get(recovery.source_key)) as DraftRecord | undefined;
  if (!current()) { await done; throw new AccountChangedError(banker); }
  try {
    assertDraftVersion(recovery.key, record, recovery.version);
    assertDraftVersion(recovery.source_key, source, recovery.source_version);
  } catch (problem) { await done; throw problem; }
  if (!record || record.kind !== 'recovered_edit' || record.banker_id !== banker) { await done; throw new Error('This recovered edit was already reviewed in another tab.'); }
  const retained = record.value as { source_key: string; editable: unknown };
  if (retained.source_key !== recovery.source_key || (source && source.banker_id !== banker)) { await done; throw new AccountChangedError(banker); }
  const staged = stageMirror(banker);
  if (useRecovered) {
    if ((source?.value as DraftValue | undefined)?.__submitted) { await done; throw new Error('Check the submitted form\u2019s saved result before replacing its later draft.'); }
    const editable = editableOperation(retained.editable, true);
    if (!editable) { await done; throw new Error('This recovered edit is not an editable form.'); }
    staged.putDraft(store, { key: recovery.source_key, banker_id: banker, value: editable, updated_at: Date.now() } satisfies DraftRecord);
  }
  staged.delDraft(store, recovery.key);
  await done;
  const delta = staged.commit(epoch);
  if (!current()) return;
  const notice = draftConflictNotice(recovery.source_key);
  if (notice) forgetDraftConflict(notice);
  emitChange('draft', true, delta);
}
export async function replaySubmittedDraft<T>(key: string, isCurrent = () => true, observation?: DraftCursor): Promise<T> {
  const cursor = cursorFor(key, observation);
  const capturedIntent = observedDraftIntent(key, cursor);
  const banker = key.split('/')[0]!;
  const epoch = generation(banker);
  const replay = Symbol();
  const replayId = crypto.randomUUID();
  draftReplays.set(key, replay);
  const current = () => generation(banker) === epoch && draftReplays.get(key) === replay && isCurrent();
  const ensureCurrent = () => { if (!current()) throw new Error('Account changed or this form is no longer open. Check your saved work.'); };
  try {
    ensureCurrent();
    if (!observation) { await readDraft(key, cursor); ensureCurrent(); }
    const claimed = await claimDraftReplay(key, replayId, current, cursor, capturedIntent);
    ensureCurrent();
    const value = claimed?.value;
    const request = value?.__submitted;
    if (!request || !request.path.startsWith('/api/') || !['POST', 'PATCH'].includes(request.method)) throw new Error('There is no submitted form to check');
    let result: T;
    try { result = await ownerApi<T>(banker, request, current); }
    catch (problem) {
      if (problem instanceof AccountChangedError) throw problem;
      ensureCurrent();
      emitChange('draft', false);
      const mismatch = problem instanceof ApiError && problem.status === 409 && problem.code === 'idempotency_mismatch';
      if (isProvenNotApplied(problem) || mismatch) {
        const editable = { ...value, op_id: crypto.randomUUID(), ...(mismatch ? { __operation_conflict: operationMessage } : {}) };
        delete editable.__submitted;
        if (!await finishDraftSubmission(key, request, replayId, current, cursor, claimed!.version, capturedIntent, editable, false, mismatch)) throw new Error('This submitted form was cleared or checked in another tab. Check your signed-in account.');
      }
      throw problem;
    }
    ensureCurrent();
    if (!await finishDraftSubmission(key, request, replayId, current, cursor, claimed!.version, capturedIntent, undefined, true)) throw new Error('This submitted form was cleared or checked in another tab. Check your signed-in account.');
    ensureCurrent();
    return result;
  } finally { if (draftReplays.get(key) === replay) draftReplays.delete(key); }
}
async function flushOnlyDrafts(): Promise<void> {
  while (draftWrites.size) await Promise.allSettled([...draftWrites.values()]);
  await Promise.allSettled([...draftIntents].map(([key, intent]) => saveDraftIntent(key, intent, true)));
  if (draftIntents.size) throw new Error('Not saved on this device. Retry saving draft before continuing.');
}
export async function flushDraftWrites(): Promise<void> {
  await flushOnlyDrafts();
  while (draftWrites.size || enqueueWrites.size) await Promise.allSettled([...draftWrites.values(), ...enqueueWrites]);
  if (draftIntents.size) throw new Error('Not saved on this device. Retry saving draft before continuing.');
}
export async function hasAnyOutbox(): Promise<boolean> {
  await flushDraftWrites();
  return (await all<OutboxItem>('outbox')).length > 0;
}
const snapshotKey = (banker: string, session: string) => `${banker}/${session}`;
export const viewerSnapshotKey = (token: string) => `${VIEWER_SNAPSHOT_OWNER}/${token}`;
export function peekViewerSnapshot(token: string): ViewerSnapshot | undefined {
  const saved = viewerSnapshots.get(token);
  return saved ? { state: structuredClone(saved.state), savedAt: saved.savedAt } : undefined;
}
export async function readViewerSnapshot(token: string): Promise<ViewerSnapshot | undefined> {
  if (!token) return undefined;
  ensureChannel();
  const gen = viewerGenerations.get(token) ?? 0;
  const db = await storage();
  const record = await req(db.transaction('snapshots').objectStore('snapshots').get(viewerSnapshotKey(token))) as SnapshotRecord | undefined;
  if ((viewerGenerations.get(token) ?? 0) !== gen) return undefined;
  const state = snapshotState(record);
  if (!state || state.session.deleted_at) return undefined;
  const savedAt = typeof record?.saved_at === 'string' && Number.isFinite(Date.parse(record.saved_at))
    ? record.saved_at
    : (Number.isFinite(Date.parse(state.server_now)) ? state.server_now : new Date().toISOString());
  const existing = viewerSnapshots.get(token);
  const next = newerSnapshot(existing?.state, state);
  const nextSavedAt = next === existing?.state && existing ? existing.savedAt : savedAt;
  viewerSnapshots.set(token, { state: next, savedAt: nextSavedAt });
  return { state: structuredClone(next), savedAt: nextSavedAt };
}
export async function storeViewerSnapshot(token: string, state: SessionState, savedAt = new Date().toISOString()): Promise<void> {
  if (!token) return;
  ensureChannel();
  const gen = viewerGenerations.get(token) ?? 0;
  const existingMem = viewerSnapshots.get(token);
  const memNext = newerSnapshot(existingMem?.state, state);
  const memSavedAt = memNext === existingMem?.state && existingMem && BigInt(existingMem.state.revision) > BigInt(state.revision) ? existingMem.savedAt : savedAt;
  viewerSnapshots.set(token, { state: memNext, savedAt: memSavedAt });
  const db = await storage();
  if ((viewerGenerations.get(token) ?? 0) !== gen) return;
  const transaction = db.transaction('snapshots', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('snapshots');
  const key = viewerSnapshotKey(token);
  const existing = await req(store.get(key)) as SnapshotRecord | undefined;
  if ((viewerGenerations.get(token) ?? 0) !== gen) { await done; return; }
  const prior = snapshotState(existing);
  const next = newerSnapshot(prior, state);
  const advanced = snapshotAdvanced(prior, next);
  const nextSavedAt = prior && BigInt(prior.revision) > BigInt(state.revision) && typeof existing?.saved_at === 'string' ? existing.saved_at : savedAt;
  store.put({ key, banker_id: VIEWER_SNAPSHOT_OWNER, state: next, saved_at: nextSavedAt } satisfies SnapshotRecord);
  await done;
  if ((viewerGenerations.get(token) ?? 0) === gen) {
    viewerSnapshots.set(token, { state: next, savedAt: nextSavedAt });
    if (advanced) ensureChannel()?.postMessage({ scope: 'viewer-snapshot', token, state: next, savedAt: nextSavedAt } satisfies ChannelMessage);
  }
}
export async function deleteViewerSnapshot(token: string): Promise<void> {
  if (!token) return;
  ensureChannel();
  viewerGenerations.set(token, (viewerGenerations.get(token) ?? 0) + 1);
  viewerSnapshots.delete(token);
  if (coldBootState?.kind === 'viewer' && coldBootState.token === token) coldBootState = null;
  const db = await storage();
  const transaction = db.transaction('snapshots', 'readwrite');
  const done = complete(transaction);
  transaction.objectStore('snapshots').delete(viewerSnapshotKey(token));
  await done;
  ensureChannel()?.postMessage({ scope: 'viewer-revoked', token } satisfies ChannelMessage);
}
export function peekColdBoot(): ColdBootState {
  return coldBootState;
}
export function clearColdBoot(bankerId?: string): void {
  if (!bankerId || (coldBootState?.kind === 'banker' && coldBootState.banker.id === bankerId)) coldBootState = null;
}
export async function prepareColdBoot(timeoutMs = COLD_BOOT_HYDRATE_TIMEOUT_MS): Promise<ColdBootState> {
  coldBootState = null;
  if (typeof window === 'undefined' || typeof location === 'undefined') return null;
  const bounded = <T>(work: Promise<T>): Promise<T | undefined> => new Promise(resolve => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(undefined), timeoutMs);
    work.then(value => finish(value), () => finish(undefined));
  });
  if (location.pathname.startsWith('/v/')) {
    const token = location.pathname.split('/')[2] || null;
    if (!token) return null;
    const saved = await bounded(readViewerSnapshot(token));
    if (saved && !saved.state.session.deleted_at) {
      coldBootState = { kind: 'viewer', token, snapshot: saved.state, savedAt: saved.savedAt };
    }
    return coldBootState;
  }
  const savedBanker = storedBanker();
  if (!savedBanker) return null;
  try {
    if (localStorage.getItem('pb-pending-codes')?.startsWith(`${savedBanker.id}/`)) return null;
  } catch { return null; }
  const hydratedOk = await bounded(hydrateBankerMirror(savedBanker.id).then(() => true, () => false));
  if (!hydratedOk) return null;
  if (storedBankerId() !== savedBanker.id) return null;
  const mirror = mirrors.get(savedBanker.id);
  if (!mirror?.hydrated || mirror.hasPendingRecoveryCodes) return null;
  const urlSession = new URLSearchParams(location.search).get('session');
  const savedSession = storedSessionId(savedBanker.id);
  if (urlSession) {
    const snap = peekSnapshot(savedBanker.id, urlSession);
    if (snap && !snap.session.deleted_at) {
      coldBootState = { kind: 'banker', banker: savedBanker, sessionId: urlSession, remembered: null, snapshot: snap };
    }
  } else if (savedSession) {
    const snap = peekSnapshot(savedBanker.id, savedSession);
    if (snap && !snap.session.deleted_at) {
      coldBootState = { kind: 'banker', banker: savedBanker, sessionId: savedSession, remembered: savedSession, snapshot: snap };
    }
  } else {
    const snaps = peekSnapshots(savedBanker.id) ?? [];
    const sorted = [...snaps].sort((left, right) => byNewestSession(
      { ...left.session, revision: left.revision },
      { ...right.session, revision: right.revision },
    ));
    const newest = sorted[0];
    if (newest && !newest.session.deleted_at) {
      coldBootState = { kind: 'banker', banker: savedBanker, sessionId: newest.session.id, remembered: null, snapshot: newest };
    }
  }
  return coldBootState;
}
export async function readSnapshot(banker: string, session: string): Promise<SessionState | undefined> {
  const db = await storage();
  const record = await req(db.transaction('snapshots').objectStore('snapshots').get(snapshotKey(banker, session))) as SnapshotRecord | undefined;
  return snapshotState(record);
}
export function newerSnapshot(existing: SessionState | undefined, incoming: SessionState): SessionState {
  if (!existing) return incoming;
  const oldRevision = BigInt(existing.revision), newRevision = BigInt(incoming.revision);
  return oldRevision > newRevision || (oldRevision === newRevision && Date.parse(existing.server_now) > Date.parse(incoming.server_now)) ? existing : incoming;
}
function snapshotAdvanced(existing: SessionState | undefined, incoming: SessionState): boolean {
  if (!existing) return true;
  const oldRevision = BigInt(existing.revision), newRevision = BigInt(incoming.revision);
  return newRevision > oldRevision || (newRevision === oldRevision && Date.parse(incoming.server_now) > Date.parse(existing.server_now));
}
export async function storeSnapshot(banker: string, state: SessionState, options?: { skipSameRevisionWithinMs?: number }): Promise<void> {
  const epoch = generation(banker);
  if (blockedOwners.has(banker)) return;
  const mirror = mirrors.get(banker);
  const persisted = mirror?.hydrated ? mirror.persistedSnapshots.get(state.session.id) : undefined;
  if (persisted) {
    const persistedRev = BigInt(persisted.revision);
    const incomingRev = BigInt(state.revision);
    if (persistedRev > incomingRev) return;
    if (persistedRev === incomingRev && persisted.deletedAt === (state.session.deleted_at ?? null)) {
      const deltaMs = Date.parse(state.server_now) - Date.parse(persisted.serverNow);
      if (Number.isFinite(deltaMs) && deltaMs <= 0) {
        recordSnapshotInMemory(banker, state);
        return;
      }
      if (options?.skipSameRevisionWithinMs !== undefined) {
        // Avoid contending on poker-banker's SQLite/IDB write lock with drafts/outbox during warm-reload bootstrap
        // when the ledger revision is unchanged and any running timer snapshot is still fresh.
        const runningTimer = state.timing.elapsed_ms !== null && state.session.ended_at === null;
        if (!runningTimer || (Number.isFinite(deltaMs) && deltaMs < options.skipSameRevisionWithinMs)) {
          recordSnapshotInMemory(banker, state);
          return;
        }
      }
    }
  }
  recordSnapshotInMemory(banker, state);
  const db = await storage();
  if (blockedOwners.has(banker) || generation(banker) !== epoch) return;
  const transaction = db.transaction('snapshots', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('snapshots');
  const key = snapshotKey(banker, state.session.id);
  const existing = await req(store.get(key)) as SnapshotRecord | undefined;
  if (blockedOwners.has(banker) || generation(banker) !== epoch) { await done; return; }
  const prior = snapshotState(existing);
  const next = newerSnapshot(prior, state);
  const advanced = snapshotAdvanced(prior, next);
  store.put({ key, banker_id: banker, state: next } satisfies SnapshotRecord);
  await done;
  if (!blockedOwners.has(banker) && generation(banker) === epoch) {
    recordSnapshotInMemory(banker, next, { persisted: true });
    if (advanced) snapshotChanged(banker, next);
  }
}
export async function deleteSnapshot(banker: string, session: string): Promise<void> {
  if (!banker || !session) return;
  const epoch = generation(banker);
  const mirror = mirrors.get(banker);
  mirror?.snapshots.delete(session);
  mirror?.persistedSnapshots.delete(session);
  const db = await storage();
  if (generation(banker) !== epoch) return;
  const transaction = db.transaction('snapshots', 'readwrite');
  const done = complete(transaction);
  transaction.objectStore('snapshots').delete(snapshotKey(banker, session));
  await done;
}
function snapshotState(record: unknown): SessionState | undefined {
  if (!record || typeof record !== 'object') return;
  const state = (record as { state?: unknown }).state;
  if (!state || typeof state !== 'object') return;
  const value = state as { revision?: unknown; session?: unknown; players?: unknown; entries?: unknown; totals?: unknown };
  const session = value.session;
  if (typeof value.revision !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value.revision) || !session || typeof session !== 'object') return;
  const fields = session as { id?: unknown; name?: unknown; played_on?: unknown; currency?: unknown; status?: unknown };
  if (typeof fields.id !== 'string' || typeof fields.name !== 'string' || typeof fields.played_on !== 'string' || typeof fields.currency !== 'string') return;
  if (fields.status !== 'open' && fields.status !== 'closed') return;
  if (!Array.isArray(value.players) || !Array.isArray(value.entries) || !value.totals || typeof value.totals !== 'object') return;
  return state as SessionState;
}
function snapshotFor(records: SnapshotRecord[], banker: string, session: string | undefined): SessionState | undefined {
  for (const record of records) {
    const state = snapshotState(record);
    if (state && record.banker_id === banker && state.session.id === session) return state;
  }
}
export async function listSnapshots(banker: string): Promise<SessionState[]> {
  const states: SessionState[] = [];
  for (const record of await all<SnapshotRecord>('snapshots')) {
    if (!record || record.banker_id !== banker) continue;
    const state = snapshotState(record);
    if (state && !state.session.deleted_at) states.push(state);
  }
  return states;
}
export async function clearBankerSnapshots(banker: string): Promise<void> {
  if (!banker) return;
  clearColdBoot(banker);
  clearBankerMirror(banker);
  const epoch = generation(banker);
  const db = await storage();
  if (generation(banker) !== epoch) return;
  const transaction = db.transaction('snapshots', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('snapshots');
  const records = await req(store.getAll()) as SnapshotRecord[];
  if (generation(banker) !== epoch) { await done; return; }
  for (const record of records) {
    if (record?.banker_id === banker || (typeof record?.key === 'string' && record.key.startsWith(`${banker}/`))) store.delete(record.key);
  }
  await done;
  if (generation(banker) === epoch) await clearBankerReadCache(banker, { broadcast: true });
}
export function storedBanker(): Banker | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem('pb-banker') ?? 'null') as { id?: unknown; username?: unknown } | null;
    if (typeof stored?.id === 'string' && stored.id && typeof stored.username === 'string' && stored.username) {
      return { id: stored.id, username: stored.username };
    }
    return undefined;
  } catch { return undefined; }
}
export function storedBankerId(): string | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem('pb-banker') ?? 'null') as { id?: unknown } | null;
    return typeof stored?.id === 'string' && stored.id ? stored.id : undefined;
  } catch { return undefined; }
}
export function storedSessionId(bankerId?: string): string | null {
  if (!bankerId) return null;
  try {
    const value = localStorage.getItem(`pb-session-${bankerId}`);
    return value ? value : null;
  } catch { return null; }
}
export function storedAskAllowed(bankerId?: string): boolean {
  if (!bankerId) return false;
  try { return localStorage.getItem(`pb-ask-${bankerId}`) === '1'; }
  catch { return false; }
}
export function saveAskAllowed(bankerId: string, allowed: boolean): void {
  if (!bankerId) return;
  try {
    if (allowed) localStorage.setItem(`pb-ask-${bankerId}`, '1');
    else localStorage.removeItem(`pb-ask-${bankerId}`);
  } catch {}
}
// Keep Ask chat history strictly in memory per banker epoch so messages and proposals never persist to IndexedDB or localStorage.
type AskHistoryEntry = { epoch: number; messages: ChatMessageRecord[]; updatedAt: number };
const askHistoryMemory = new Map<string, AskHistoryEntry>();
const askHistoryInFlight = new Map<string, { epoch: number; promise: Promise<ChatMessageRecord[] | undefined> }>();
export function clearAskHistory(banker?: string): void {
  if (!banker) {
    askHistoryMemory.clear();
    askHistoryInFlight.clear();
    return;
  }
  askHistoryMemory.delete(banker);
  askHistoryInFlight.delete(banker);
}
export function seedAskHistory(banker: string, messages: ChatMessageRecord[], options?: { silent?: boolean }): void {
  if (!banker || blockedOwners.has(banker)) return;
  askHistoryMemory.set(banker, { epoch: generation(banker), messages: structuredClone(messages), updatedAt: Date.now() });
  if (!options?.silent && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(typeof CustomEvent === 'function'
      ? new CustomEvent('pb-ask-history', { detail: { bankerId: banker } })
      : new Event('pb-ask-history'));
  }
}
export function peekAskHistory(banker: string): { messages: ChatMessageRecord[]; updatedAt: number } | undefined {
  if (!banker || blockedOwners.has(banker)) return undefined;
  const entry = askHistoryMemory.get(banker);
  if (!entry || entry.epoch !== generation(banker)) return undefined;
  return { messages: structuredClone(entry.messages), updatedAt: entry.updatedAt };
}
export function peekAskHistoryInFlight(banker: string): Promise<ChatMessageRecord[] | undefined> | undefined {
  if (!banker || blockedOwners.has(banker)) return undefined;
  const entry = askHistoryInFlight.get(banker);
  return entry && entry.epoch === generation(banker) ? entry.promise : undefined;
}
export function prefetchAskHistory(client: BankerClient): Promise<ChatMessageRecord[] | undefined> {
  const banker = client.bankerId;
  if (!banker || !client.isCurrent() || blockedOwners.has(banker)) return Promise.resolve(undefined);
  const epoch = generation(banker);
  const existing = askHistoryInFlight.get(banker);
  if (existing && existing.epoch === epoch) return existing.promise;
  const promise = client.api<{ messages: ChatMessageRecord[] }>('/api/chat/history?limit=50', 'GET')
    .then(result => {
      if (client.isCurrent() && generation(banker) === epoch && !blockedOwners.has(banker)) {
        seedAskHistory(banker, result.messages);
        return result.messages;
      }
      return undefined;
    })
    .finally(() => {
      if (askHistoryInFlight.get(banker)?.promise === promise) askHistoryInFlight.delete(banker);
    });
  askHistoryInFlight.set(banker, { epoch, promise });
  return promise;
}
export function clearStoredBanker(bankerId?: string): void {
  let storedId: string | undefined;
  let corrupt = false;
  try {
    const raw = localStorage.getItem('pb-banker');
    if (raw !== null) {
      const parsed = JSON.parse(raw) as { id?: unknown } | null;
      storedId = typeof parsed?.id === 'string' && parsed.id ? parsed.id : undefined;
      if (!storedId) corrupt = true;
    }
  } catch { corrupt = true; }
  try {
    if (corrupt || (bankerId && storedId === bankerId)) localStorage.removeItem('pb-banker');
    if (bankerId) {
      if (localStorage.getItem('pb-pending-codes')?.startsWith(`${bankerId}/`)) localStorage.removeItem('pb-pending-codes');
      localStorage.removeItem(`pb-session-${bankerId}`);
      localStorage.removeItem(`pb-display-${bankerId}`);
      localStorage.removeItem(`pb-ask-${bankerId}`);
    }
    if (corrupt || (bankerId && (!storedId || storedId === bankerId))) localStorage.removeItem('pb-display');
  } catch {}
  clearReloadScroll(corrupt ? undefined : bankerId ? `${bankerId}:` : undefined);
}
export type DeletedSession = { id: string; name: string; played_on: string; currency: string; status: 'open' | 'closed'; revision: string; deleted_at: string };
export type DeletedPlayer = { id: string; display_name: string; deleted_at: string };
export function listDeletedSessions(client: BankerClient, before?: string | null, signal?: AbortSignal): Promise<{ sessions: DeletedSession[]; next: string | null }> {
  return client.api<{ sessions: DeletedSession[]; next: string | null }>(`/api/sessions/deleted${before ? `?before=${encodeURIComponent(before)}` : ''}`, 'GET', undefined, signal);
}
export function listDeletedPlayers(client: BankerClient, before?: string | null, signal?: AbortSignal): Promise<{ players: DeletedPlayer[]; next: string | null }> {
  return client.api<{ players: DeletedPlayer[]; next: string | null }>(`/api/players/deleted${before ? `?before=${encodeURIComponent(before)}` : ''}`, 'GET', undefined, signal);
}
export function peekOutbox(banker: string): OutboxItem[] | null {
  const mirror = mirrors.get(banker);
  if (!mirror?.hydrated || mirror.outboxStale) return null;
  return [...mirror.outbox.values()].map(item => structuredClone(item)).sort((a, b) => a.order - b.order);
}
export async function listOutbox(banker: string): Promise<OutboxItem[]> {
  return (await all<OutboxItem>('outbox')).filter(item => item.banker_id === banker).sort((a, b) => a.order - b.order);
}
type EnqueueInput = {
  banker_id: string; session_id: string; path: string; method?: 'POST' | 'PATCH'; body: Record<string, unknown>; label: string; draft_key?: string; draft_cursor?: DraftCursor; draft_value?: unknown;
};
export function enqueue(input: EnqueueInput): Promise<OutboxItem | DraftConflict> {
  activeClears.get(input.banker_id)?.abort();
  const pending = enqueueRecord(input);
  enqueueWrites.add(pending);
  void pending.finally(() => enqueueWrites.delete(pending)).catch(() => {});
  return pending;
}
async function enqueueRecord(input: EnqueueInput): Promise<OutboxItem | DraftConflict> {
  const cursor = input.draft_key ? cursorFor(input.draft_key, input.draft_cursor) : undefined;
  const reservation = cursor ? reserveDraft(cursor, input.draft_value) : undefined;
  try {
  const epoch = generation(input.banker_id);
  await flushOnlyDrafts();
  const expected = reservation?.version;
  const op = input.body.op_id;
  if (typeof op !== 'string') throw new Error('An entry needs its operation ID');
  enqueuedAt.set(op, { at: navigator.onLine ? Date.now() : 0, scrollY: currentTableScroll() });
  const db = await storage();
  if (epoch !== generation(input.banker_id)) throw new Error('Sign in again before saving this draft');
  const transaction = db.transaction(['outbox', 'drafts', 'snapshots'], 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('outbox');
  const drafts = transaction.objectStore('drafts');
  let draft: DraftRecord | undefined;
  if (input.draft_key) {
    draft = await req(drafts.get(input.draft_key)) as DraftRecord | undefined;
    if ((draft !== undefined && expected === undefined) || (expected !== undefined && draftVersion(draft) !== expected) || (input.draft_value !== undefined && draft && JSON.stringify(draft.value) !== JSON.stringify(input.draft_value))) {
      await done;
      const problem = new DraftConflictError(input.draft_key, draft?.value, draftVersion(draft));
      return { draft_conflict: true, key: problem.key, value: problem.value, version: problem.version, message: problem.message };
    }
    if ((draft?.value as DraftValue | undefined)?.__submitted) { await done; throw new Error('Check the saved result before submitting this form again'); }
  }
  const records = await req(store.getAll()) as OutboxItem[];
  const existing = records.find(item => item.op_id === op);
  const request = { path: input.path, method: input.method ?? 'POST', body: input.body };
  const claimed = await operationRecord(drafts, input.banker_id, request);
  const prior = operationRequest(claimed) ?? (existing ? { path: existing.path, method: existing.method, body: existing.body } : undefined);
  const staged = stageMirror(input.banker_id);
  if (prior && !sameRequest(prior, request)) {
    const key = input.draft_key ?? recoverySourceKey(input.banker_id, input.session_id, request);
    const snapshot = await req(transaction.objectStore('snapshots').get(snapshotKey(input.banker_id, input.session_id))) as SnapshotRecord | undefined;
    const currentDraft = input.draft_key ? draft : await req(drafts.get(key)) as DraftRecord | undefined;
    if (epoch !== generation(input.banker_id)) { await done; throw new AccountChangedError(input.banker_id); }
    const fresh = recoverOperation(input.draft_value ?? draft?.value, request, snapshotState(snapshot)?.session.currency);
    const next = !input.draft_key && currentDraft ? currentDraft : { key, banker_id: input.banker_id, value: fresh, updated_at: Date.now() } satisfies DraftRecord;
    if (!input.draft_key && currentDraft) staged.putDraft(drafts, { key: `${input.banker_id}/_operations/recovered/${op}/${String(fresh.op_id)}`, banker_id: input.banker_id, kind: 'recovered_edit', value: { source_key: key, editable: fresh }, updated_at: Date.now() } satisfies DraftRecord);
    else staged.putDraft(drafts, next);
    await done;
    const delta = staged.commit(epoch);
    if (cursor) advanceDraftCursor(cursor, expected, draftVersion(next));
    const problem = operationNotice(key, next.value, draftVersion(next), cursor ?? cursorFor(key));
    emitChange('draft', true, delta);
    return { draft_conflict: true, key, value: next.value, version: problem.version, message: problem.message };
  }
  if (existing) {
    if (existing.banker_id !== input.banker_id || existing.path !== input.path || existing.method !== (input.method ?? 'POST') || !sameRequest(existing.body, input.body)) {
      transaction.abort();
      await done.catch(() => {});
      throw new Error('This draft operation already has different content');
    }
    await done;
    return existing;
  }
  const item: OutboxItem = {
    op_id: op, banker_id: input.banker_id, session_id: input.session_id, path: input.path, method: input.method ?? 'POST',
    body: input.body, label: input.label, order: records.reduce((maximum, item) => Math.max(maximum, item.order), 0) + 1,
    attempts: 0, next_attempt_at: 0, status: 'pending', delivery: 'not_sent',
    ...(input.draft_key ? { draft_key: input.draft_key, draft_value: input.draft_value ?? draft?.value } : {}),
  };
  if (!claimed) staged.recordDraft(rememberOperation(drafts, input.banker_id, request, claimed, false, input.draft_key ? { key: input.draft_key, value: input.draft_value ?? draft?.value } : undefined));
  staged.addOutbox(store, item);
  if (input.draft_key) staged.delDraft(drafts, input.draft_key);
  await done;
  const delta = staged.commit(epoch);
  if (cursor) advanceDraftCursor(cursor, expected, null);
  emitChange('both', true, delta);
  return item;
  } finally { if (reservation) draftReservations.delete(reservation); }
}
async function updateItem(op: string, update: (item: OutboxItem) => OutboxItem): Promise<void> {
  const db = await storage();
  const transaction = db.transaction('outbox', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('outbox');
  const item = await req(store.get(op)) as OutboxItem | undefined;
  let staged: ReturnType<typeof stageMirror> | undefined;
  if (item) {
    staged = stageMirror(item.banker_id);
    staged.putOutbox(store, update(item));
  }
  await done;
  const delta = staged?.commit();
  emitChange('outbox', true, delta);
}
export function outboxUncertain(item: OutboxItem): boolean {
  return item.delivery === 'uncertain' || (item.delivery === undefined && (item.attempts > 0 || item.status === 'sending' || item.status === 'uncertain'));
}
export async function retryItem(op: string): Promise<void> {
  await updateItem(op, item => ({ ...item, status: outboxUncertain(item) ? 'uncertain' : 'pending', error: undefined, next_attempt_at: 0, lease_until: 0 }));
}
export async function discardItem(op: string, acceptMayExist = false): Promise<void> {
  const db = await storage();
  const transaction = db.transaction('outbox', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('outbox');
  const item = await req(store.get(op)) as OutboxItem | undefined;
  if (item?.status === 'sending' && (item.lease_until ?? 0) > Date.now()) {
    await done;
    throw new Error('Wait for this entry to finish saving before discarding');
  }
  if (item && outboxUncertain(item) && !acceptMayExist) {
    await done;
    throw new Error('This entry may already exist on the server. Check its saved result before discarding, or explicitly accept that it may exist.');
  }
  const staged = item ? stageMirror(item.banker_id) : undefined;
  if (staged) staged.delOutbox(store, op);
  else store.delete(op);
  await done;
  const delta = staged?.commit();
  emitChange('outbox', true, delta);
}
export async function hasUnsent(banker: string): Promise<boolean> {
  return (await readBankerWork(banker)).hasUnsent;
}
export type BankerWork = { bankerId: string; fingerprint: string; hasUnsent: boolean };
function workSnapshot(banker: string, drafts: DraftRecord[], outbox: OutboxItem[]): BankerWork {
  const ownedDrafts = drafts.filter(record => record.banker_id === banker && !['operation_request', 'acknowledged_operation'].includes(record.kind ?? '')).sort((a, b) => a.key.localeCompare(b.key));
  const ownedOutbox = outbox.filter(item => item.banker_id === banker).sort((a, b) => a.op_id.localeCompare(b.op_id));
  const dirty = [...draftIntents].filter(([key]) => key.split('/')[0] === banker).map(([key, intent]) => ({ key, revision: intent.revision, value: intent.value })).sort((a, b) => a.key.localeCompare(b.key));
  return { bankerId: banker, fingerprint: JSON.stringify([ownedDrafts, ownedOutbox, dirty]), hasUnsent: ownedDrafts.length > 0 || ownedOutbox.length > 0 || dirty.length > 0 };
}
export function peekBankerWork(banker: string): BankerWork | null {
  const mirror = mirrors.get(banker);
  if (!mirror?.hydrated || mirror.outboxStale || enqueueWrites.size > 0) return null;
  for (const key of draftWrites.keys()) if (key.startsWith(`${banker}/`)) return null;
  return workSnapshot(banker, [...mirror.drafts.values()], [...mirror.outbox.values()]);
}
function requireConsent(work: BankerWork, consent?: BankerWork): void {
  if (consent ? consent.bankerId !== work.bankerId || consent.fingerprint !== work.fingerprint : work.hasUnsent) throw new Error('Local work changed. Review and explicitly discard the current unsent entries and drafts before signing out.');
}
export async function readBankerWork(banker: string): Promise<BankerWork> {
  while (draftWrites.size || enqueueWrites.size) await Promise.allSettled([...draftWrites.values(), ...enqueueWrites]);
  const db = await storage();
  const transaction = db.transaction(['drafts', 'outbox'], 'readonly');
  const [drafts, outbox] = await Promise.all([req(transaction.objectStore('drafts').getAll()) as Promise<DraftRecord[]>, req(transaction.objectStore('outbox').getAll()) as Promise<OutboxItem[]>]);
  return workSnapshot(banker, drafts, outbox);
}
export async function verifyBankerWork(banker: string, consent?: BankerWork): Promise<void> {
  requireConsent(await readBankerWork(banker), consent);
}
export async function clearBankerData(banker: string, consent?: BankerWork): Promise<void> {
  while (draftWrites.size || enqueueWrites.size) await Promise.allSettled([...draftWrites.values(), ...enqueueWrites]);
  const db = await storage();
  const transaction = db.transaction(['drafts', 'outbox', 'snapshots'], 'readwrite');
  const done = complete(transaction);
  activeClears.set(banker, transaction);
  try {
    const [drafts, outbox, snapshots] = await Promise.all([
      req(transaction.objectStore('drafts').getAll()) as Promise<DraftRecord[]>,
      req(transaction.objectStore('outbox').getAll()) as Promise<OutboxItem[]>,
      req(transaction.objectStore('snapshots').getAll()) as Promise<SnapshotRecord[]>,
    ]);
    requireConsent(workSnapshot(banker, drafts, outbox), consent);
    const accepted = [...draftIntents].filter(([key]) => key.split('/')[0] === banker);
    for (const record of drafts) if (record.banker_id === banker) transaction.objectStore('drafts').delete(record.key);
    for (const item of outbox) if (item.banker_id === banker) transaction.objectStore('outbox').delete(item.op_id);
    for (const record of snapshots) if (record?.banker_id === banker) transaction.objectStore('snapshots').delete(record.key);
    await done;
    for (const [key, intent] of accepted) if (draftIntents.get(key) === intent) draftIntents.delete(key);
    invalidateBankerWork(banker);
    clearColdBoot(banker);
    await clearBankerReadCache(banker, { broadcast: true });
    emitChange('both', true, { banker, cleared: true });
  } catch (problem) {
    try { transaction.abort(); } catch {}
    await done.catch(() => {});
    throw problem;
  } finally {
    if (activeClears.get(banker) === transaction) activeClears.delete(banker);
  }
}
function canSkipOutboxRead(banker: string): boolean {
  const mirror = mirrors.get(banker);
  return Boolean(mirror?.hydrated && !mirror.outboxStale && mirror.outbox.size === 0);
}
async function claim(banker: string, isCurrent: () => boolean): Promise<OutboxItem | undefined> {
  const db = await storage();
  if (!isCurrent()) return;
  const transaction = db.transaction('outbox', 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('outbox');
  const items = (await req(store.getAll()) as OutboxItem[]).filter(item => item.banker_id === banker).sort((a, b) => a.order - b.order);
  if (!isCurrent()) { await done; return; }
  const heads = new Map<string, OutboxItem>();
  for (const item of items) if (!heads.has(item.session_id)) heads.set(item.session_id, item);
  const now = Date.now();
  const item = [...heads.values()].find(item => item.status !== 'rejected' && item.next_attempt_at <= now && (item.lease_until ?? 0) <= now);
  const staged = stageMirror(banker);
  if (item) {
    item.status = 'sending';
    item.delivery = 'uncertain';
    item.attempts++;
    item.lease_until = now + 30000;
    staged.putOutbox(store, item);
  }
  await done;
  if (item) staged.commit();
  const mirror = mirrors.get(banker);
  if (mirror?.hydrated && isCurrent()) {
    mirror.outbox.clear();
    for (const row of items) mirror.outbox.set(row.op_id, structuredClone(row));
    mirror.outboxStale = false;
  }
  return item;
}
function sameClaim(current: OutboxItem | undefined, item: OutboxItem): current is OutboxItem {
  return !!current && current.banker_id === item.banker_id && current.status === 'sending' && current.attempts === item.attempts && current.lease_until === item.lease_until;
}
async function settleClaim(item: OutboxItem, isCurrent: () => boolean, error?: unknown): Promise<void> {
  const db = await storage();
  const transaction = db.transaction(['outbox', 'drafts', 'snapshots'], 'readwrite');
  const done = complete(transaction);
  const store = transaction.objectStore('outbox');
  const current = await req(store.get(item.op_id)) as OutboxItem | undefined;
  const staged = stageMirror(item.banker_id);
  if (sameClaim(current, item) && isCurrent() && error instanceof ApiError && error.status === 409 && error.code === 'idempotency_mismatch') {
    const drafts = transaction.objectStore('drafts');
    const request = { path: item.path, method: item.method, body: item.body };
    const operation = await operationRecord(drafts, item.banker_id, request);
    const key = item.draft_key ?? recoverySourceKey(item.banker_id, item.session_id, request);
    const existing = await req(drafts.get(key)) as DraftRecord | undefined;
    const snapshot = await req(transaction.objectStore('snapshots').get(snapshotKey(item.banker_id, item.session_id))) as SnapshotRecord | undefined;
    const earlier = operationRequest(operation);
    const earlierKey = `${item.banker_id}/_operations/uncertain/${item.op_id}`;
    const retained = earlier && !sameRequest(earlier, request) && operation?.kind !== 'acknowledged_operation' ? await req(drafts.get(earlierKey)) : undefined;
    if (!isCurrent()) { await done; return; }
    const fresh = recoverOperation(item.draft_value, request, snapshotState(snapshot)?.session.currency);
    const next = existing ?? { key, banker_id: item.banker_id, value: fresh, updated_at: Date.now() } satisfies DraftRecord;
    if (!existing) staged.putDraft(drafts, next);
    else staged.putDraft(drafts, { key: `${item.banker_id}/_operations/recovered/${item.op_id}/${String(fresh.op_id)}`, banker_id: item.banker_id, kind: 'recovered_edit', value: { source_key: key, editable: fresh }, updated_at: Date.now() } satisfies DraftRecord);
    if (!operation) staged.recordDraft(rememberOperation(drafts, item.banker_id, request, operation));
    if (earlier && !sameRequest(earlier, request) && operation?.kind !== 'acknowledged_operation' && !retained) staged.putDraft(drafts, { key: earlierKey, banker_id: item.banker_id, value: { op_id: earlier.body.op_id, __submitted: earlier }, updated_at: Date.now() } satisfies DraftRecord);
    staged.delOutbox(store, item.op_id);
    await done;
    const delta = staged.commit();
    if (isCurrent()) {
      operationNotice(key, next.value, draftVersion(next), cursorFor(key));
      window.dispatchEvent(new Event('pb-session-stale'));
    }
    emitChange('both', true, delta);
    return;
  }
  let settled = false;
  if (sameClaim(current, item)) {
    const valid = isCurrent();
    const unauthorized = error instanceof ApiError && error.status === 401;
    const rejected = valid && error instanceof ApiError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
    staged.putOutbox(store, {
      ...current, status: rejected ? 'rejected' : 'uncertain', delivery: valid && isProvenNotApplied(error) ? 'not_applied' : 'uncertain',
      next_attempt_at: valid && !unauthorized ? Date.now() + Math.min(30000, 1000 * 2 ** Math.min(current.attempts, 5)) : 0,
      lease_until: 0, error: valid && error instanceof Error ? error.message : 'Save not confirmed. Check your saved entry.',
    } satisfies OutboxItem);
    settled = true;
  }
  await done;
  const delta = settled ? staged.commit() : undefined;
  emitChange('outbox', true, delta);
}
function sessionResponse(value: unknown): SessionState | undefined {
  if (!value || typeof value !== 'object' || !('session' in value)) return;
  const session = (value as { session?: unknown }).session;
  return session && typeof session === 'object' && 'id' in session && typeof (session as { id?: unknown }).id === 'string' ? value as SessionState : undefined;
}
async function acknowledge(banker: string, item: OutboxItem, response: unknown, isCurrent: () => boolean) {
  const db = await storage();
  if (!isCurrent()) return;
  const transaction = db.transaction(['snapshots', 'outbox', 'drafts'], 'readwrite');
  const done = complete(transaction);
  const queued = await req(transaction.objectStore('outbox').get(item.op_id)) as OutboxItem | undefined;
  if (!isCurrent() || !sameClaim(queued, item)) { await done; return undefined; }
  const state = sessionResponse(response);
  let latest: SessionState | undefined;
  let updated = false;
  if (state) {
    const store = transaction.objectStore('snapshots');
    const key = snapshotKey(banker, state.session.id);
    const existing = await req(store.get(key)) as SnapshotRecord | undefined;
    if (!isCurrent()) { await done; return undefined; }
    const prior = snapshotState(existing);
    latest = newerSnapshot(prior, state);
    updated = snapshotAdvanced(prior, latest);
    store.put({ key, banker_id: banker, state: latest } satisfies SnapshotRecord);
  }
  const request = { path: item.path, method: item.method, body: item.body };
  const operation = await operationRecord(transaction.objectStore('drafts'), banker, request);
  if (!isCurrent()) { await done; return undefined; }
  const staged = stageMirror(banker);
  staged.recordDraft(rememberOperation(transaction.objectStore('drafts'), banker, request, operation, true, item.draft_key ? { key: item.draft_key, value: item.draft_value } : undefined));
  staged.delOutbox(transaction.objectStore('outbox'), item.op_id);
  await done;
  const delta = staged.commit();
  if (latest && isCurrent()) {
    recordSnapshotInMemory(banker, latest, { persisted: true });
    if (updated) snapshotChanged(banker, latest);
  }
  emitChange('both', true, delta);
  return latest;
}
export function syncOutbox(banker: string, onSaved: (state: SessionState, item: OutboxItem, receipt: SessionState) => void, onChange: () => void): () => void {
  const epoch = generation(banker);
  const run = Symbol();
  syncRuns.set(banker, run);
  let stopped = false;
  let running = false;
  let pumping = false;
  let rescan = false;
  let timer: number | undefined;
  let timerAt = Infinity;
  const isCurrent = () => !stopped && generation(banker) === epoch && syncRuns.get(banker) === run;
  ensureChannel();
  ensureExternalDataListener();
  const drain = async (): Promise<boolean> => {
    if (running || !isCurrent() || !navigator.onLine) return false;
    running = true;
    try {
      while (isCurrent() && navigator.onLine) {
        if (canSkipOutboxRead(banker)) break;
        const item = await claim(banker, isCurrent);
        if (!item) break;
        if (!isCurrent()) { await settleClaim(item, isCurrent); break; }
        onChange();
        if (!isCurrent()) { await settleClaim(item, isCurrent); break; }
        let response: unknown;
        try {
          response = await ownerApi<unknown>(banker, item, isCurrent);
        } catch (error) {
          await settleClaim(item, isCurrent, error);
          if (error instanceof ApiError && error.status === 401) return true;
          if (!isCurrent()) break;
          continue;
        }
        if (!isCurrent()) { await settleClaim(item, isCurrent); break; }
        let latest: SessionState | undefined;
        try {
          latest = await acknowledge(banker, item, response, isCurrent);
        } catch (error) {
          await settleClaim(item, isCurrent, error).catch(() => {});
          throw error;
        }
        if (!isCurrent()) { await settleClaim(item, isCurrent); break; }
        if (latest) onSaved(latest, item, response as SessionState);
      }
      return false;
    } finally { running = false; }
  };
  const schedule = (delay: number) => {
    if (!isCurrent()) return;
    const wait = Math.max(0, delay);
    const due = Date.now() + wait;
    if (timer !== undefined && timerAt <= due) return;
    if (timer !== undefined) window.clearTimeout(timer);
    timerAt = due;
    timer = window.setTimeout(() => { timer = undefined; timerAt = Infinity; void pump().catch(onStorageError); }, wait);
  };
  const pump = async () => {
    if (pumping) { rescan = true; return; }
    if (!isCurrent()) return;
    pumping = true;
    let pausedOnAuth = false;
    try {
      if (navigator.onLine) {
        pausedOnAuth = await drain();
        if (!isCurrent() || pausedOnAuth) return;
      }
      if (canSkipOutboxRead(banker)) return;
      const cached = peekOutbox(banker);
      const items = (cached ?? await listOutbox(banker)).filter(item => item.status !== 'rejected');
      if (!isCurrent() || !items.length) return;
      if (!navigator.onLine) { schedule(500); return; }
      const now = Date.now();
      let delay = 30000;
      for (const item of items) {
        const wait = Math.max(0, item.next_attempt_at - now, (item.lease_until ?? 0) - now);
        if (wait < delay) delay = wait;
      }
      schedule(Math.max(250, Math.min(delay, 30000)));
    } finally {
      pumping = false;
      if (pausedOnAuth) rescan = false;
      else if (rescan && isCurrent()) { rescan = false; schedule(0); }
    }
  };
  const signal = (event?: Event) => {
    if (!isCurrent()) return;
    const remote = (event as CustomEvent<{ remote?: boolean }> | undefined)?.detail?.remote === true;
    // Defer peer-tab outbox claims briefly so the tab that enqueued an entry claims it first and displays its own Saved/Undo feedback.
    if (remote) schedule(250);
    else void pump().catch(onStorageError);
    if (isCurrent()) onChange();
  };
  const visibility = () => { if (!isCurrent()) return; if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return; signal(); };
  const online = () => {
    if (!isCurrent()) return;
    const mirror = mirrors.get(banker);
    if (mirror) mirror.outboxStale = true;
    void listOutbox(banker).then(items => isCurrent() ? Promise.all(items.filter(item => item.status === 'pending' || item.status === 'uncertain').map(item => updateItem(item.op_id, current => isCurrent() && current.status !== 'sending' ? { ...current, next_attempt_at: 0 } : current))) : undefined).then(() => signal()).catch(onStorageError);
  };
  window.addEventListener('online', online);
  window.addEventListener('pb-outbox', signal);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility);
  signal();
  return () => {
    stopped = true;
    if (syncRuns.get(banker) === run) syncRuns.delete(banker);
    if (timer !== undefined) window.clearTimeout(timer);
    window.removeEventListener('online', online);
    window.removeEventListener('pb-outbox', signal);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility);
  };
}
function onStorageError(error: unknown) {
  window.dispatchEvent(new CustomEvent('pb-storage-error', { detail: error instanceof Error ? error.message : 'Local storage failed' }));
}
export async function requestPersistence(): Promise<void> {
  try { await navigator.storage?.persist?.(); } catch {}
}
