let saved = 0;

export function rememberTableScroll(value: number) {
  saved = value;
}

export function tableScroll() {
  return typeof window === 'undefined' ? 0 : saved;
}

export function currentTableScroll() {
  if (typeof window === 'undefined') return 0;
  return document.querySelector('[role="dialog"]') ? saved : window.scrollY;
}
