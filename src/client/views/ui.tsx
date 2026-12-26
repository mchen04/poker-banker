import { useLayoutEffect, useRef, type ReactNode } from 'react';

type ObserverCallback = { fn: () => void; skipInitial: boolean };
type ObserverEntry = { lastWidth: number; lastHeight?: number; callbacks: Set<ObserverCallback> };
const observedRoots = new WeakMap<Element, ObserverEntry>();
let sharedObserver: ResizeObserver | null | undefined;

const MIN_FAST_VIEWPORT_WIDTH = 320;
const BASE_ROOT_FONT_PX = 16;
const DEFAULT_MIN_FONT_PX = 11;

let envRoot: Element | null = null;
let envInlineFontSize = '';
let envSafe = false;
let envNeedsReset = false;
let envRootFontPx = BASE_ROOT_FONT_PX;
let envObserver: MutationObserver | null = null;
let envHeadObserver: MutationObserver | null = null;
let envResizeAttached = false;
const fittedElements = new Set<HTMLElement>();
const elementMin = new WeakMap<HTMLElement, number>();

// Upper-bound glyph widths in em across SF Pro and DejaVu Sans Bold with tabular-nums.
// Unfamiliar or non-ASCII glyphs return Infinity so they always measure.
export function estimatedFitWidthEm(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 48 && code <= 57) width += 0.72;
    else if (code === 46 || code === 44 || code === 32 || code === 160 || code === 183 || code === 58 || code === 59 || code === 39 || code === 33 || code === 124 || code === 105 || code === 108 || code === 73) width += 0.42;
    else if (code === 36 || code === 163 || code === 165 || code === 8364 || code === 45 || code === 47 || code === 40 || code === 41) width += 0.72;
    else if (code === 43 || code === 8722) width += 0.86;
    else if (code === 37 || code === 109 || code === 119 || code === 77 || code === 87) width += 1.15;
    else if (code >= 97 && code <= 122) width += 0.68;
    else if (code >= 65 && code <= 90) width += 0.82;
    else return Number.POSITIVE_INFINITY;
  }
  return width;
}

type FitSlotElement = {
  classList: { contains(name: string): boolean };
  parentElement: {
    tagName?: string;
    classList: { contains(name: string): boolean };
    parentElement: {
      parentElement: { classList: { contains(name: string): boolean } } | null;
    } | null;
  } | null;
};

// Minimum capacity in em for known slots across >=320 px viewports at 16 px root font size.
// Unknown containers (including .reading-amount and .player-balance) return 0 so they always measure.
export function fitSlotCapacityEm(element: FitSlotElement): number {
  const cls = element.classList;
  if (cls.contains('entry-amount')) return 7.4;
  if (cls.contains('metric-value')) return 13.5;
  if (cls.contains('player-position')) return element.parentElement?.classList.contains('bought') ? 6.4 : 5.2;
  if (cls.contains('totals-hero-amount')) return 5.0;
  if (cls.contains('totals-amount') || cls.contains('totals-chips-value')) return 4.8;
  if (cls.contains('player-hero-amount')) return 6.0;
  if (cls.contains('summary-value')) return 4.0;
  if (cls.contains('debt') || cls.contains('owed')) return element.parentElement?.tagName === 'SMALL' ? 12.5 : 8.0;
  const parent = element.parentElement;
  if (!parent) return 0;
  if (parent.tagName === 'DD') {
    const dl = parent.parentElement?.parentElement;
    if (dl?.classList.contains('metric-list')) return 13.5;
    if (dl?.classList.contains('player-summary')) return 4.0;
    return 0;
  }
  if (parent.classList.contains('roster-results')) return 6.5;
  if (parent.classList.contains('roster-even')) return 4.0;
  return 0;
}

function hasClassToken(className: string, token: string): boolean {
  let start = 0;
  while (start < className.length) {
    const idx = className.indexOf(token, start);
    if (idx < 0) return false;
    const before = idx === 0 || className.charCodeAt(idx - 1) === 32;
    const after = idx + token.length === className.length || className.charCodeAt(idx + token.length) === 32;
    if (before && after) return true;
    start = idx + token.length;
  }
  return false;
}

// Slots whose minimum capacity is known purely from className, letting short labels skip hooks and layout effects.
export function staticSlotCapacityEm(className: string): number {
  if (!className) return 0;
  if (hasClassToken(className, 'entry-amount')) return 7.4;
  if (hasClassToken(className, 'metric-value')) return 13.5;
  if (hasClassToken(className, 'player-position')) return 5.2;
  if (hasClassToken(className, 'totals-hero-amount')) return 5.0;
  if (hasClassToken(className, 'totals-amount') || hasClassToken(className, 'totals-chips-value')) return 4.8;
  if (hasClassToken(className, 'player-hero-amount')) return 6.0;
  if (hasClassToken(className, 'summary-value')) return 4.0;
  return 0;
}

function resetElement(element: HTMLElement) {
  fittedElements.delete(element);
  if (element.style.fontSize) element.style.fontSize = '';
  if (element.classList.contains('fit-wrap')) element.classList.remove('fit-wrap');
}

function fitElement(element: HTMLElement, min: number): boolean {
  resetElement(element);
  const available = element.clientWidth;
  if (!available) return false;
  let width = element.scrollWidth;
  if (width <= available) return true;
  let size = Number.parseFloat(getComputedStyle(element).fontSize);
  let styled = false;
  for (let attempt = 0; attempt < 6 && width > available && size > min; attempt++) {
    size = Math.max(min, Math.floor(size * available / width * 10 - 1) / 10);
    element.style.fontSize = `${size}px`;
    styled = true;
    width = element.scrollWidth;
  }
  let wrapped = false;
  if (width > available) { element.classList.add('fit-wrap'); wrapped = true; }
  if (styled || wrapped) fittedElements.add(element);
  return true;
}

function readEnvState(): { safe: boolean; rootFontPx: number } {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { safe: false, rootFontPx: BASE_ROOT_FONT_PX };
  }
  if (typeof window.matchMedia === 'function') {
    // 20rem equals 320px at the 16px base font size and fails automatically when the viewport narrows or browser text zoom grows.
    if (!window.matchMedia('(min-width: 20rem)').matches) return { safe: false, rootFontPx: envRootFontPx };
  } else if (window.innerWidth < MIN_FAST_VIEWPORT_WIDTH) {
    return { safe: false, rootFontPx: envRootFontPx };
  }
  const rootStyle = getComputedStyle(document.documentElement);
  const rootFont = Number.parseFloat(rootStyle.fontSize);
  if (!Number.isFinite(rootFont) || rootFont > BASE_ROOT_FONT_PX + 0.5) {
    return { safe: false, rootFontPx: Number.isFinite(rootFont) ? rootFont : envRootFontPx };
  }
  const letterSpacing = Number.parseFloat(rootStyle.letterSpacing);
  if (Number.isFinite(letterSpacing) && letterSpacing > 0.1) return { safe: false, rootFontPx: rootFont };
  const wordSpacing = Number.parseFloat(rootStyle.wordSpacing);
  if (Number.isFinite(wordSpacing) && wordSpacing > 0.1) return { safe: false, rootFontPx: rootFont };
  return { safe: true, rootFontPx: rootFont };
}

function syncEnvState() {
  const { safe, rootFontPx } = readEnvState();
  // Latch until refreshEnv drains fittedElements so a render-time isEnvSafe read cannot swallow the reset.
  if (!safe || Math.abs(rootFontPx - envRootFontPx) > 0.1) envNeedsReset = true;
  envSafe = safe;
  envRootFontPx = rootFontPx;
}

function refreshEnv() {
  envRoot = typeof document === 'undefined' ? null : document.documentElement;
  envInlineFontSize = typeof HTMLElement !== 'undefined' && envRoot instanceof HTMLElement ? envRoot.style.fontSize : '';
  syncEnvState();
  if (!envSafe) {
    if (typeof document !== 'undefined') {
      for (const el of document.querySelectorAll<HTMLElement>('.fit-text')) {
        fitElement(el, elementMin.get(el) ?? DEFAULT_MIN_FONT_PX);
      }
    }
    return;
  }
  if (envNeedsReset) {
    envNeedsReset = false;
    for (const el of [...fittedElements]) {
      if (!el.isConnected) { resetElement(el); continue; }
      const capacity = fitSlotCapacityEm(el);
      if (capacity > 0 && estimatedFitWidthEm(el.textContent ?? '') <= capacity) resetElement(el);
      else fitElement(el, elementMin.get(el) ?? DEFAULT_MIN_FONT_PX);
    }
  }
}

function isEnvSafe(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  const root = document.documentElement;
  const inlineFontSize = typeof HTMLElement !== 'undefined' && root instanceof HTMLElement ? root.style.fontSize : '';
  const rootChanged = envRoot !== root;
  if (rootChanged || envInlineFontSize !== inlineFontSize) {
    envRoot = root;
    envInlineFontSize = inlineFontSize;
    syncEnvState();
    if (!envResizeAttached) {
      envResizeAttached = true;
      window.addEventListener('resize', refreshEnv, { passive: true });
      if (typeof window.matchMedia === 'function') {
        const media = window.matchMedia('(min-width: 20rem)');
        if (typeof media.addEventListener === 'function') media.addEventListener('change', refreshEnv);
      }
    }
    // Only rebind observers when the document root itself changes; disconnecting on an inline fontSize change discards queued refreshEnv notifications.
    if (rootChanged && typeof MutationObserver !== 'undefined') {
      envObserver?.disconnect();
      envObserver = new MutationObserver(refreshEnv);
      envObserver.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
      if (document.head) {
        envHeadObserver?.disconnect();
        envHeadObserver = new MutationObserver(refreshEnv);
        envHeadObserver.observe(document.head, { childList: true });
      }
    }
  }
  return envSafe;
}

// Initialize once at module load so React render-phase fast-paths never flush style or layout mid-render.
if (typeof document !== 'undefined' && typeof window !== 'undefined') isEnvSafe();

function observeRoot(root: Element, fn: () => void, skipInitial: boolean) {
  if (sharedObserver === undefined) {
    sharedObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const record = observedRoots.get(entry.target);
        if (!record) continue;
        const width = Math.round(entry.contentRect.width);
        const initial = record.lastWidth === -1;
        if (width === record.lastWidth && (record.lastHeight === undefined || record.lastHeight === entry.contentRect.height)) continue;
        record.lastWidth = width;
        if (record.lastHeight !== undefined) record.lastHeight = entry.contentRect.height;
        for (const item of record.callbacks) {
          if (initial && item.skipInitial) continue;
          item.fn();
        }
      }
    });
  }
  if (!sharedObserver) return () => {};
  let record = observedRoots.get(root);
  if (!record) {
    // On a full amount line the line height tracks text zoom even when the phone width stays fixed.
    record = { lastWidth: -1, lastHeight: root.classList.contains('reading-amount') ? -1 : undefined, callbacks: new Set() };
    observedRoots.set(root, record);
    sharedObserver.observe(root);
  }
  const item: ObserverCallback = { fn, skipInitial };
  record.callbacks.add(item);
  return () => {
    const current = observedRoots.get(root);
    if (!current) return;
    current.callbacks.delete(item);
    if (current.callbacks.size === 0) {
      observedRoots.delete(root);
      sharedObserver?.unobserve(root);
    }
  };
}

type FitTextProps = { text: string; className?: string; as?: 'span' | 'strong' | 'b'; testId?: string; min?: number; refit?: boolean | string };

function MeasuredFitText({ text, className = '', as: Tag = 'span', testId, min = DEFAULT_MIN_FONT_PX, refit }: FitTextProps) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (min !== DEFAULT_MIN_FONT_PX) elementMin.set(element, min);
    else elementMin.delete(element);
    const capacity = fitSlotCapacityEm(element);
    if (capacity > 0 && estimatedFitWidthEm(text) <= capacity && isEnvSafe()) {
      resetElement(element);
      return () => { resetElement(element); };
    }
    const fit = () => { fitElement(element, min); };
    const measured = fitElement(element, min);
    const root = element.closest('.reading-amount, li, .player-card, .totals, dl, .report-summary, .sheet, .workspace') ?? element.parentElement;
    const stop = root ? observeRoot(root, fit, measured) : undefined;
    return () => {
      stop?.();
      resetElement(element);
    };
  }, [text, className, min, refit]);
  return <Tag ref={ref as never} className={`fit-text ${className}`} data-testid={testId}>{text}</Tag>;
}

export function FitText(props: FitTextProps) {
  const { text, className = '', as: Tag = 'span', testId, min = DEFAULT_MIN_FONT_PX } = props;
  if (min === DEFAULT_MIN_FONT_PX) {
    const capacity = staticSlotCapacityEm(className);
    if (capacity > 0 && estimatedFitWidthEm(text) <= capacity && isEnvSafe()) {
      return <Tag className={`fit-text ${className}`} data-testid={testId}>{text}</Tag>;
    }
  }
  return <MeasuredFitText {...props} />;
}

export function PBChip() {
  return <span className="pb-chip" aria-hidden="true"><img src="/icon-192.png" alt="" /></span>;
}

export function ReadingSurface({ children, inset = false }: { children: ReactNode; inset?: boolean }) {
  return <div className="reading-surface" data-inset={inset}>{children}</div>;
}

export function ReadingSection({ heading, children, actions, level: Heading = 'h2', label }: {
  heading: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  level?: 'h1' | 'h2' | 'h3';
  label?: string;
}) {
  return <section className="reading-section" aria-label={label}>
    <header className="reading-heading"><Heading>{heading}</Heading>{actions}</header>
    {children}
  </section>;
}

export function FlatList({ children, actionsBelow = false }: { children: ReactNode; actionsBelow?: boolean }) {
  return <ul className="flat-list" role="list" data-actions-below={actionsBelow}>{children}</ul>;
}

export function FlatRow({ label, detail, value, onOpen, disabled, actions, accessibleName, testId, current }: {
  label: string;
  detail?: ReactNode;
  value?: ReactNode;
  onOpen?: () => void;
  disabled?: boolean;
  actions?: ReactNode;
  accessibleName?: string;
  testId?: string;
  current?: boolean;
}) {
  const content = <>
    <span className="flat-row-line"><span className="flat-row-label">{label}</span>{value}</span>
    {detail != null && detail !== false && detail !== '' && <span className="flat-row-detail">{detail}</span>}
  </>;
  return <li className="flat-row">
    {onOpen
      ? <button type="button" className="flat-row-main" aria-label={accessibleName} aria-current={current ? 'true' : undefined} data-testid={testId} onClick={onOpen} disabled={disabled}>{content}</button>
      : <div className="flat-row-main">{content}</div>}
    {actions && <div className="flat-row-actions">{actions}</div>}
  </li>;
}

type ReadingTone = 'result' | 'collect' | 'pay' | 'muted' | 'positive';

export function Amount({ text, tone = 'result', balance = false, full = false }: {
  text: string;
  tone?: ReadingTone;
  balance?: boolean;
  full?: boolean;
}) {
  // Give long figures the whole line before FitText reads a width. Short figures reflow with CSS alone.
  const wide = full || text.length > (balance ? 8 : 12);
  const className = `reading-amount money-value${balance ? ' reading-balance' : ''}`;
  return <span className={className} data-tone={tone} data-full={wide}>{wide ? <FitText text={text} /> : text}</span>;
}

export function StatusText({ children, tone = 'muted', role }: {
  children: ReactNode;
  tone?: ReadingTone | 'warning' | 'danger';
  role?: 'status' | 'alert';
}) {
  return <span className="reading-status" data-tone={tone} role={role}>{children}</span>;
}

export function FieldGroup({ children }: { children: ReactNode }) {
  return <div className="field-group">{children}</div>;
}

export function ReadingField({ label, children, amount = false }: {
  label: string;
  children: ReactNode;
  amount?: boolean;
}) {
  return <label className="reading-field" data-amount={amount}>{label}{children}</label>;
}

export function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return <div className="reading-empty"><h2>{title}</h2><p>{children}</p></div>;
}

function Svg({ children }: { children: ReactNode }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{children}</svg>;
}
export const PlusIcon = () => <Svg><path d="M12 5v14M5 12h14" /></Svg>;
export const ShareIcon = () => <Svg><path d="M8 9H5v12h14V9h-3M12 15V3M8 7l4-4 4 4" /></Svg>;
export const ClockIcon = () => <Svg><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Svg>;
export const MoreIcon = () => <Svg><circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" /></Svg>;
export const ChevronDownIcon = () => <Svg><path d="m6 9 6 6 6-6" /></Svg>;
export const ChevronLeftIcon = () => <Svg><path d="m15 18-6-6 6-6" /></Svg>;
export const ChevronRightIcon = () => <Svg><path d="m9 6 6 6-6 6" /></Svg>;
export const CloseIcon = () => <Svg><path d="M18 6 6 18M6 6l12 12" /></Svg>;
export const TrashIcon = () => <Svg><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /></Svg>;
export const SearchIcon = () => <Svg><path d="M11 4.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M16 16l4.5 4.5" /></Svg>;
export const CheckIcon = () => <Svg><path d="m5 12.5 4.5 4.5L19 7.5" /></Svg>;
export const CameraIcon = () => <Svg><path d="M3 8h4l2-3h6l2 3h4v12H3zM12 10a3.5 3.5 0 1 0 .01 0" /></Svg>;
export const SendIcon = () => <Svg><path d="M5 12h14M13 5l7 7-7 7" /></Svg>;
export const StopIcon = () => <Svg><rect x="6" y="6" width="12" height="12" rx="2" /></Svg>;
export const AlertIcon = () => <Svg><path d="M12 9v4m0 4h.01M10.3 3.9 2.6 17.3A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.7L13.7 3.9a2 2 0 0 0-3.4 0Z" /></Svg>;
export const AskIcon = () => <Svg><path d="M20 14a4 4 0 0 1-4 4H9l-5 3v-5a5 5 0 0 1-1-3V8a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4zM8 9h8m-8 4h5" /></Svg>;

export function initialOf(name: string) {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : '?';
}
export function PlayerAvatar({ name, checked = false, size = 'md', className = '' }: { name: string; checked?: boolean; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  return <span className={`player-avatar avatar-${size} ${className}`.trim()} aria-hidden="true">{initialOf(name)}{checked && <span className="player-avatar-badge"><svg viewBox="0 0 24 24" focusable="false"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg></span>}</span>;
}

export function TableSkeleton() {
  return <div className="session-board skeleton" aria-busy="true" aria-label="Loading session" data-testid="table-skeleton">
    <div className="session-overview">
      <div className="session-heading"><div className="session-heading-text"><div className="skeleton-line skeleton-title" /><div className="skeleton-line skeleton-meta" /></div><div className="session-heading-actions"><span className="icon-button skeleton-block" /><span className="icon-button skeleton-block" /></div></div>
      <div className="totals skeleton-card">{[0, 1, 2].map(index => <div key={index}><div className="skeleton-line skeleton-label" /><div className="skeleton-line skeleton-amount" /></div>)}<div className="chip-history"><div className="skeleton-line skeleton-small" /></div></div>
    </div>
    <div className="session-table"><div className="section-heading"><div className="skeleton-line skeleton-heading" /></div><div className="players">{[0, 1, 2].map(index => <div className="player-card skeleton-row" key={index}><div className="player-row"><span className="player-name"><span className="skeleton-line skeleton-name" /><span className="skeleton-line skeleton-small" /></span></div></div>)}</div></div>
  </div>;
}
export function RowsSkeleton({ rows = 4 }: { rows?: number }) {
  return <ul className="roster-list skeleton" aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, index) => <li key={index}><div className="roster-row"><span className="roster-name"><span className="skeleton-line skeleton-name" /></span><span className="skeleton-line skeleton-amount-small" /></div></li>)}</ul>;
}
