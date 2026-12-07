let saved = 0;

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
