import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProposalApprovalResult, ProposalRecord, ProposalUndoResult } from '../../server/ops/proposals';
import type { ProposalStepFailure, ProposalWarning, ProposalWarningCode, StepPreview } from '../../server/ops/proposal-engine';
import { AccountChangedError, ApiError, type BankerClient } from '../data';
import { ErrorText, money, StatusPanel } from './common';
import { AlertIcon, Amount, FlatList, FlatRow, StatusText, TrashIcon } from './ui';

export type ReviewGroupKind = 'delete' | 'add' | 'edit';
export type ReviewItem = { index: number; label: string; detail?: string; amount?: string; tone?: 'result' | 'collect' | 'pay' | 'muted' | 'positive'; destructive: boolean };
export type ReviewGroup = { kind: ReviewGroupKind; heading: string; unsettledSummary: string | null; items: ReviewItem[] };
export type ReviewAlert = { code: ProposalWarningCode; severity: 'danger' | 'warn'; title: string; message: string };
export type ReviewModel = { count: number; groups: ReviewGroup[]; alerts: ReviewAlert[]; note: string };
export type ProposalMutationOutcome = { touchedSessions: { id: string; before_revision?: string | null; after_revision?: string | null }[]; touchedPlayers: { id: string }[]; createdSessionId?: string | null };

const ADD_OPS = new Set(['sessions.create', 'players.create', 'seats.add', 'entries.add', 'sessions.restore', 'seats.restore', 'entries.restore', 'players.restore']);
const WARNING_TITLES: Record<ProposalWarningCode, string> = {
  chip_discrepancy: 'Chip discrepancy', unsettled_debt_close: 'Unsettled balances', unsettled_debt_delete: 'Unsettled balances',
  unsettled_debt_remove: 'Unsettled balance', duplicate_roster_name: 'Duplicate player name', timer_auto_start: 'Timer starts automatically', share_link_change: 'Viewer link change',
};
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const ENTRY_WORDS: Record<string, string> = { buy_in: 'Buy-in', cash_out: 'Cash-out', payment_in: 'Player paid bank', payment_out: 'Bank paid player', expense: 'Tips and meals' };
const humanSummary = (summary: string) => summary.replace(/\b(buy_in|cash_out|payment_in|payment_out|expense)\b/g, m => ENTRY_WORDS[m] ?? m);
const absMoney = (minor: string, currency: string) => { const v = BigInt(minor); return money(String(v < 0n ? -v : v), currency); };
const formatBalance = (minor: string, currency: string) => { const v = BigInt(minor); return v === 0n ? 'Paid up' : `${v > 0n ? 'Owes bank' : 'Bank owes'} ${absMoney(minor, currency)}`; };

function stepAmount(step: StepPreview): { amount?: string; tone?: ReviewItem['tone'] } {
  if (!step.currency) return {};
  const a = step.amounts;
  if (typeof a.amount_minor === 'string') {
    if (a.kind === 'payment_in') return { amount: `+${money(a.amount_minor, step.currency)}`, tone: 'positive' };
    if (a.kind === 'payment_out') return { amount: `−${money(a.amount_minor, step.currency)}`, tone: 'pay' };
    return { amount: money(a.amount_minor, step.currency), tone: 'result' };
  }
  const afterAmt = (a.after as { amount_minor?: unknown } | undefined)?.amount_minor;
  if (typeof afterAmt === 'string') return { amount: money(afterAmt, step.currency), tone: 'result' };
  if (typeof a.balance_before_minor === 'string' && BigInt(a.balance_before_minor) !== 0n) {
    return { amount: absMoney(a.balance_before_minor, step.currency), tone: BigInt(a.balance_before_minor) > 0n ? 'collect' : 'pay' };
  }
  if (typeof a.discrepancy_minor === 'string' && BigInt(a.discrepancy_minor) !== 0n) return { amount: money(a.discrepancy_minor, step.currency), tone: 'result' };
  return {};
}

function stepDetail(step: StepPreview): string | undefined {
  const parts: string[] = [];
  if (step.session?.name && !step.summary.includes(step.session.name)) parts.push(step.session.name);
  if (step.balance_delta && step.currency && step.balance_delta.before_balance_minor !== step.balance_delta.after_balance_minor) {
    parts.push(`${formatBalance(step.balance_delta.before_balance_minor, step.currency)} → ${formatBalance(step.balance_delta.after_balance_minor, step.currency)}`);
  }
  if (step.op === 'sessions.delete' && step.currency) {
    const to = BigInt(String(step.amounts.owed_to_banker_minor ?? '0')), by = BigInt(String(step.amounts.owed_by_banker_minor ?? '0'));
    if (to > 0n) parts.push(`Owes bank ${money(String(to), step.currency)}`);
    if (by > 0n) parts.push(`Bank owes ${money(String(by), step.currency)}`);
  } else if (step.op === 'seats.remove' && step.currency && typeof step.amounts.balance_before_minor === 'string' && BigInt(step.amounts.balance_before_minor) !== 0n) {
    parts.push(formatBalance(step.amounts.balance_before_minor, step.currency));
  }
  return parts.length ? parts.join(' · ') : undefined;
}

function computeUnsettledSummary(steps: StepPreview[]): string | null {
  const byCurrency = new Map<string, { collect: bigint; pay: bigint }>();
  const add = (currency: string, collect: bigint, pay: bigint) => {
    if (collect === 0n && pay === 0n) return;
    const prev = byCurrency.get(currency) ?? { collect: 0n, pay: 0n };
    byCurrency.set(currency, { collect: prev.collect + collect, pay: prev.pay + pay });
  };
  for (const step of steps) {
    if (!step.currency) continue;
    if (step.op === 'sessions.delete') add(step.currency, BigInt(String(step.amounts.owed_to_banker_minor ?? '0')), BigInt(String(step.amounts.owed_by_banker_minor ?? '0')));
    else if (step.op === 'seats.remove' && typeof step.amounts.balance_before_minor === 'string') {
      const bal = BigInt(step.amounts.balance_before_minor);
      if (bal > 0n) add(step.currency, bal, 0n); else if (bal < 0n) add(step.currency, 0n, -bal);
    }
  }
  if (!byCurrency.size) return null;
  const multi = byCurrency.size > 1, segments: string[] = [];
  for (const [currency, { collect, pay }] of [...byCurrency.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const suffix = multi ? ` ${currency}` : '';
    if (collect > 0n) segments.push(`Owes bank ${money(String(collect), currency)}${suffix}`);
    if (pay > 0n) segments.push(`Bank owes ${money(String(pay), currency)}${suffix}`);
  }
  return `Unsettled: ${segments.join(', ')}`;
}

export function buildReviewModel(proposal: Pick<ProposalRecord, 'preview' | 'warnings'>): ReviewModel {
  const byIndex = new Map(proposal.preview.steps.map(step => [step.index, step]));
  const order = proposal.preview.display_order?.length ? proposal.preview.display_order.filter(i => byIndex.has(i)) : proposal.preview.steps.map(s => s.index);
  const buckets: Record<ReviewGroupKind, StepPreview[]> = { delete: [], add: [], edit: [] };
  for (const idx of order) {
    const step = byIndex.get(idx)!;
    if (step.destructive) buckets.delete.push(step);
    else if (ADD_OPS.has(step.op)) buckets.add.push(step);
    else buckets.edit.push(step);
  }
  const toItems = (list: StepPreview[]): ReviewItem[] => list.map(step => ({ index: step.index, label: humanSummary(step.summary), detail: stepDetail(step), destructive: step.destructive, ...stepAmount(step) }));
  const groups: ReviewGroup[] = [];
  if (buckets.delete.length) groups.push({ kind: 'delete', heading: plural(buckets.delete.length, 'deletion or removal', 'deletions and removals'), unsettledSummary: computeUnsettledSummary(buckets.delete), items: toItems(buckets.delete) });
  if (buckets.add.length) groups.push({ kind: 'add', heading: plural(buckets.add.length, 'addition'), unsettledSummary: null, items: toItems(buckets.add) });
  if (buckets.edit.length) groups.push({ kind: 'edit', heading: plural(buckets.edit.length, 'update'), unsettledSummary: null, items: toItems(buckets.edit) });
  const alerts: ReviewAlert[] = [...proposal.warnings]
    .sort((a, b) => Number(b.severity === 'danger') - Number(a.severity === 'danger') || a.step_index - b.step_index)
    .map((w: ProposalWarning) => ({ code: w.code, severity: w.severity, title: WARNING_TITLES[w.code] ?? 'Poker alert', message: w.message }));
  return { count: order.length, groups, alerts, note: proposal.preview.note };
}

export function AskAnswer({ text }: { text: string }) {
  return <section className="ask-answer" aria-label="Assistant's answer" data-testid="ask-answer"><p className="ask-answer-label">Assistant's answer, not part of the changes</p><p className="ask-text">{text}</p></section>;
}

export function ReviewLines({ review }: { review: ReviewModel }) {
  const hasDanger = review.groups.some(g => g.kind === 'delete') || review.alerts.some(a => a.severity === 'danger');
  const alertRows = review.alerts.map((alert, i) => (
    <li key={`${alert.code}-${i}`} className={`ask-alert ask-alert-${alert.severity}`} data-testid={`proposal-alert-${alert.code}`}><AlertIcon /><div className="ask-alert-copy"><strong>{alert.title}</strong><span>{alert.message}</span></div></li>
  ));
  return <div className="ask-lines" data-danger={hasDanger}>
    {review.alerts.length > 0 && <div className="ask-alerts" role="region" aria-label="Poker alerts" data-testid="proposal-alerts">
      {review.alerts.length > 2 ? <details className="ask-fold"><summary className="ask-fold-summary">{plural(review.alerts.length, 'poker alert')}</summary><ul className="ask-alert-list" role="list">{alertRows}</ul></details> : <ul className="ask-alert-list" role="list">{alertRows}</ul>}
    </div>}
    {review.groups.map(group => {
      const deleting = group.kind === 'delete';
      const rows = <FlatList>{group.items.map(item => <FlatRow key={item.index} label={item.label} detail={item.detail} value={item.amount ? <Amount text={item.amount} tone={item.tone} /> : undefined} />)}</FlatList>;
      const title = <><span className="ask-group-title">{deleting && <TrashIcon />}<span>{group.heading}</span></span>{group.unsettledSummary && <span className="ask-unsettled tabular">{group.unsettledSummary}</span>}</>;
      return <div key={group.kind} className={deleting ? 'ask-group ask-deletions' : 'ask-group'} data-testid={`proposal-group-${group.kind}`}>
        {group.items.length > 2 ? <details className="ask-fold"><summary className="ask-fold-summary">{title}</summary>{rows}</details> : <>{(review.count > 1 || deleting) && <h3 className="ask-group-heading">{title}</h3>}{rows}</>}
      </div>;
    })}
  </div>;
}

function useDeadline(iso?: string | null) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!iso) return;
    const ms = Date.parse(iso) - Date.now();
    if (ms <= 0) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.min(ms + 250, 2_147_000_000));
    return () => window.clearTimeout(timer);
  }, [iso]);
  return !!iso && Date.parse(iso) <= Date.now();
}

type ProposalCardProps = {
  proposalId: string; current: boolean; knownProposalIds: ReadonlySet<string>; disabled: boolean; offline: boolean; routerDown: boolean;
  client: BankerClient; onBusyChange: (label: string) => void; onDataChanged: (outcome: ProposalMutationOutcome) => void;
  onAskFix: (message: string) => void; onAnswerResolved?: (answer: string) => void;
};

export function ProposalCard({ proposalId, current, knownProposalIds, disabled, offline, routerDown, client, onBusyChange, onDataChanged, onAskFix, onAnswerResolved }: ProposalCardProps) {
  const [proposal, setProposal] = useState<ProposalRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [lostAction, setLostAction] = useState<'load' | 'approve' | 'undo' | null>(null);
  const [staleNotice, setStaleNotice] = useState('');
  const [failedStep, setFailedStep] = useState<{ step: ProposalStepFailure | null; message: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [undoError, setUndoError] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const inFlight = useRef(false);
  const opIds = useRef(new Map<string, string>());
  const opIdFor = (key: string) => { let id = opIds.current.get(key); if (!id) { id = crypto.randomUUID(); opIds.current.set(key, id); } return id; };

  async function fetchProposalFollowingRefresh(startId: string, signal?: AbortSignal): Promise<ProposalRecord> {
    let nextId = startId;
    for (let hops = 0; hops < 5; hops++) {
      const { proposal: loaded } = await client.api<{ proposal: ProposalRecord }>('/api/ops/proposals.show', 'POST', { id: nextId }, signal);
      // Follow server-generated stale-refresh replacements that have no separate chat message.
      if (current && loaded.status === 'replaced' && loaded.replaced_by_id && !knownProposalIds.has(loaded.replaced_by_id)) { nextId = loaded.replaced_by_id; continue; }
      return loaded;
    }
    return (await client.api<{ proposal: ProposalRecord }>('/api/ops/proposals.show', 'POST', { id: nextId }, signal)).proposal;
  }

  async function load(id = proposal?.id ?? proposalId) {
    setLoading(true); setNotFound(false); setLostAction(null);
    try {
      const loaded = await fetchProposalFollowingRefresh(id);
      if (!client.isCurrent()) return;
      setProposal(loaded);
      if (loaded.answer) onAnswerResolved?.(loaded.answer);
      return loaded;
    } catch (caught) {
      if (!client.isCurrent() || caught instanceof AccountChangedError) return;
      if (caught instanceof ApiError && caught.status === 404) setNotFound(true); else setLostAction('load');
    } finally { if (client.isCurrent()) setLoading(false); }
  }

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true); setNotFound(false); setLostAction(null);
    void fetchProposalFollowingRefresh(proposalId, controller.signal).then(loaded => {
      if (!active || !client.isCurrent()) return;
      setProposal(loaded);
      if (loaded.answer) onAnswerResolved?.(loaded.answer);
    }).catch(caught => {
      if (!active || !client.isCurrent() || controller.signal.aborted || caught instanceof AccountChangedError) return;
      if (caught instanceof ApiError && caught.status === 404) setNotFound(true); else setLostAction('load');
    }).finally(() => { if (active && client.isCurrent()) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [proposalId, client, current]);

  const expiredByClock = useDeadline(proposal?.status === 'waiting' ? proposal.expires_at : null);
  const undoExpiredByClock = useDeadline(proposal?.status === 'approved' ? proposal.undo_until : null);
  const review = useMemo(() => proposal ? buildReviewModel(proposal) : null, [proposal]);

  async function checkSavedResult() {
    if (inFlight.current || offline) return;
    const beforeStatus = proposal?.status;
    const fresh = await load(proposal?.id ?? proposalId);
    if (fresh && fresh.status !== beforeStatus && (fresh.status === 'approved' || fresh.status === 'undone')) {
      onDataChanged({
        touchedSessions: fresh.status === 'undone' ? (fresh.undo_result?.touched_sessions ?? []) : (fresh.approval_result?.touched_sessions ?? []),
        touchedPlayers: fresh.status === 'undone' ? (fresh.undo_result?.touched_players ?? []) : (fresh.approval_result?.touched_players ?? []),
        createdSessionId: fresh.status === 'approved' ? (fresh.approval_result?.step_results.find(s => s.op === 'sessions.create')?.session_id ?? null) : null,
      });
    }
  }

  async function approve() {
    if (!proposal || disabled || offline || inFlight.current) return;
    inFlight.current = true; setLocalBusy(true); setLostAction(null); setActionError(''); setFailedStep(null); onBusyChange('Saving…');
    const opId = opIdFor(`approve:${proposal.id}:${proposal.fingerprint}`);
    try {
      const result = await client.api<ProposalApprovalResult>('/api/ops/proposals.approve', 'POST', { id: proposal.id, fingerprint: proposal.fingerprint, op_id: opId });
      if (!client.isCurrent()) return;
      setStaleNotice(''); setFailedStep(null);
      setProposal({ ...result.proposal, approval_result: result, undo_result: null });
      onDataChanged({ touchedSessions: result.touched_sessions, touchedPlayers: result.touched_players, createdSessionId: result.step_results.find(s => s.op === 'sessions.create' && s.session_id)?.session_id ?? null });
    } catch (caught) {
      if (!client.isCurrent() || caught instanceof AccountChangedError) return;
      if (caught instanceof ApiError) {
        const refreshed = caught.details?.refreshed_proposal as ProposalRecord | undefined;
        if (caught.code === 'proposal_stale' && refreshed) {
          setProposal(refreshed);
          if (refreshed.answer) onAnswerResolved?.(refreshed.answer);
          const reason = Array.isArray(caught.details?.stale_reasons) ? (caught.details!.stale_reasons as string[])[0] : undefined;
          setStaleNotice(reason ? `${reason}. Nothing was saved. Review the refreshed proposal before approving.` : caught.message);
          return;
        }
        if (caught.code === 'proposal_step_failed') { setFailedStep({ step: (caught.details?.failed_step as ProposalStepFailure | undefined) ?? null, message: caught.message }); return; }
        if (caught.code === 'proposal_expired') { setProposal(cur => cur ? { ...cur, is_expired: true } : cur); return; }
        if (['proposal_already_approved', 'proposal_cancelled', 'proposal_replaced', 'proposal_not_waiting', 'fingerprint_mismatch'].includes(caught.code)) { await checkSavedResult(); return; }
        if (caught.status >= 500) { setLostAction('approve'); return; }
        setActionError(caught.message);
      } else setLostAction('approve');
    } finally { inFlight.current = false; if (client.isCurrent()) { setLocalBusy(false); onBusyChange(''); } }
  }

  async function cancel() {
    if (!proposal || disabled || offline || inFlight.current) return;
    inFlight.current = true; setLocalBusy(true); setActionError(''); setFailedStep(null); setStaleNotice(''); onBusyChange('Cancelling…');
    try {
      const result = await client.api<{ proposal: ProposalRecord }>('/api/ops/proposals.cancel', 'POST', { id: proposal.id });
      if (client.isCurrent()) setProposal(result.proposal);
    } catch (caught) {
      if (!client.isCurrent() || caught instanceof AccountChangedError) return;
      if (caught instanceof ApiError && caught.code === 'proposal_not_waiting') await checkSavedResult();
      else setActionError(caught instanceof Error ? caught.message : 'Could not cancel this proposal.');
    } finally { inFlight.current = false; if (client.isCurrent()) { setLocalBusy(false); onBusyChange(''); } }
  }

  async function undo() {
    if (!proposal || disabled || offline || inFlight.current) return;
    inFlight.current = true; setLocalBusy(true); setLostAction(null); setUndoError(''); onBusyChange('Undoing…');
    const opId = opIdFor(`undo:${proposal.id}`);
    try {
      const result = await client.api<ProposalUndoResult>('/api/ops/proposals.undo', 'POST', { id: proposal.id, op_id: opId });
      if (!client.isCurrent()) return;
      setProposal({ ...result.proposal, approval_result: proposal.approval_result, undo_result: result });
      onDataChanged({ touchedSessions: result.touched_sessions, touchedPlayers: result.touched_players });
    } catch (caught) {
      if (!client.isCurrent() || caught instanceof AccountChangedError) return;
      if (caught instanceof ApiError) {
        if (caught.code === 'proposal_undo_conflict') {
          const changed = Array.isArray(caught.details?.changed_since) ? (caught.details!.changed_since as { name?: string; reason?: string }[]).map(c => c.name && c.reason ? `${c.name} (${c.reason})` : c.name ?? c.reason).filter(Boolean) : [];
          setUndoError(changed.length ? `Cannot undo because records changed since approval: ${changed.join(', ')}.` : caught.message);
          return;
        }
        if (caught.code === 'proposal_undo_expired') { setProposal(cur => cur ? { ...cur, can_undo: false } : cur); setUndoError(caught.message); return; }
        if (caught.status >= 500) { setLostAction('undo'); return; }
        setUndoError(caught.message);
      } else setLostAction('undo');
    } finally { inFlight.current = false; if (client.isCurrent()) { setLocalBusy(false); onBusyChange(''); } }
  }

  const controlsDisabled = disabled || offline || localBusy;
  if (notFound) return <p className="ask-muted">This proposal is no longer available.</p>;
  if (lostAction) {
    return <StatusPanel tone="warning" title="Connection lost" summary="Check the saved result before trying again." className="ask-recovery"><div className="status-actions">
      <button type="button" disabled={controlsDisabled} onClick={() => { void checkSavedResult(); }}>Check saved result</button>
      {lostAction === 'approve' && <button type="button" className="primary" disabled={controlsDisabled} onClick={() => { void approve(); }}>Retry approve</button>}
      {lostAction === 'undo' && <button type="button" disabled={controlsDisabled} onClick={() => { void undo(); }}>Retry undo</button>}
    </div></StatusPanel>;
  }
  if (loading || !proposal || !review) return <p className="ask-muted" role="status">Checking your proposal…</p>;
  const isExpired = proposal.status === 'waiting' && (proposal.is_expired || expiredByClock);
  return <div className="ask-proposal" data-testid="proposal-card" data-status={isExpired ? 'expired' : proposal.status}>
    {isExpired && <><h2 className="ask-proposal-heading">Proposal expired</h2><p className="ask-muted">Nothing changed. Ask again for a new proposal.</p></>}
    {proposal.status === 'cancelled' && <><h2 className="ask-proposal-heading">Cancelled</h2><p className="ask-muted">Nothing changed.</p></>}
    {proposal.status === 'replaced' && <><h2 className="ask-proposal-heading">Proposal replaced</h2><p className="ask-muted">Nothing changed.</p></>}
    {proposal.status === 'undone' && <><h2 className="ask-proposal-heading">Undone</h2><p className="ask-muted">All changes from this job were reversed.</p></>}
    {proposal.status === 'approved' && <>
      <h2 className="ask-proposal-heading">{proposal.title || 'Changes saved'}</h2>
      <p className="ask-saved" data-testid="proposal-saved">Saved · {plural(review.count, 'change')}</p>
      <ReviewLines review={review} /><ErrorText text={undoError} />
      {proposal.can_undo && !undoExpiredByClock && <div className="ask-saved-actions"><button type="button" data-testid="proposal-undo" disabled={controlsDisabled} onClick={() => { void undo(); }}>{localBusy ? 'Undoing…' : 'Undo job'}</button></div>}
    </>}
    {proposal.status === 'waiting' && !isExpired && <>
      <h2 className="ask-proposal-heading">{current ? (review.count === 1 ? 'Review one change' : `Review ${plural(review.count, 'change')}`) : 'Earlier proposal'}</h2>
      {proposal.title && <p className="ask-title">{proposal.title}</p>}
      {staleNotice && <StatusPanel tone="warning" title="Records changed before approval" summary={staleNotice} className="ask-stale" />}
      {failedStep && <StatusPanel tone="danger" title={failedStep.step ? `Step ${failedStep.step.step_number} failed` : 'Step failed'} summary={failedStep.message} className="ask-failed"><div className="status-actions">
        <button type="button" className="primary" disabled={controlsDisabled || routerDown} onClick={() => onAskFix(`Please fix ${failedStep.step ? `step ${failedStep.step.step_number} (${failedStep.step.op})` : 'the failed step'} and propose the whole job again.`)}>Ask assistant to fix</button>
        <button type="button" disabled={controlsDisabled} onClick={() => { void cancel(); }}>Cancel</button>
      </div></StatusPanel>}
      <ReviewLines review={review} /><ErrorText text={actionError} />
      {current && !failedStep && <div className="ask-decision">
        <p className="ask-note">Nothing saved yet. {review.note}</p>
        <div className="ask-decision-actions">
          <button type="button" className="primary" data-testid="proposal-approve" disabled={controlsDisabled || review.count === 0} onClick={() => { void approve(); }}>{localBusy ? 'Saving…' : review.count === 1 ? 'Approve change' : `Approve all ${review.count} changes`}</button>
          <button type="button" data-testid="proposal-cancel" disabled={controlsDisabled} onClick={() => { void cancel(); }}>Cancel</button>
        </div>
      </div>}
      {!current && <StatusText tone="muted">Waiting proposal</StatusText>}
    </>}
  </div>;
}
