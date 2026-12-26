import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RELOAD_SCROLL_PREFIX,
  beginSheetSession,
  captureVisibleTableAnchor,
  clearReloadScroll,
  currentTableScroll,
  endSheetSession,
  hasSavedReloadScroll,
  prepareReloadScrollRestoration,
  readReloadScroll,
  reloadScrollKey,
  rememberTableScroll,
  saveReloadScroll,
  setAppSheetOpen,
  sheetSessionActive,
  tableScroll,
} from '../src/client/scroll.js';

describe('currentTableScroll', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    rememberTableScroll(0);
  });

  it('returns 0 without a window', () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('document', undefined);
    expect(currentTableScroll()).toBe(0);
  });

  it('returns 0 for a partial window without document or scrollY', () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('document', undefined);
    expect(currentTableScroll()).toBe(0);
  });

  it('returns the remembered table scroll while a dialog is open', () => {
    rememberTableScroll(140);
    vi.stubGlobal('window', { scrollY: 320 });
    vi.stubGlobal('document', { querySelector: (selector: string) => (selector === '[role="dialog"]' ? {} : null) });
    expect(currentTableScroll()).toBe(140);
  });

  it('returns the live scroll position when no dialog is open', () => {
    rememberTableScroll(140);
    vi.stubGlobal('window', { scrollY: 320 });
    vi.stubGlobal('document', { querySelector: () => null });
    expect(currentTableScroll()).toBe(320);
  });

  it('falls back to 0 for a non-finite scroll position', () => {
    vi.stubGlobal('window', { scrollY: Number.NaN });
    vi.stubGlobal('document', { querySelector: () => null });
    expect(currentTableScroll()).toBe(0);
  });
});

describe('sheet scroll session', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {});
  });

  afterEach(() => {
    setAppSheetOpen(false);
    for (let attempt = 0; attempt < 8 && sheetSessionActive(); attempt++) {
      endSheetSession();
      vi.advanceTimersByTime(0);
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rememberTableScroll(0);
  });

  it('starts a session with the table scroll of the first sheet', () => {
    beginSheetSession(240);
    expect(sheetSessionActive()).toBe(true);
    expect(tableScroll()).toBe(240);
    endSheetSession();
    vi.advanceTimersByTime(0);
  });

  it('keeps the first scroll through a sheet-to-sheet transition', () => {
    beginSheetSession(240);
    endSheetSession();
    beginSheetSession(52);
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(true);
    expect(tableScroll()).toBe(240);
    endSheetSession();
    vi.advanceTimersByTime(0);
  });

  it('ends the session once the last mounted sheet closes', () => {
    beginSheetSession(300);
    endSheetSession();
    expect(sheetSessionActive()).toBe(true);
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(false);
  });

  it('keeps the session while another sheet stays mounted', () => {
    beginSheetSession(300);
    beginSheetSession(300);
    endSheetSession();
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(true);
    endSheetSession();
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(false);
  });

  it('captures a fresh scroll for a later visit', () => {
    beginSheetSession(300);
    endSheetSession();
    vi.advanceTimersByTime(0);
    beginSheetSession(120);
    expect(sheetSessionActive()).toBe(true);
    expect(tableScroll()).toBe(120);
    endSheetSession();
    vi.advanceTimersByTime(0);
  });

  it('keeps an app sheet session through a replacement gap', () => {
    setAppSheetOpen(true);
    beginSheetSession(240);
    endSheetSession();
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(true);
    beginSheetSession(52);
    expect(tableScroll()).toBe(240);
    setAppSheetOpen(false);
    endSheetSession();
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(false);
  });

  it('ends the session when an app sheet closes', () => {
    setAppSheetOpen(true);
    beginSheetSession(420);
    endSheetSession();
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(true);
    setAppSheetOpen(false);
    vi.advanceTimersByTime(0);
    expect(sheetSessionActive()).toBe(false);
    beginSheetSession(180);
    expect(tableScroll()).toBe(180);
    endSheetSession();
    vi.advanceTimersByTime(0);
  });
});

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
}

describe('reload scroll persistence and anchor capture', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Preserve table scroll across reloads and switch history.scrollRestoration to manual when saved so WebKit does not snap back to top.
  it('saves, reads, clears by scope prefix and removes keys when scrolled back to top', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    expect(hasSavedReloadScroll()).toBe(false);

    saveReloadScroll('banker-a:session-1', 2480.4, { selector: '.session-board [data-testid="entry-e1"]', offset: 92 });
    saveReloadScroll('banker-b:session-2', 640);
    expect(hasSavedReloadScroll()).toBe(true);
    expect(readReloadScroll('banker-a:session-1')).toEqual({
      y: 2480,
      anchor: { selector: '.session-board [data-testid="entry-e1"]', offset: 92 },
    });
    expect(readReloadScroll('banker-b:session-2')).toEqual({ y: 640 });

    saveReloadScroll('banker-a:session-1', 0);
    expect(readReloadScroll('banker-a:session-1')).toBeNull();
    expect(storage.getItem(reloadScrollKey('banker-a:session-1'))).toBeNull();

    saveReloadScroll('banker-a:session-1', 1200);
    clearReloadScroll('banker-a:');
    expect(readReloadScroll('banker-a:session-1')).toBeNull();
    expect(readReloadScroll('banker-b:session-2')).toEqual({ y: 640 });

    storage.setItem(`${RELOAD_SCROLL_PREFIX}corrupt`, '{not-json');
    expect(readReloadScroll('corrupt')).toBeNull();

    clearReloadScroll();
    expect(hasSavedReloadScroll()).toBe(false);
  });

  it('switches history.scrollRestoration to manual only when a saved positive scroll position exists', () => {
    const storage = createMemoryStorage();
    const fakeHistory = { scrollRestoration: 'auto' as 'auto' | 'manual' };
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('history', fakeHistory);

    expect(prepareReloadScrollRestoration()).toBe(false);
    expect(fakeHistory.scrollRestoration).toBe('auto');

    saveReloadScroll('banker-a:session-1', 1800);
    expect(prepareReloadScrollRestoration()).toBe(true);
    expect(fakeHistory.scrollRestoration).toBe('manual');
  });

  it('binary-searches the first visible table row below scrollPaddingTop and skips unsafe ids', () => {
    const row = (attrs: Record<string, string>, top: number, bottom: number) => ({
      getAttribute: (name: string) => attrs[name] ?? null,
      getBoundingClientRect: () => ({ top, bottom }),
    });
    const rows = [
      row({ 'data-player': 'p1' }, -400, -320),
      row({ 'data-player': 'p2' }, -200, 10),
      row({ 'data-testid': 'entry-abc_123' }, 44, 112),
      row({ 'data-testid': 'entry-def_456' }, 112, 180),
    ];
    vi.stubGlobal('window', { innerHeight: 852 });
    vi.stubGlobal('getComputedStyle', () => ({ scrollPaddingTop: '24px' }));
    vi.stubGlobal('document', {
      documentElement: {},
      querySelectorAll: () => rows,
    });

    expect(captureVisibleTableAnchor()).toEqual({
      selector: '.session-board [data-testid="entry-abc_123"]',
      offset: 44,
    });

    const unsafe = [row({ 'data-testid': 'entry-bad"quote' }, 40, 100)];
    vi.stubGlobal('document', { documentElement: {}, querySelectorAll: () => unsafe });
    expect(captureVisibleTableAnchor()).toBeNull();
  });
});
