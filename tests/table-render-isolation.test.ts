import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { deriveSession, type LedgerEntry, type SessionSettings, type SessionState } from '../src/domain/session';

const REACT_MEMO_TYPE = Symbol.for('react.memo');

function transpile(path: string) {
  return ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
}

const sessionSource = transpile('src/client/views/Session.tsx');
const commonSource = transpile('src/client/views/common.tsx');

function makeState(playerCount: number, entryCount: number, extraEntries: LedgerEntry[] = []): SessionState {
  const settings: SessionSettings = {
    id: 'session-1',
    name: 'Long Friday Table',
    played_on: '2026-11-10',
    currency: 'USD',
    status: 'open',
    location: 'Home',
    game: 'NLH',
    big_blind_minor: '200',
    started_at: '2026-11-10T01:00:00.000Z',
    ended_at: null,
    closed_balanced: null,
    closed_at: null,
    share_token: null,
    deleted_at: null,
    created_at: '2026-11-10T01:00:00.000Z',
    updated_at: '2026-11-10T01:00:00.000Z',
  };
  const players = Array.from({ length: playerCount }, (_, index) => ({
    id: `p-${String(index + 1).padStart(2, '0')}`,
    display_name: `Player ${String(index + 1).padStart(2, '0')}`,
  }));
  const entries: LedgerEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    const player = players[i % playerCount]!;
    entries.push({
      id: `e-${String(i + 1).padStart(3, '0')}`,
      player_id: player.id,
      kind: 'buy_in',
      amount_minor: '5000',
      note: null,
      method: null,
      occurred_at: new Date(Date.UTC(2026, 10, 10, 1, 0, i)).toISOString(),
      voids_entry_id: null,
      restores_entry_id: null,
      removal_id: null,
      created_at: new Date(Date.UTC(2026, 10, 10, 1, 0, i)).toISOString(),
      revision: String(i + 1),
    });
  }
  entries.push(...extraEntries);
  return deriveSession(settings, String(entries.length), players, entries, [], '2026-11-10T03:00:00.000Z', []);
}

function collectElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean, out: ReactElement<Record<string, unknown>>[] = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function shallowEqualProps(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs: string[] = [];
  for (const key of keys) {
    if (!Object.is(a[key], b[key])) diffs.push(key);
  }
  return diffs;
}

function loadSessionModule() {
  const subscribedContexts: unknown[] = [];
  const layoutDepsHistory: unknown[][] = [];
  const contextValues = new Map<unknown, unknown>();
  const memoWrap = <T,>(type: T) => ({ $$typeof: REACT_MEMO_TYPE, type });
  let memoSlot = 0;
  let memoStore: { value: unknown; deps?: unknown[] }[] = [];
  let stateSlot = 0;
  let stateStore: unknown[] = [];
  let refSlot = 0;
  let refStore: { current: unknown }[] = [];

  const hooks = {
    memo: memoWrap,
    createContext: (defaultValue: unknown) => ({ _defaultValue: defaultValue }),
    useContext: (ctx: { _defaultValue: unknown }) => {
      subscribedContexts.push(ctx);
      return contextValues.has(ctx) ? contextValues.get(ctx) : ctx._defaultValue;
    },
    useState: (initial: unknown) => {
      const slot = stateSlot++;
      if (!(slot in stateStore)) stateStore[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [stateStore[slot], (next: unknown) => { stateStore[slot] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateStore[slot]) : next; }];
    },
    useMemo: (factory: () => unknown, deps?: unknown[]) => {
      const slot = memoSlot++;
      const prev = memoStore[slot];
      const same = prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, i) => Object.is(d, prev.deps![i]));
      if (same) return prev.value;
      const value = factory();
      memoStore[slot] = { value, deps: deps ? [...deps] : undefined };
      return value;
    },
    useRef: (initial: unknown) => {
      const slot = refSlot++;
      if (!(slot in refStore)) refStore[slot] = { current: initial };
      return refStore[slot];
    },
    useEffect: () => {},
    useLayoutEffect: (_effect: () => void, deps?: unknown[]) => {
      if (deps) layoutDepsHistory.push([...deps]);
    },
    useId: () => ':r1:',
  };
  const jsxRuntime = {
    Fragment: Symbol.for('react.fragment'),
    jsx: (type: unknown, props: Record<string, unknown>, key?: string) => ({ $$typeof: Symbol.for('react.transitional.element'), type, props, key: key ?? null }),
    jsxs: (type: unknown, props: Record<string, unknown>, key?: string) => ({ $$typeof: Symbol.for('react.transitional.element'), type, props, key: key ?? null }),
  };

  const commonExports: Record<string, unknown> = {};
  runInNewContext(commonSource, {
    exports: commonExports,
    require: (name: string) => {
      if (name === 'react') return hooks;
      if (name === 'react/jsx-runtime') return jsxRuntime;
      if (name === '../../domain/money') return { formatMoney: (minor: string) => `$${(Number(minor) / 100).toFixed(2)}` };
      if (name === '../../domain/rational') return { formatRational: () => '0.00' };
      return {};
    },
    Intl,
    window: { dispatchEvent() {} },
    crypto: globalThis.crypto,
    structuredClone,
  });

  const sessionExports: Record<string, unknown> = {};
  const moneyOptionsMod = ts.transpileModule(readFileSync('src/client/money-options.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const moneyOptionsExports: Record<string, unknown> = {};
  runInNewContext(moneyOptionsMod, { exports: moneyOptionsExports, require: () => ({}) });

  runInNewContext(sessionSource, {
    exports: sessionExports,
    require: (name: string) => {
      if (name === 'react') return hooks;
      if (name === 'react/jsx-runtime') return jsxRuntime;
      if (name === './common') return commonExports;
      if (name === '../money-options') return moneyOptionsExports;
      if (name === './Seats') return { SavedSeats: () => null, playerLabels: () => (p: { display_name: string }) => p.display_name };
      if (name === './SessionOverview') return { SessionOverview: memoWrap(() => null) };
      if (name === './ui') return { Amount: () => null, CameraIcon: () => null, ChevronRightIcon: () => null, EmptyState: () => null, FieldGroup: () => null, FitText: () => null, FlatList: () => null, FlatRow: () => null, PlayerAvatar: () => null, ReadingField: () => null, StatusText: () => null };
      return {};
    },
    Intl,
    localStorage: { getItem: () => null, setItem: () => {} },
  });

  return {
    commonExports,
    sessionExports,
    contextValues,
    subscribedContexts,
    layoutDepsHistory,
    resetRender: () => { memoSlot = 0; stateSlot = 0; refSlot = 0; subscribedContexts.length = 0; },
    resetComponent: () => { memoSlot = 0; memoStore = []; stateSlot = 0; stateStore = []; refSlot = 0; refStore = []; subscribedContexts.length = 0; layoutDepsHistory.length = 0; },
  };
}

describe('SessionView and Activity render isolation', () => {
  it('subscribes SessionView and Activity only to split contexts, not volatile ClientContext', () => {
    const env = loadSessionModule();
    const { ClientContext, ClientActionsContext, ClientPendingVoidsContext, EMPTY_VOID_SET } = env.commonExports as {
      ClientContext: unknown;
      ClientActionsContext: unknown;
      ClientPendingVoidsContext: unknown;
      EMPTY_VOID_SET: ReadonlySet<string>;
    };
    const { SessionView, Activity } = env.sessionExports as {
      SessionView: { $$typeof: symbol; type: (props: { state: SessionState }) => ReactNode };
      Activity: { $$typeof: symbol; type: (props: { state: SessionState }) => ReactNode };
    };
    expect(SessionView.$$typeof).toBe(REACT_MEMO_TYPE);
    expect(Activity.$$typeof).toBe(REACT_MEMO_TYPE);

    const actions = { banker: { id: 'b1', username: 'justin' }, open: () => {} };
    env.contextValues.set(ClientActionsContext, actions);
    env.contextValues.set(ClientPendingVoidsContext, EMPTY_VOID_SET);
    const state = makeState(5, 10);

    env.resetComponent();
    SessionView.type({ state });
    expect(env.subscribedContexts).toContain(ClientActionsContext);
    expect(env.subscribedContexts).not.toContain(ClientContext);

    env.resetComponent();
    Activity.type({ state });
    expect(env.subscribedContexts).toContain(ClientActionsContext);
    expect(env.subscribedContexts).toContain(ClientPendingVoidsContext);
    expect(env.subscribedContexts).not.toContain(ClientContext);
  });

  it('keeps untouched memo(PlayerCard) props and same-width layoutSignature identical across a buy-in save', () => {
    const env = loadSessionModule();
    const { ClientActionsContext, ClientPendingVoidsContext, EMPTY_VOID_SET } = env.commonExports as {
      ClientActionsContext: unknown;
      ClientPendingVoidsContext: unknown;
      EMPTY_VOID_SET: ReadonlySet<string>;
    };
    const { SessionView } = env.sessionExports as {
      SessionView: { $$typeof: symbol; type: (props: { state: SessionState }) => ReactNode };
    };
    const open = () => {};
    env.contextValues.set(ClientActionsContext, { banker: { id: 'b1', username: 'justin' }, open });
    env.contextValues.set(ClientPendingVoidsContext, EMPTY_VOID_SET);

    const before = makeState(25, 25);
    // $50.00 -> $90.00 preserves tabular digit count, so layoutSignature must not trigger a 25-card layout pass.
    const afterSameWidth = structuredClone(makeState(25, 25, [{
      id: 'e-026',
      player_id: 'p-01',
      kind: 'buy_in',
      amount_minor: '4000',
      note: null,
      method: null,
      occurred_at: '2026-11-10T01:05:00.000Z',
      voids_entry_id: null,
      restores_entry_id: null,
      removal_id: null,
      created_at: '2026-11-10T01:05:00.000Z',
      revision: '26',
    }]));
    // $90.00 -> $140.00 adds a digit, so layoutSignature must trigger re-measurement.
    const afterWider = structuredClone(makeState(25, 25, [{
      id: 'e-026',
      player_id: 'p-01',
      kind: 'buy_in',
      amount_minor: '9000',
      note: null,
      method: null,
      occurred_at: '2026-11-10T01:05:00.000Z',
      voids_entry_id: null,
      restores_entry_id: null,
      removal_id: null,
      created_at: '2026-11-10T01:05:00.000Z',
      revision: '26',
    }]));

    env.resetComponent();
    const treeBefore = SessionView.type({ state: before });
    const sigBefore = env.layoutDepsHistory.at(-1)![0];
    env.resetRender();
    const treeAfterSame = SessionView.type({ state: afterSameWidth });
    const sigAfterSame = env.layoutDepsHistory.at(-1)![0];
    env.resetRender();
    SessionView.type({ state: afterWider });
    const sigAfterWider = env.layoutDepsHistory.at(-1)![0];

    expect(sigAfterSame).toBe(sigBefore);
    expect(sigAfterWider).not.toBe(sigBefore);

    const isMemoPlayerCard = (el: ReactElement<Record<string, unknown>>) =>
      typeof el.type === 'object' && el.type !== null && (el.type as { $$typeof?: symbol }).$$typeof === REACT_MEMO_TYPE && 'boughtIn' in el.props;

    const cardsBefore = collectElements(treeBefore, isMemoPlayerCard);
    const cardsAfter = collectElements(treeAfterSame, isMemoPlayerCard);
    expect(cardsBefore).toHaveLength(25);
    expect(cardsAfter).toHaveLength(25);

    expect(shallowEqualProps(cardsBefore[0]!.props, cardsAfter[0]!.props).sort()).toEqual(['balance', 'boughtIn', 'lastBuy']);
    for (let i = 1; i < 25; i++) {
      expect(shallowEqualProps(cardsBefore[i]!.props, cardsAfter[i]!.props), `player ${i + 1}`).toEqual([]);
    }
  });

  it('keeps all untouched memo(ActivityRow) props identical when a new buy-in prepends to Activity', () => {
    const env = loadSessionModule();
    const { ClientActionsContext, ClientPendingVoidsContext, EMPTY_VOID_SET } = env.commonExports as {
      ClientActionsContext: unknown;
      ClientPendingVoidsContext: unknown;
      EMPTY_VOID_SET: ReadonlySet<string>;
    };
    const { Activity } = env.sessionExports as {
      Activity: { $$typeof: symbol; type: (props: { state: SessionState }) => ReactNode };
    };
    const open = () => {};
    env.contextValues.set(ClientActionsContext, { banker: { id: 'b1', username: 'justin' }, open });
    env.contextValues.set(ClientPendingVoidsContext, EMPTY_VOID_SET);

    const before = makeState(25, 60);
    const after = structuredClone(makeState(25, 60, [{
      id: 'e-061',
      player_id: 'p-01',
      kind: 'buy_in',
      amount_minor: '5000',
      note: 'Rebuy',
      method: null,
      occurred_at: '2026-11-10T01:05:00.000Z',
      voids_entry_id: null,
      restores_entry_id: null,
      removal_id: null,
      created_at: '2026-11-10T01:05:00.000Z',
      revision: '61',
    }]));

    const isMemoActivityRow = (el: ReactElement<Record<string, unknown>>) =>
      typeof el.type === 'object' && el.type !== null && (el.type as { $$typeof?: symbol }).$$typeof === REACT_MEMO_TYPE && 'amountMinor' in el.props;

    env.resetComponent();
    const rowsBefore = collectElements(Activity.type({ state: before }), isMemoActivityRow);
    env.resetRender();
    const rowsAfter = collectElements(Activity.type({ state: after }), isMemoActivityRow);
    expect(rowsBefore).toHaveLength(60);
    expect(rowsAfter).toHaveLength(61);

    const afterById = new Map(rowsAfter.map(row => [String(row.props.id), row.props]));
    for (const row of rowsBefore) {
      const next = afterById.get(String(row.props.id));
      expect(next, `entry ${row.props.id}`).toBeDefined();
      expect(shallowEqualProps(row.props, next!), `entry ${row.props.id}`).toEqual([]);
    }
  });

  it('caches entryMarks per entries array reference and classifies replacements, deletes and restores accurately', () => {
    const env = loadSessionModule();
    const { entryMarks } = env.sessionExports as {
      entryMarks: (entries: LedgerEntry[]) => (entry: LedgerEntry) => string;
    };
    const state = makeState(2, 3);
    const first = entryMarks(state.entries);
    const second = entryMarks(state.entries);
    expect(second).toBe(first);
    expect(first(state.entries[0]!)).toBe('live');

    const withDelete: LedgerEntry[] = [
      ...state.entries,
      { ...state.entries[0]!, id: 'e-void', voids_entry_id: state.entries[0]!.id, revision: '4' },
    ];
    const next = entryMarks(withDelete);
    expect(next).not.toBe(first);
    expect(next(state.entries[0]!)).toBe('deleted');
    expect(next(withDelete.at(-1)!)).toBe('hidden');
  });
});
