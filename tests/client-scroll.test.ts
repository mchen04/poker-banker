import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentTableScroll, rememberTableScroll } from '../src/client/scroll.js';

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
