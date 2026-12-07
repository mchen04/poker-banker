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

export function sheetSessionActive() {
  return sheet;
}

export function beginSheetSession() {
  sheet = true;
}

export function endSheetSession() {
  sheet = false;
}
