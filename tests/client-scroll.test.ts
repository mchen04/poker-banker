import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginSheetSession, currentTableScroll, endSheetSession, rememberTableScroll, setAppSheetOpen, sheetSessionActive, tableScroll } from '../src/client/scroll.js';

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
