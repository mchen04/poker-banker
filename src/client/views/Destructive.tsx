import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import type { EntryKind, PlayerState } from '../../domain/session';
import { isProvenNotApplied } from '../data';
import { cancelSheetCloseRestore, ErrorText, money } from './common';

const directOpIds = new Map<string, string>();

// Keep one op_id across retries after an unconfirmed/lost reply so the server's
// idempotency cache replays the committed outcome instead of returning a 409 conflict.
export function directOpId(scope: string): string {
  let id = directOpIds.get(scope);
  if (!id) {
    id = crypto.randomUUID();
    directOpIds.set(scope, id);
  }
  return id;
}

export function clearDirectOpId(scope: string, problem?: unknown): void {
  if (problem === undefined || isProvenNotApplied(problem)) directOpIds.delete(scope);
}

export function clearBankerDirectOpIds(bankerId: string): void {
  const prefix = `${bankerId}:`;
  for (const key of directOpIds.keys()) {
    if (key.startsWith(prefix)) directOpIds.delete(key);
  }
}

export function entryDeleteBalanceAfter(
  entry: { kind: EntryKind; amount_minor: string },
  player: Pick<PlayerState, 'balance_minor'> | undefined,
): bigint | null {
  if (!player || entry.kind === 'expense') return null;
  const balance = BigInt(player.balance_minor);
  const amount = BigInt(entry.amount_minor);
  if (entry.kind === 'buy_in' || entry.kind === 'payment_out') return balance - amount;
  return balance + amount;
}

export function formatUnsettledSums(owedToMinor: string, owedByMinor: string, currency: string): string[] {
  const parts: string[] = [];
  if (BigInt(owedToMinor) > 0n) parts.push(`${money(owedToMinor, currency)} owed to you`);
  if (BigInt(owedByMinor) > 0n) parts.push(`${money(owedByMinor, currency)} you owe`);
  return parts;
}

export function unsettledSumNodes(owedToMinor: string, owedByMinor: string, currency: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  if (BigInt(owedToMinor) > 0n) {
    nodes.push(<span key="to"><span className="money-value">{money(owedToMinor, currency)}</span> owed to you</span>);
  }
  if (BigInt(owedByMinor) > 0n) {
    if (nodes.length) nodes.push(', ');
    nodes.push(<span key="by"><span className="money-value">{money(owedByMinor, currency)}</span> you owe</span>);
  }
  return nodes;
}

export function directFailureMessage(problem: unknown, fallback: string, uncertain: string): string {
  if (isProvenNotApplied(problem) && problem instanceof Error && problem.message) return problem.message;
  if (problem instanceof Error && problem.message && !/failed to fetch|networkerror|load failed|abort/i.test(problem.message)) {
    return problem.message;
  }
  return uncertain || fallback;
}

// Recover keyboard focus only when the previous control unmounted or stayed inside a
// dismissing toast, avoiding stealing focus if the user already moved elsewhere.
export function recoverFocus(selectors: string[], options: boolean | { fromNotice?: boolean; cancelSheet?: boolean } = false): void {
  const fromNotice = typeof options === 'boolean' ? options : !!options.fromNotice;
  const cancelSheet = typeof options === 'object' && !!options.cancelSheet;
  const run = () => {
    if (cancelSheet) cancelSheetCloseRestore();
    const active = document.activeElement;
    const lost = !active || active === document.body || active === document.documentElement || !active.isConnected
      || (cancelSheet && active.tagName === 'MAIN')
      || (fromNotice && active instanceof HTMLElement && !!active.closest('.notice'));
    if (!lost) return;
    for (const selector of selectors) {
      for (const target of document.querySelectorAll<HTMLElement>(selector)) {
        if (!target.isConnected || target.closest('[inert]') || target.closest('[hidden]') || !target.getClientRects().length) continue;
        if (target.tagName === 'MAIN' && target.tabIndex < 0) target.tabIndex = -1;
        target.focus({ preventScroll: true });
        return;
      }
    }
  };
  if (cancelSheet) {
    // Wait two frames so React commits closing <Sheet> and registers its unmount cleanup
    // before we cancel that fallback and focus the replacement control.
    requestAnimationFrame(() => requestAnimationFrame(run));
  } else {
    requestAnimationFrame(run);
  }
}

type DestructiveConfirmProps = {
  label: string;
  question: ReactNode;
  consequence: ReactNode;
  unsettled?: ReactNode;
  context?: ReactNode;
  keepLabel: string;
  confirmLabel: string;
  busyLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  error?: string;
  pinned?: boolean;
  initialFocus?: boolean;
  onKeep: () => void;
  onConfirm: () => void;
};

export function DestructiveConfirm({
  label,
  question,
  consequence,
  unsettled,
  context,
  keepLabel,
  confirmLabel,
  busyLabel = 'Working…',
  busy = false,
  disabled = false,
  disabledReason = '',
  error = '',
  pinned = false,
  initialFocus = false,
  onKeep,
  onConfirm,
}: DestructiveConfirmProps) {
  const panel = useRef<HTMLElement>(null);
  const reasonId = useId();
  useEffect(() => {
    if (initialFocus) return;
    if (pinned) {
      panel.current?.focus();
      return;
    }
    const reveal = () => panel.current?.scrollIntoView({ block: 'nearest' });
    panel.current?.focus({ preventScroll: true });
    reveal();
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [initialFocus, pinned]);

  const body = <div className="confirmation-panel">
    <h3>{question}</h3>
    <p>{consequence}</p>
    {unsettled && <p className="confirm-unsettled">{unsettled}</p>}
    <ErrorText text={error} />
  </div>;

  const actions = <>
    {disabledReason && <p id={reasonId} className="hint confirm-reason">{disabledReason}</p>}
    <div className="confirm-actions">
      <button type="button" disabled={busy} onClick={onKeep}>{keepLabel}</button>
      <button
        type="button"
        className="danger"
        disabled={busy || disabled || !!disabledReason}
        aria-describedby={disabledReason ? reasonId : undefined}
        onClick={onConfirm}
      >
        {busy ? busyLabel : confirmLabel}
      </button>
    </div>
  </>;

  if (pinned) {
    return <section
      className="sheet-form destructive-confirm"
      role="alertdialog"
      aria-label={label}
      tabIndex={-1}
      ref={panel}
      data-initial-focus={initialFocus ? '' : undefined}
    >
      <div className="form-body">{context}{body}</div>
      <footer className="form-actions">{actions}</footer>
    </section>;
  }

  return <section
    className="confirmation-panel destructive-confirm"
    role="alertdialog"
    aria-label={label}
    tabIndex={-1}
    ref={panel}
    data-initial-focus={initialFocus ? '' : undefined}
  >
    <h3>{question}</h3>
    <p>{consequence}</p>
    {unsettled && <p className="confirm-unsettled">{unsettled}</p>}
    <ErrorText text={error} />
    {actions}
  </section>;
}

export function DestructiveBlocked({
  title,
  message,
  unsettled,
  initialFocus = false,
}: {
  title: string;
  message: ReactNode;
  unsettled?: ReactNode;
  initialFocus?: boolean;
}) {
  return <section className="confirmation-panel delete-blocked" role="alert" tabIndex={initialFocus ? -1 : undefined} data-initial-focus={initialFocus ? '' : undefined}>
    <h3>{title}</h3>
    <p>{message}</p>
    {unsettled && <p className="confirm-unsettled">{unsettled}</p>}
  </section>;
}

export type RecoveryItem = {
  id: string;
  label: string;
  title?: string;
  restoreLabel: string;
};

export function RecoveryDisclosure({
  testId,
  summary,
  items,
  restoringId,
  onRestore,
  restoreDisabled = false,
  hideRestore = false,
  disabledReason = '',
  hasMore = false,
  loadingMore = false,
  moreLabel = 'Load more',
  onMore,
  error = '',
  detailsRef,
}: {
  testId: string;
  summary: string;
  items: RecoveryItem[];
  restoringId: string | null;
  onRestore?: (id: string) => void;
  restoreDisabled?: boolean;
  hideRestore?: boolean;
  disabledReason?: string;
  hasMore?: boolean;
  loadingMore?: boolean;
  moreLabel?: string;
  onMore?: () => void;
  error?: string;
  detailsRef?: RefObject<HTMLDetailsElement | null>;
}) {
  const reasonId = useId();
  if (!items.length) return null;
  return <details
    ref={detailsRef}
    className="recover-list"
    data-testid={testId}
    onToggle={event => {
      const details = event.currentTarget;
      if (details.open) requestAnimationFrame(() => (details.querySelector('button') ?? details).scrollIntoView({ block: 'center' }));
    }}
  >
    <summary>{summary}</summary>
    {disabledReason && <p id={reasonId} className="hint recover-reason">{disabledReason}</p>}
    <ul role="list">
      {items.map(item => <li key={item.id}>
        <span className="recover-name" title={item.title ?? item.label}>{item.label}</span>
        {!hideRestore && onRestore && <button
          type="button"
          className="recover-action"
          aria-label={item.restoreLabel}
          aria-describedby={disabledReason ? reasonId : undefined}
          disabled={restoringId !== null || restoreDisabled}
          onClick={() => onRestore(item.id)}
        >
          {restoringId === item.id ? 'Restoring…' : 'Restore'}
        </button>}
      </li>)}
    </ul>
    {hasMore && onMore && <button
      type="button"
      className="text-button recover-more"
      aria-describedby={disabledReason ? reasonId : undefined}
      disabled={loadingMore || restoreDisabled}
      onClick={onMore}
    >
      {loadingMore ? 'Loading…' : moreLabel}
    </button>}
    <ErrorText text={error} />
  </details>;
}
