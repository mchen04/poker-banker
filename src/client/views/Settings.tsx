import { useEffect, useRef, useState, type FormEvent } from 'react';
import { draftKey, enqueue, listOutbox } from '../data';
import type { SessionState } from '../../domain/session';
import { localInputTime } from '../clock';
import { DraftRecovery, ErrorText, money, useClient, useDraft, useFormBusy, useRevealError } from './common';
import { DestructiveBlocked, DestructiveConfirm, unsettledSumNodes } from './Destructive';
import { playerLabels } from './Seats';
import { Amount, ChevronRightIcon, FieldGroup, FlatList, FlatRow, ReadingField, ReadingSection, ReadingSurface, StatusText } from './ui';
export { SessionForm, SessionFormBody, type SessionFormBodyProps, type SessionFormStatus } from './SessionForm';
export function MenuSheet() {
  const { banker, state, pending, open, notify, online } = useClient();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useFormBusy(busy);
  useEffect(() => {
    if (wasConfirming.current && !confirming) deleteTrigger.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  if (!state) return <DestructiveBlocked initialFocus title="Session unavailable" message="This session is no longer available." />;
  const session = state.session;
  const path = `/api/sessions/${session.id}/delete`;
  const pendingDelete = pending.some(item => item.path === path);
  const disabledReason = session.deleted_at ? 'This session is already deleted.' : pendingDelete ? 'Delete not saved yet.' : '';
  const unsettledNodes = unsettledSumNodes(state.totals.owed_to_banker_minor, state.totals.owed_by_banker_minor, session.currency);
  async function remove() {
    if (busy || disabledReason) return;
    setBusy(true); setError('');
    try {
      await enqueue({ banker_id: banker!.id, session_id: session.id, path, body: { op_id: crypto.randomUUID() }, label: `Delete session · ${session.name}` });
      if (!online || !navigator.onLine) notify('Not saved yet');
      open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not delete session'); setBusy(false); }
  }
  if (confirming) return <DestructiveConfirm
    pinned
    label="Delete session"
    question={`Delete ${session.name}?`}
    consequence="It disappears from history and reports, and its viewer link stops working. You can restore it from Recently deleted."
    unsettled={unsettledNodes.length ? <>Not settled yet: {unsettledNodes}. These amounts leave player balances until you restore the session.</> : undefined}
    keepLabel="Keep session"
    confirmLabel="Confirm delete"
    busyLabel="Deleting…"
    busy={busy}
    disabledReason={disabledReason}
    error={error}
    onKeep={() => setConfirming(false)}
    onConfirm={() => { void remove(); }}
  />;
  const readiness = closeReadiness(state, pending);
  const discrepancy = readiness.discrepancy ?? '0';
  const closeHint = readiness.waiting.length ? 'Close is blocked: save or discard unsaved entries first.' : readiness.blockers.length ? `Close is blocked: cash out ${readiness.blockers.length} ${readiness.blockers.length === 1 ? 'player' : 'players'} first.` : discrepancy !== '0' ? `Close will ask you to accept ${money(String(BigInt(discrepancy) < 0n ? -BigInt(discrepancy) : BigInt(discrepancy)), session.currency)} ${BigInt(discrepancy) < 0n ? 'short' : 'over'}.` : '';
  const closeHintWarns = readiness.waiting.length > 0 || (!readiness.blockers.length && discrepancy !== '0');
  return <ReadingSurface>
    <FlatList>
      <FlatRow label="Session settings" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'settings' })} />
      <FlatRow label="Correct times" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'timing' })} />
      <FlatRow label="Share session" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'share' })} />
      {session.status === 'open'
        ? <FlatRow
            label="Close session"
            accessibleName="Close session"
            testId="session-close"
            detail={closeHint ? <StatusText tone={closeHintWarns ? 'warning' : 'muted'}>{closeHint}</StatusText> : undefined}
            value={<ChevronRightIcon />}
            onOpen={() => open({ kind: 'close' })}
          />
        : <FlatRow label="Reopen session" value={<ChevronRightIcon />} onOpen={() => open({ kind: 'reopen' })} />}
    </FlatList>
    <div className="menu-danger">
      {pendingDelete
        ? <StatusText tone="warning" role="status">Delete not saved yet</StatusText>
        : <button ref={deleteTrigger} type="button" className="quiet-danger" onClick={() => setConfirming(true)}>Delete session</button>}
    </div>
  </ReadingSurface>;
}
function closeReadiness(state: SessionState, pending: { session_id: string | null }[]) {
  const waiting = pending.filter(item => item.session_id === state.session.id);
  const blockers = state.players.filter(player => player.state === 'playing' || (player.state === 'seated' && (player.payment_in_minor !== '0' || player.payment_out_minor !== '0' || player.expense_minor !== '0')));
  return { waiting, blockers, discrepancy: state.totals.discrepancy_minor };
}
export function CloseSheet() {
  const { banker, state, pending, mutate, open, notify } = useClient();
  const { waiting, blockers, discrepancy } = closeReadiness(state!, pending);
  const [acceptedRevision, setAcceptedRevision] = useState<string | null>(null);
  const accepted = acceptedRevision === state!.revision;
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const scroller = bar?.closest<HTMLElement>('.sheet-fields');
    if (!bar || !scroller || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { scroller.style.scrollPaddingBottom = `${bar.offsetHeight + 16}px`; });
    observer.observe(bar);
    return () => { observer.disconnect(); scroller.style.scrollPaddingBottom = ''; };
  }, [bar]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);

  async function close() {
    setBusy(true); setError('');
    try {
      if ((await listOutbox(banker!.id)).some(item => item.session_id === state!.session.id)) throw new Error('Save or discard the entries marked Not saved yet before closing.');
      await mutate(`/api/sessions/${state!.session.id}/close`, { op_id: crypto.randomUUID(), expected_revision: state!.revision, ...(discrepancy && discrepancy !== '0' ? { accept_discrepancy_minor: discrepancy } : {}) }); notify('Session closed'); open(null); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not close session'); setBusy(false); }
  }
  const currency = state!.session.currency;
  const label = playerLabels(state!.players);
  const unsettledPlayers = state!.players.filter(player => BigInt(player.balance_minor) !== 0n);
  const discrepancyMinor = BigInt(discrepancy ?? '0');
  const discrepancyUnder = discrepancyMinor < 0n;
  const discrepancyMagnitude = money(String(discrepancyUnder ? -discrepancyMinor : discrepancyMinor), currency);
  const reason = waiting.length > 0 ? 'Save or discard unsaved entries first' : blockers.length > 0 ? `Cash out ${blockers.length} ${blockers.length === 1 ? 'player' : 'players'} first` : discrepancy !== '0' && !accepted ? 'Accept the discrepancy first' : '';
  return <>
    <ReadingSurface>
      {waiting.length > 0 && <div className="close-aside" role="status">
        <p>{waiting.length} {waiting.length === 1 ? 'entry is' : 'entries are'} not saved yet. Save or discard them before closing. They are excluded from these totals.</p>
      </div>}
      {blockers.length > 0 ? <div className="close-section" data-testid="close-blockers">
        <p className="sheet-copy">Cash out everyone with entries before closing.</p>
        <FlatList>
          {blockers.map(player => <FlatRow
            key={player.id}
            label={label(player)}
            accessibleName={`Cash out ${label(player)}`}
            detail={player.state === 'playing' ? 'Still playing' : 'Not cashed out'}
            value={<span className="close-row-action">Cash out</span>}
            onOpen={() => open({ kind: 'cash_out', player: player.id })}
          />)}
        </FlatList>
      </div> : <>
        <FlatList>
          <FlatRow label="Bought in" value={<Amount text={money(state!.totals.total_in_minor, currency)} />} />
          <FlatRow label="Cashed out" value={<Amount text={money(state!.totals.total_out_minor, currency)} />} />
        </FlatList>
        {discrepancy === '0'
          ? <div className="close-balanced">
              <h3>All chips accounted for</h3>
              <p className="sheet-copy">Everyone has cashed out and the chip totals match. Close as balanced.</p>
            </div>
          : <div className="close-mismatch">
              <div className="close-aside">
                <p><strong className="close-diff"><span className="money-value">{discrepancyMagnitude}</span> {discrepancyUnder ? 'short' : 'over'}</strong>. Chips returned and chips bought differ. This chip discrepancy stays in the closed recap. Payments do not change it.</p>
              </div>
              <label className="check close-accept">
                <input type="checkbox" checked={accepted} onChange={event => setAcceptedRevision(event.target.checked ? state!.revision : null)} />
                <span>Accept <span className="money-value">{discrepancyMagnitude}</span> {discrepancyUnder ? 'short' : 'over'}</span>
              </label>
            </div>}
      </>}
      {unsettledPlayers.length > 0 && <ReadingSection heading="Payments still open" level="h3" label="Payments still open">
        <FlatList>
          {unsettledPlayers.map(player => {
            const balance = BigInt(player.balance_minor);
            const amount = money(String(balance > 0n ? balance : -balance), currency);
            const direction = balance > 0n ? 'Owes bank' : 'Bank owes';
            const tone = balance > 0n ? 'collect' : 'pay';
            return <FlatRow
              key={player.id}
              label={label(player)}
              accessibleName={`Settle ${label(player)}, ${direction} ${amount}`}
              detail={<StatusText tone={tone}>{direction}</StatusText>}
              value={<Amount text={amount} tone={tone} />}
              onOpen={() => open({ kind: balance < 0n ? 'payment_out' : 'payment_in', player: player.id, amount: String(balance < 0n ? -balance : balance) })}
            />;
          })}
        </FlatList>
        <p className="sheet-copy">Closing does not settle these payments. They stay open after closing.</p>
      </ReadingSection>}
    </ReadingSurface>
    <div className="sticky-action" ref={setBar}>
      <ErrorText text={error} />
      {reason && <p className="hint" id="close-reason">{reason}</p>}
      <button type="button" className="primary wide" aria-describedby={reason ? 'close-reason' : undefined} disabled={busy || waiting.length > 0 || blockers.length > 0 || (discrepancy !== '0' && !accepted)} onClick={() => { void close(); }}>Close session</button>
    </div>
  </>;
}
export function ReopenSheet() {
  const { banker, state, open } = useClient();
  const draft = useDraft(draftKey(banker!.id, state!.session.id, 'reopen'), { op_id: crypto.randomUUID(), reason: '' });
  const reason = draft.value.reason;
  const setReason = (reason: string) => draft.update({ ...draft.value, reason });
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  const [error, setError] = useState('');
  const [reasonError, setReasonError] = useState('');
  const reasonInput = useRef<HTMLInputElement>(null);
  useRevealError('reopen-reason-error', reasonError);
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setError(''); setReasonError('');
    if (!reason.trim()) {
      setReasonError('Enter a reason to reopen.');
      reasonInput.current?.focus();
      return;
    }
    setBusy(true);
    void draft.submit(`/api/sessions/${state!.session.id}/reopen`, { op_id: draft.value.op_id, reason: reason.trim() }, 'POST').then(() => { open(null); }).catch(problem => { setError(problem.message); setBusy(false); });
  }
  return <form className="sheet-form" onSubmit={submit}>
    <div className="form-body">
      <ReadingSurface>
        <p className="sheet-copy">Reopening removes this session from finalized reports until you close it again. The timer’s end stays recorded; correct timing if play resumes.</p>
        <FieldGroup>
          <ReadingField label="Reason">
            <input ref={reasonInput} value={reason} placeholder="Correct an entry" maxLength={500} aria-invalid={!!reasonError} aria-describedby={reasonError ? 'reopen-reason-error' : undefined} onChange={event => { setReasonError(''); setReason(event.target.value); }} required />
          </ReadingField>
          <ErrorText id="reopen-reason-error" text={reasonError} />
        </FieldGroup>
      </ReadingSurface>
    </div>
    <footer className="form-actions">
      <ErrorText text={draft.error || error} />
      <button className="primary wide" disabled={busy}>Reopen session</button>
    </footer>
  </form>;
}
export function TimingSheet() {
  const { banker, state, open } = useClient();
  const draft = useDraft(draftKey(banker!.id, state!.session.id, 'timing'), { op_id: crypto.randomUUID(), start: localInputTime(state!.session.started_at), end: localInputTime(state!.session.ended_at) });
  const { start, end } = draft.value;
  const setStart = (start: string) => draft.update({ ...draft.value, start });
  const setEnd = (end: string) => draft.update({ ...draft.value, end });
  const [error, setError] = useState('');
  const [timeError, setTimeError] = useState('');
  const endInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  useRevealError('timing-end-error', timeError);
  function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setError(''); setTimeError('');
    const started = new Date(start), ended = end ? new Date(end) : null;
    if (Number.isNaN(started.getTime()) || (ended && (Number.isNaN(ended.getTime()) || ended < started))) {
      setTimeError('End must be at or after a valid start. Correct these times.'); endInput.current?.focus(); return;
    }
    setBusy(true);
    void draft.submit(`/api/sessions/${state!.session.id}/timing`, { op_id: draft.value.op_id, started_at: started.toISOString(), ended_at: ended?.toISOString() ?? null }, 'PATCH').then(() => open(null)).catch(problem => { setError(problem.message); setBusy(false); });
  }
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  const closed = state!.session.status === 'closed';
  const timingEvents = state!.events.filter(event => event.kind === 'timer_started' || event.kind === 'timing_corrected' || event.kind === 'closed');
  return <form className="sheet-form" onSubmit={submit}>
    <div className="form-body">
      <ReadingSurface>
        {closed && <p className="sheet-copy">Reopen this session before correcting its timing.</p>}
        <fieldset className="timing-fieldset" disabled={closed}>
          <FieldGroup>
            <ReadingField label="Started at">
              <input type="datetime-local" step="1" value={start} onChange={event => { setTimeError(''); setStart(event.target.value); }} required />
            </ReadingField>
            <ReadingField label="Ended at">
              <input ref={endInput} aria-invalid={!!timeError} aria-describedby={timeError ? 'timing-end-error' : undefined} type="datetime-local" step="1" value={end} onChange={event => { setTimeError(''); setEnd(event.target.value); }} />
            </ReadingField>
            <ErrorText id="timing-end-error" text={timeError} />
          </FieldGroup>
        </fieldset>
        <p className="sheet-copy">Leave Ended at blank to keep timing. Corrections must include the recorded entry times.</p>
        <ReadingSection heading="Timing history" level="h3">
          {timingEvents.length
            ? <FlatList>
                {timingEvents.map(event => <FlatRow
                  key={event.id}
                  label={event.kind === 'timer_started' ? 'Timer started' : event.kind === 'closed' ? 'Timer stopped at close' : 'Timing corrected'}
                  value={<StatusText>{new Date(event.created_at).toLocaleString()}</StatusText>}
                  detail={<TimingEvent detail={event.detail} />}
                />)}
              </FlatList>
            : <StatusText>No timing recorded yet.</StatusText>}
        </ReadingSection>
      </ReadingSurface>
    </div>
    <footer className="form-actions">
      <ErrorText text={draft.error || error} />
      <button className="primary wide" disabled={busy || closed}>Save timing</button>
    </footer>
  </form>;
}
export function ShareSheet() {
  const { state, mutate } = useClient();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<'rotate' | 'disable' | null>(null);
  const [copyOnEnable, setCopyOnEnable] = useState(false);
  const confirmPanel = useRef<HTMLElement>(null);
  const linkInput = useRef<HTMLInputElement>(null);
  const heldCopy = useRef<{ resolve: (blob: Blob) => void; reject: (reason: unknown) => void; resolved: boolean } | null>(null);
  const selfRejected = useRef(false);
  const mounted = useRef(true);
  useFormBusy(busy);
  const closed = state!.session.status === 'closed';
  const token = state!.session.share_token;
  const link = token ? `${location.origin}/v/${token}` : '';
  const linkRef = useRef(link);
  linkRef.current = link;
  useEffect(() => { setNotice(''); }, [token]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      selfRejected.current = true;
      heldCopy.current?.reject(new Error('closed'));
      heldCopy.current = null;
    };
  }, []);
  function keepLinkStart(element: HTMLInputElement | null) {
    if (!element) return;
    element.scrollLeft = 0;
    requestAnimationFrame(() => { if (element.isConnected) element.scrollLeft = 0; });
  }
  function selectable() {
    if (mounted.current) setNotice('Select the viewer link and copy it.');
  }
  function copyLink() {
    const currentLink = linkRef.current;
    if (!currentLink || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') { selectable(); return; }
    try {
      void navigator.clipboard.writeText(currentLink)
        .then(() => { if (mounted.current) setNotice('Link copied'); })
        .catch(selectable);
    } catch { selectable(); }
  }
  function beginCopy() {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.write !== 'function') return;
    let resolve: (blob: Blob) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const data = new Promise<Blob>((done, fail) => { resolve = done; reject = fail; });
    const held = { resolve, reject, resolved: false };
    heldCopy.current = held;
    try {
      void navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })])
        .then(() => { if (mounted.current) setNotice('Link copied'); })
        .catch(() => {
          if (selfRejected.current) { selfRejected.current = false; return; }
          if (heldCopy.current === held) heldCopy.current = null;
          if (held.resolved || linkRef.current) selectable();
        });
    } catch {
      if (heldCopy.current === held) heldCopy.current = null;
    }
  }
  useEffect(() => {
    if (!copyOnEnable || !link) return;
    setCopyOnEnable(false);
    const held = heldCopy.current;
    if (held) {
      heldCopy.current = null;
      held.resolved = true;
      held.resolve(new Blob([link], { type: 'text/plain' }));
      return;
    }
    copyLink();
  }, [copyOnEnable, link]);
  useEffect(() => { if (confirmation) confirmPanel.current?.focus(); }, [confirmation]);
  async function action(kind: string) {
    setBusy(true); setError('');
    try { await mutate(`/api/sessions/${state!.session.id}/share`, { op_id: crypto.randomUUID(), action: kind }); setConfirmation(null); return true; }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not change sharing'); return false; }
    finally { setBusy(false); }
  }
  async function enableSharing() {
    setNotice('');
    beginCopy();
    if (await action('enable')) setCopyOnEnable(true);
    else {
      const held = heldCopy.current;
      heldCopy.current = null;
      if (held) { selfRejected.current = true; held.reject(new Error('Sharing was not enabled')); }
      setCopyOnEnable(false);
    }
  }
  return <>
    <ReadingSurface>
      <p className="sheet-copy">Anyone with this private link can view this session. It does not expose your account or other sessions.</p>
      {link && <FieldGroup>
        <ReadingField label="Viewer link">
          <input
            ref={element => { linkInput.current = element; keepLinkStart(element); }}
            className="share-link-input"
            readOnly
            data-autofocus="false"
            value={link}
            onFocus={event => keepLinkStart(event.currentTarget)}
            onClick={event => { event.currentTarget.select(); keepLinkStart(event.currentTarget); }}
          />
        </ReadingField>
        {notice && <p className="share-status" role="status"><StatusText tone={notice === 'Link copied' ? 'positive' : 'result'}>{notice}</StatusText></p>}
      </FieldGroup>}
      {link && confirmation && <section className="confirmation-panel" role="alertdialog" aria-label={confirmation === 'rotate' ? 'Rotate viewer link' : 'Disable viewer link'} tabIndex={-1} ref={confirmPanel}>
        <h3>{confirmation === 'rotate' ? 'Replace this viewer link?' : 'Turn off viewer access?'}</h3>
        <p>{confirmation === 'rotate' ? 'Everyone using the old link will lose access. Share the new link to let them view this session again.' : 'Everyone using this link will lose access to this session.'}</p>
        <ErrorText text={error} />
        <div className="confirm-actions">
          <button type="button" disabled={busy} onClick={() => setConfirmation(null)}>{confirmation === 'rotate' ? 'Keep link' : 'Keep sharing'}</button>
          <button type="button" className="danger" disabled={busy || closed} onClick={() => { void action(confirmation); }}>{confirmation === 'rotate' ? 'Confirm rotate' : 'Confirm disable'}</button>
        </div>
      </section>}
      {link && !confirmation && <>
        <FlatList>
          <FlatRow
            label="Rotate link"
            accessibleName="Rotate link"
            detail="Makes the old link stop working."
            value={<ChevronRightIcon />}
            disabled={busy || closed}
            onOpen={() => { setNotice(''); setError(''); setConfirmation('rotate'); }}
          />
        </FlatList>
        <div className="share-danger">
          <button type="button" className="quiet-danger" disabled={busy || closed} onClick={() => { setNotice(''); setError(''); setConfirmation('disable'); }}>Disable sharing</button>
        </div>
      </>}
      {closed && <p className="sheet-copy">Reopen the session to change sharing.</p>}
    </ReadingSurface>
    {(!link || !confirmation) && <div className="sticky-action">
      <ErrorText text={error} />
      {link
        ? <button type="button" className="primary wide" onClick={copyLink}>Copy link</button>
        : <button type="button" className="primary wide" disabled={busy || closed} onClick={() => { void enableSharing(); }}>Enable sharing</button>}
    </div>}
  </>;
}

function TimingEvent({ detail }: { detail: Record<string, unknown> }) {
  const old = (detail.old ?? {}) as { started_at?: string | null; ended_at?: string | null };
  const next = (detail.new ?? {}) as { started_at?: string | null; ended_at?: string | null };
  const readable = (value: string | null | undefined) => value ? new Date(value).toLocaleString() : 'Not recorded';
  const lines = [
    next.started_at !== undefined ? `Start ${readable(next.started_at)}. Previously ${readable(old.started_at)}.` : '',
    next.ended_at !== undefined ? `End ${readable(next.ended_at)}. Previously ${readable(old.ended_at)}.` : '',
  ].filter(Boolean);
  if (!lines.length) return null;
  return <span className="timing-changes">{lines.map((line, index) => <span key={index} className="timing-change">{line}</span>)}</span>;
}
