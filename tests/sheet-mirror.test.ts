import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DraftCursor, OutboxItem } from '../src/client/data';

type Row = Record<string, unknown>;
type TxRecord = { stores: string[]; mode: IDBTransactionMode };

function mirrorIndexedDb(seed: { drafts?: Row[]; outbox?: Row[]; snapshots?: Row[] } = {}) {
  const stores = {
    drafts: new Map((seed.drafts ?? []).map(row => [String(row.key), structuredClone(row)])),
    outbox: new Map((seed.outbox ?? []).map(row => [String(row.op_id), structuredClone(row)])),
    snapshots: new Map((seed.snapshots ?? []).map(row => [String(row.key), structuredClone(row)])),
  };
  const transactions: TxRecord[] = [];
  let holdPut: { started: () => void; release?: () => void; abort?: () => void } | undefined;
  let active: (() => void) | undefined;
  const waiting: (() => void)[] = [];

  const db = {
    transaction(names: string | string[], mode: IDBTransactionMode = 'readonly') {
      transactions.push({ stores: Array.isArray(names) ? [...names] : [names], mode });
      let local: typeof stores;
      let busy = false;
      let finished = false;
      let paused = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const operations: (() => void)[] = [];
      const release = () => { finished = true; if (timer) clearTimeout(timer); active = undefined; waiting.shift()?.(); };
      const abort = () => { tx.error = new DOMException('Storage quota exceeded', 'QuotaExceededError'); tx.onabort?.(); release(); };
      const pump = () => {
        if (finished || busy || paused || active !== start) return;
        const operation = operations.shift();
        if (operation) { busy = true; queueMicrotask(() => { operation(); busy = false; pump(); }); }
        else timer = setTimeout(() => { if (mode === 'readwrite') Object.assign(stores, local); tx.oncomplete?.(); release(); }, 0);
      };
      const request = (action: () => unknown, writing = false) => {
        const out: { result?: unknown; onsuccess?: () => void } = {};
        if (timer) clearTimeout(timer);
        operations.push(() => {
          if (writing && holdPut) {
            const held = holdPut; holdPut = undefined; paused = true;
            held.abort = abort;
            held.release = () => { paused = false; out.result = structuredClone(action()); out.onsuccess?.(); pump(); };
            held.started();
            return;
          }
          out.result = structuredClone(action());
          out.onsuccess?.();
        });
        pump();
        return out;
      };
      const putRow = (name: keyof typeof stores, value: Row) => request(() => {
        const id = name === 'outbox' ? String(value.op_id) : String(value.key);
        local[name].set(id, structuredClone(value));
        return id;
      }, true);
      const tx: Record<string, any> = {
        objectStore: (name: keyof typeof stores) => ({
          get: (key: string) => request(() => local[name].get(key)),
          getAll: () => request(() => [...local[name].values()]),
          put: (value: Row) => putRow(name, value),
          add: (value: Row) => putRow(name, value),
          delete: (key: string) => request(() => local[name].delete(key), true),
        }),
        abort,
      };
      const start = () => { active = start; local = structuredClone(stores); pump(); };
      if (active) waiting.push(start); else start();
      return tx;
    },
  };
  return {
    stores,
    transactions,
    factory: { open() { const opening: Record<string, any> = { result: db }; queueMicrotask(() => opening.onsuccess?.()); return opening; } },
    holdNextWrite() {
      let notifyStarted!: () => void;
      const started = new Promise<void>(resolve => { notifyStarted = resolve; });
      const held: { started: () => void; release?: () => void; abort?: () => void } = { started: notifyStarted };
      holdPut = held;
      return { started, release: () => held.release!(), abort: () => held.abort!() };
    },
  };
}

function eventWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const dispatched: string[] = [];
  return {
    dispatched,
    window: {
      setTimeout, clearTimeout,
      addEventListener(type: string, listener: (event: Event) => void) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener); },
      removeEventListener(type: string, listener: (event: Event) => void) { listeners.get(type)?.delete(listener); },
      dispatchEvent(event: Event) { dispatched.push(event.type); for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event); return true; },
    },
  };
}

function broadcastHub() {
  const peers = new Set<FakeChannel>();
  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(public name: string) { peers.add(this); }
    postMessage(data: unknown) { const copy = structuredClone(data); for (const peer of peers) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data: copy }); }
    close() { peers.delete(this); }
  }
  return FakeChannel;
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

// POB-26 Repair 5: keep active-banker drafts and outbox mirrored in memory, sync across tabs, and wipe memory on sign-out, account change, and 401 revocation.
describe('active-banker draft and outbox mirror', () => {
  it('hydrates active-banker drafts and outbox synchronously, syncs cross-tab deltas, and clears memory on revocation, account change, and sign-out', async () => {
    vi.resetModules();
    const keyA = 'banker-a/s1/buy_in/p1';
    const keyB = 'banker-b/s2/buy_in/p2';
    const outboxA: OutboxItem = {
      op_id: 'op-a1', banker_id: 'banker-a', session_id: 's1', path: '/api/sessions/s1/entries',
      method: 'POST', body: { op_id: 'op-a1', amount_minor: '5000' }, label: 'Buy-in · $50.00',
      order: 1, status: 'pending', delivery: 'not_sent', attempts: 0, next_attempt_at: 0,
    };
    const idb = mirrorIndexedDb({
      drafts: [
        { key: keyA, banker_id: 'banker-a', value: { op_id: 'd1', amount: '73.45' }, updated_at: 100 },
        { key: keyB, banker_id: 'banker-b', value: { op_id: 'd2', amount: '99.00' }, updated_at: 100 },
      ],
      outbox: [outboxA],
      snapshots: [{ key: 'banker-a/s1', banker_id: 'banker-a', state: { session: { id: 's1' } } }],
    });
    const Channel = broadcastHub();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('window', { ...eventWindow().window, BroadcastChannel: Channel });
    const tab1 = await import('../src/client/data');
    vi.resetModules();
    const tab2 = await import('../src/client/data');

    await tab1.hydrateBankerMirror('banker-a');
    await tab2.hydrateBankerMirror('banker-a');
    expect(tab1.isMirrorHydrated('banker-a')).toBe(true);
    expect(tab1.isMirrorHydrated('banker-b')).toBe(false);

    const txBeforePeek = idb.transactions.length;
    const cursor: DraftCursor = {};
    expect(tab1.peekDraft<{ amount: string }>(keyA, cursor)).toEqual({ hit: true, value: { op_id: 'd1', amount: '73.45' } });
    expect(cursor.version).toBeTruthy();
    expect(tab1.peekDraft(keyB)).toEqual({ hit: false });
    expect(tab1.peekOutbox('banker-a')).toHaveLength(1);
    expect(tab1.peekOutbox('banker-b')).toBeNull();
    expect(tab1.peekBankerWork('banker-a')).toMatchObject({ bankerId: 'banker-a', hasUnsent: true });
    expect(tab1.peekBankerWork('banker-a')!.fingerprint).toContain('73.45');
    expect(idb.transactions.length).toBe(txBeforePeek);

    await tab1.writeDraft(keyA, { op_id: 'd1', amount: '88.50' }, cursor);
    const txAfterWrite = idb.transactions.length;
    expect(tab2.peekDraft<{ amount: string }>(keyA)).toEqual({ hit: true, value: { op_id: 'd1', amount: '88.50' } });
    expect(idb.transactions.length).toBe(txAfterWrite);

    await tab1.clearBankerSnapshots('banker-a');
    expect(tab1.isMirrorHydrated('banker-a')).toBe(false);
    expect(tab1.peekDraft(keyA)).toEqual({ hit: false });
    expect(tab1.peekOutbox('banker-a')).toBeNull();
    expect(idb.stores.drafts.has(keyA)).toBe(true);
    expect(idb.stores.outbox.has('op-a1')).toBe(true);

    await tab1.hydrateBankerMirror('banker-a');
    expect(tab1.peekDraft<{ amount: string }>(keyA)).toEqual({ hit: true, value: { op_id: 'd1', amount: '88.50' } });
    tab1.blockBankerWork('banker-a');
    expect(tab1.isMirrorHydrated('banker-a')).toBe(false);
    expect(tab1.peekDraft(keyA)).toEqual({ hit: false });

    tab1.resumeBankerWork('banker-a');
    await tab1.hydrateBankerMirror('banker-a');
    await tab1.clearBankerData('banker-a', tab1.peekBankerWork('banker-a')!);
    expect(tab1.isMirrorHydrated('banker-a')).toBe(false);
    expect(tab1.peekDraft(keyA)).toEqual({ hit: false });
    expect(tab1.peekOutbox('banker-a')).toBeNull();
    expect(idb.stores.drafts.has(keyA)).toBe(false);
    expect(idb.stores.outbox.has('op-a1')).toBe(false);
    expect(idb.stores.drafts.has(keyB)).toBe(true);
  });

  // POB-26 Repair 5: pb-draft stays separate from pb-outbox and skips empty-outbox claim() transactions.
  it('skips outbox claim() transactions when the hydrated outbox is empty and wakes only on pb-outbox', async () => {
    vi.resetModules();
    const idb = mirrorIndexedDb();
    const host = eventWindow();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', host.window);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ session: { id: 's1', revision: '2' } }), {
      status: 200, headers: { 'Content-Type': 'application/json', 'X-PB-Banker-ID': 'banker-a' },
    })));
    const data = await import('../src/client/data');
    await data.hydrateBankerMirror('banker-a');
    idb.transactions.length = 0;

    const onChange = vi.fn();
    const stop = data.syncOutbox('banker-a', () => {}, onChange);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(idb.transactions).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(1);

    const key = 'banker-a/s1/buy_in/p1';
    const cursor: DraftCursor = {};
    data.peekDraft(key, cursor);
    await data.writeDraft(key, { op_id: 'op-draft', amount: '25' }, cursor);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(idb.transactions).toEqual([{ stores: ['drafts'], mode: 'readwrite' }]);
    expect(host.dispatched).toContain('pb-draft');
    expect(host.dispatched).not.toContain('pb-outbox');
    expect(onChange).toHaveBeenCalledTimes(1);

    idb.transactions.length = 0;
    await data.enqueue({
      banker_id: 'banker-a', session_id: 's1', path: '/api/sessions/s1/entries',
      body: { op_id: 'op-save', amount_minor: '2500' }, label: 'Buy-in · $25.00',
      draft_key: key, draft_cursor: cursor, draft_value: { op_id: 'op-draft', amount: '25' },
    });
    await vi.waitFor(() => expect(data.peekOutbox('banker-a')).toEqual([]));
    expect(host.dispatched).toContain('pb-outbox');
    expect(idb.transactions.length).toBeLessThanOrEqual(4);
    stop();
  });

  // POB-26 Repair 5: coalesce in-flight draft writes without delaying the leading write or acknowledging uncommitted values.
  it('coalesces rapid in-flight draft writes into one trailing transaction and rejects all coalesced callers on failure', async () => {
    vi.resetModules();
    const idb = mirrorIndexedDb();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('window', eventWindow().window);
    const data = await import('../src/client/data');
    await data.hydrateBankerMirror('banker-a');
    idb.transactions.length = 0;

    const key = 'banker-a/s1/buy_in/p1';
    const cursor: DraftCursor = {};
    data.peekDraft(key, cursor);

    const heldFirst = idb.holdNextWrite();
    const w1 = data.writeDraft(key, { op_id: 'op-1', amount: '1' }, cursor);
    await heldFirst.started;
    const w2 = data.writeDraft(key, { op_id: 'op-1', amount: '12' }, cursor);
    const w3 = data.writeDraft(key, { op_id: 'op-1', amount: '123' }, cursor);
    const w4 = data.writeDraft(key, { op_id: 'op-1', amount: '1234' }, cursor);
    heldFirst.release();
    await Promise.all([w1, w2, w3, w4]);

    expect(idb.transactions).toEqual([
      { stores: ['drafts'], mode: 'readwrite' },
      { stores: ['drafts'], mode: 'readwrite' },
    ]);
    expect(data.peekDraft<{ amount: string }>(key)).toEqual({ hit: true, value: { op_id: 'op-1', amount: '1234' } });

    const heldLead = idb.holdNextWrite();
    const lead = data.writeDraft(key, { op_id: 'op-1', amount: '5' }, cursor);
    await heldLead.started;
    const fail1 = data.writeDraft(key, { op_id: 'op-1', amount: '56' }, cursor);
    const fail2 = data.writeDraft(key, { op_id: 'op-1', amount: '567' }, cursor);
    const fail1Check = expect(fail1).rejects.toMatchObject({ name: 'QuotaExceededError' });
    const fail2Check = expect(fail2).rejects.toMatchObject({ name: 'QuotaExceededError' });
    const heldTrailing = idb.holdNextWrite();
    heldLead.release();
    await lead;
    await heldTrailing.started;
    heldTrailing.abort();
    await fail1Check;
    await fail2Check;
    expect(data.draftSaveFailed(key)).toBe(true);
    expect(data.hasPendingLocalWrites()).toBe(true);
  });

  // POB-26 Repair 5: show "Not saved yet" immediately offline or on retry/rejection/reload, and after ~150 ms online.
  it('computes pendingNoticeDelay as immediate offline or on retries/rejections and ~150 ms for fresh online saves', async () => {
    const data = await import('../src/client/data');
    expect(data.ONLINE_PENDING_DELAY_MS).toBe(150);
    const fresh = { op_id: 'op-1', status: 'pending' as const, attempts: 0 };
    expect(data.pendingNoticeDelay(fresh, false, { at: 1000 }, 1000)).toBe(0);
    expect(data.pendingNoticeDelay(fresh, true, { at: 1000 }, 1000)).toBe(150);
    expect(data.pendingNoticeDelay(fresh, true, { at: 1000 }, 1080)).toBe(70);
    expect(data.pendingNoticeDelay(fresh, true, { at: 1000 }, 1150)).toBe(0);
    expect(data.pendingNoticeDelay(fresh, true, undefined, 1000)).toBe(0);
    expect(data.pendingNoticeDelay({ op_id: 'op-1', status: 'sending', attempts: 1 }, true, { at: 1000 }, 1040)).toBe(110);
    expect(data.pendingNoticeDelay({ op_id: 'op-1', status: 'sending', attempts: 2 }, true, { at: 1000 }, 1040)).toBe(0);
    expect(data.pendingNoticeDelay({ op_id: 'op-1', status: 'rejected', attempts: 1 }, true, { at: 1000 }, 1010)).toBe(0);
    expect(data.pendingNoticeDelay({ op_id: 'op-1', status: 'uncertain', attempts: 1 }, true, { at: 1000 }, 1010)).toBe(0);
  });

  // POB-26 Repair 5: suppress background Unconfirmed forms while the sheet's own submission is actively in flight.
  it('tracks active sheet draft submissions until all overlapping scopes finish', async () => {
    vi.resetModules();
    vi.stubGlobal('window', eventWindow().window);
    const data = await import('../src/client/data');
    const key = 'banker-a/new/session/';
    expect(data.isDraftSubmissionInFlight(key)).toBe(false);
    const endFirst = data.beginDraftSubmission(key);
    const endSecond = data.beginDraftSubmission(key);
    expect(data.isDraftSubmissionInFlight(key)).toBe(true);
    endFirst();
    endFirst();
    expect(data.isDraftSubmissionInFlight(key)).toBe(true);
    endSecond();
    expect(data.isDraftSubmissionInFlight(key)).toBe(false);
  });
});
