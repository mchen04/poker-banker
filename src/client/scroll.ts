let saved = 0;

export const RELOAD_SCROLL_PREFIX = 'pb-scroll:';
export type ReloadScrollAnchor = { selector: string; offset: number };
export type ReloadScrollRecord = { y: number; anchor?: ReloadScrollAnchor };

export function rememberTableScroll(value: number) {
  saved = value;
}

export function tableScroll() {
  return typeof window === 'undefined' ? 0 : saved;
}

export function currentTableScroll() {
  if (typeof window === 'undefined') return 0;
  const dialog = typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector('[role="dialog"]') : null;
  if (dialog) return saved;
  return typeof window.scrollY === 'number' && Number.isFinite(window.scrollY) ? window.scrollY : 0;
}

let sheet = false;
let mounted = 0;
let appSheet = false;
let pendingEnd: ReturnType<typeof setTimeout> | null = null;

export function sheetSessionActive() {
  return sheet;
}

function scheduleEnd() {
  if (pendingEnd !== null) return;
  pendingEnd = setTimeout(() => {
    pendingEnd = null;
    if (mounted === 0 && !appSheet) sheet = false;
  }, 0);
}

export function setAppSheetOpen(open: boolean) {
  appSheet = open;
  if (!open && mounted === 0) scheduleEnd();
}

export function beginSheetSession(scrollY: number) {
  mounted += 1;
  if (pendingEnd !== null) {
    clearTimeout(pendingEnd);
    pendingEnd = null;
  }
  if (sheet) return;
  sheet = true;
  rememberTableScroll(scrollY);
}

export function endSheetSession() {
  mounted = Math.max(0, mounted - 1);
  if (mounted === 0) scheduleEnd();
}

export function reloadScrollKey(scope: string) {
  return `${RELOAD_SCROLL_PREFIX}${scope}`;
}

function parseReloadScroll(raw: string | null): ReloadScrollRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { y?: unknown; anchor?: { selector?: unknown; offset?: unknown } } | null;
    if (!parsed || typeof parsed.y !== 'number' || !Number.isFinite(parsed.y) || parsed.y <= 0) return null;
    const anchor = parsed.anchor
      && typeof parsed.anchor.selector === 'string'
      && typeof parsed.anchor.offset === 'number'
      && Number.isFinite(parsed.anchor.offset)
      ? { selector: parsed.anchor.selector, offset: parsed.anchor.offset }
      : undefined;
    return anchor ? { y: parsed.y, anchor } : { y: parsed.y };
  } catch {
    return null;
  }
}

// Even typeof sessionStorage invokes the Window getter and throws SecurityError on opaque origins or blocked storage.
function reloadStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function hasSavedReloadScroll(): boolean {
  const storage = reloadStorage();
  if (!storage) return false;
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(RELOAD_SCROLL_PREFIX) && parseReloadScroll(storage.getItem(key))) return true;
    }
  } catch {}
  return false;
}

// Disable native scroll restoration when a saved position exists so WebKit's delayed ~0.3 s
// stale scroll record cannot jump a freshly reloaded table back to the top.
export function prepareReloadScrollRestoration(): boolean {
  if (!hasSavedReloadScroll()) return false;
  try {
    if (typeof history !== 'undefined' && 'scrollRestoration' in history && history.scrollRestoration !== 'manual') {
      history.scrollRestoration = 'manual';
    }
  } catch {}
  return true;
}

export function readReloadScroll(scope: string): ReloadScrollRecord | null {
  if (!scope) return null;
  const storage = reloadStorage();
  if (!storage) return null;
  try {
    return parseReloadScroll(storage.getItem(reloadScrollKey(scope)));
  } catch {
    return null;
  }
}

export function saveReloadScroll(scope: string, y: number, anchor?: ReloadScrollAnchor | null): void {
  if (!scope) return;
  const storage = reloadStorage();
  if (!storage) return;
  try {
    const key = reloadScrollKey(scope);
    if (!Number.isFinite(y) || y <= 1) {
      storage.removeItem(key);
      return;
    }
    const record: ReloadScrollRecord = anchor ? { y: Math.round(y), anchor } : { y: Math.round(y) };
    storage.setItem(key, JSON.stringify(record));
  } catch {}
}

export function clearReloadScroll(scopePrefix?: string): void {
  const storage = reloadStorage();
  if (!storage) return;
  try {
    const prefix = scopePrefix ? `${RELOAD_SCROLL_PREFIX}${scopePrefix}` : RELOAD_SCROLL_PREFIX;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {}
}

const SAFE_ID = /^[0-9a-z_-]+$/i;

function anchorSelectorFor(element: Element): string | null {
  const testId = element.getAttribute('data-testid');
  if (testId && testId.startsWith('entry-') && SAFE_ID.test(testId)) {
    return `.session-board [data-testid="${testId}"]`;
  }
  const playerId = element.getAttribute('data-player');
  if (playerId && SAFE_ID.test(playerId)) {
    return `.session-board [data-player="${playerId}"]`;
  }
  return null;
}

export function captureVisibleTableAnchor(): ReloadScrollAnchor | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  const rows = document.querySelectorAll('.session-board [data-player], .session-board [data-testid="activity"] .entry-list > li[data-testid^="entry-"]');
  if (!rows.length) return null;
  const topPadding = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  let low = 0;
  let high = rows.length - 1;
  let match = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const rect = rows[mid]!.getBoundingClientRect();
    if (rect.bottom > topPadding + 1) {
      match = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  if (match < 0) return null;
  const element = rows[match]!;
  const rect = element.getBoundingClientRect();
  if (rect.top >= window.innerHeight) return null;
  const selector = anchorSelectorFor(element);
  return selector ? { selector, offset: Math.round(rect.top) } : null;
}

if (typeof window !== 'undefined') prepareReloadScrollRestoration();
