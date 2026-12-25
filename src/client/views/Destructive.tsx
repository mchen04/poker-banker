import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import type { EntryKind, PlayerState } from '../../domain/session';
import { AccountChangedError, isProvenNotApplied } from '../data';
import { cancelSheetCloseRestore, ErrorText, money } from './common';

const directOpIds = new Map<string, string>();

// Keep one op_id per deletion/removal instance across uncertain replies so the server's
// idempotency cache replays that committed write instead of returning a 409 conflict,
// while distinct delete/restore cycles use distinct keys and never replay a stale 200.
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

export function clearDirectOpPrefix(prefix: string): void {
  for (const key of directOpIds.keys()) {
    if (key.startsWith(prefix)) directOpIds.delete(key);
  }
}

export function clearBankerDirectOpIds(bankerId: string): void {
  clearDirectOpPrefix(`${bankerId}:`);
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

export type UnsettledPart = { key: 'to' | 'by'; amount: string; label: 'owed to you' | 'you owe' };

export function unsettledSumParts(owedToMinor: string, owedByMinor: string, currency: string): UnsettledPart[] {
  const parts: UnsettledPart[] = [];
  if (BigInt(owedToMinor) > 0n) parts.push({ key: 'to', amount: money(owedToMinor, currency), label: 'owed to you' });
  if (BigInt(owedByMinor) > 0n) parts.push({ key: 'by', amount: money(owedByMinor, currency), label: 'you owe' });
  return parts;
}

export function unsettledSumNodes(owedToMinor: string, owedByMinor: string, currency: string): ReactNode[] {
  return unsettledSumParts(owedToMinor, owedByMinor, currency).flatMap((part, index) => [
    ...(index > 0 ? [', '] : []),
    <span key={part.key}><span className="money-value">{part.amount}</span> {part.label}</span>,
  ]);
}

export function directFailureMessage(problem: unknown, uncertain: string): string {
  if (isProvenNotApplied(problem) && problem instanceof Error && problem.message) return problem.message;
  const status = (problem as { status?: number } | null)?.status;
  if ((status === 401 || status === 403 || problem instanceof AccountChangedError) && problem instanceof Error && problem.message) {
    return problem.message;
  }
  return uncertain;
}

export type FocusRequest = {
  selectors: string[];
  waitFor?: string;
  waitSession?: string | null;
  waitScreen?: 'workspace' | 'sessions' | 'players';
  fromNotice?: boolean;
  fromSelector?: string;
  cancelSheet?: boolean;
};

// Recover keyboard focus after React commits when the previous control unmounted,
// remained in a dismissing toast, or stayed inside a finished recovery surface.
export function recoverFocusNow(
  selectors: string[],
  options: { fromNotice?: boolean; fromSelector?: string; cancelSheet?: boolean; allowMain?: boolean } = {},
): void {
  if (options.cancelSheet) cancelSheetCloseRestore();
  const active = document.activeElement;
  const lost = !active || active === document.body || active === document.documentElement || !active.isConnected
    || ((options.cancelSheet || options.allowMain) && active.tagName === 'MAIN')
    || (!!options.fromNotice && active instanceof HTMLElement && !!active.closest('.notice'))
    || (!!options.fromSelector && active instanceof HTMLElement && !!active.closest(options.fromSelector));
  if (!lost) return;
  for (const selector of selectors) {
    for (const target of document.querySelectorAll<HTMLElement>(selector)) {
      if (!target.isConnected || target.closest('[inert]') || target.closest('[hidden]') || !target.getClientRects().length) continue;
      if (target.tagName === 'MAIN' && target.tabIndex < 0) target.tabIndex = -1;
      target.focus({ preventScroll: true });
      return;
    }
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
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (initialFocus) panel.current?.focus({ preventScroll: true });
  }, [initialFocus]);
  return <section
    ref={panel}
    className="confirmation-panel delete-blocked"
    role="alert"
    tabIndex={initialFocus ? -1 : undefined}
    data-initial-focus={initialFocus ? '' : undefined}
  >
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
