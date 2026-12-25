import { useLayoutEffect, useRef, type ReactNode } from 'react';

type ObserverEntry = { lastWidth: number; lastHeight?: number; callbacks: Set<() => void> };
const observedRoots = new WeakMap<Element, ObserverEntry>();
let sharedObserver: ResizeObserver | null | undefined;

function observeRoot(root: Element, callback: () => void) {
  if (sharedObserver === undefined) {
    sharedObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const record = observedRoots.get(entry.target);
        if (!record) continue;
        const width = Math.round(entry.contentRect.width);
        if (width === record.lastWidth && (record.lastHeight === undefined || record.lastHeight === entry.contentRect.height)) continue;
        record.lastWidth = width;
        if (record.lastHeight !== undefined) record.lastHeight = entry.contentRect.height;
        for (const fn of record.callbacks) fn();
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
  record.callbacks.add(callback);
  return () => {
    const current = observedRoots.get(root);
    if (!current) return;
    current.callbacks.delete(callback);
    if (current.callbacks.size === 0) {
      observedRoots.delete(root);
      sharedObserver?.unobserve(root);
    }
  };
}

export function FitText({ text, className = '', as: Tag = 'span', testId, min = 11, refit }: { text: string; className?: string; as?: 'span' | 'strong' | 'b'; testId?: string; min?: number; refit?: boolean | string }) {
  const ref = useRef<HTMLElement>(null);
  const fitted = useRef({ styled: false, wrap: false });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const fit = () => {
      if (fitted.current.styled) element.style.fontSize = '';
      if (fitted.current.wrap) element.classList.remove('fit-wrap');
      fitted.current = { styled: false, wrap: false };
      const available = element.clientWidth;
      if (!available) return;
      let width = element.scrollWidth;
      if (width <= available) return;
      let size = Number.parseFloat(getComputedStyle(element).fontSize);
      for (let attempt = 0; attempt < 6 && width > available && size > min; attempt++) {
        size = Math.max(min, Math.floor(size * available / width * 10 - 1) / 10);
        element.style.fontSize = `${size}px`;
        fitted.current.styled = true;
        width = element.scrollWidth;
      }
      if (width > available) { element.classList.add('fit-wrap'); fitted.current.wrap = true; }
    };
    fit();
    const root = element.closest('.reading-amount, li, .player-card, .totals, dl, .report-summary, .sheet, .workspace') ?? element.parentElement;
    return root ? observeRoot(root, fit) : undefined;
  }, [text, min, refit]);
  return <Tag ref={ref as never} className={`fit-text ${className}`} data-testid={testId}>{text}</Tag>;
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
export const MoreIcon = () => <Svg><circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" /></Svg>;
export const ChevronDownIcon = () => <Svg><path d="m6 9 6 6 6-6" /></Svg>;
export const ChevronLeftIcon = () => <Svg><path d="m15 18-6-6 6-6" /></Svg>;
export const ChevronRightIcon = () => <Svg><path d="m9 6 6 6-6 6" /></Svg>;
export const CloseIcon = () => <Svg><path d="M18 6 6 18M6 6l12 12" /></Svg>;
export const TrashIcon = () => <Svg><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /></Svg>;
export const SearchIcon = () => <Svg><path d="M11 4.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M16 16l4.5 4.5" /></Svg>;
export const CheckIcon = () => <Svg><path d="m5 12.5 4.5 4.5L19 7.5" /></Svg>;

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
