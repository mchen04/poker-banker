import { useCallback, useEffect, useRef, useState } from 'react';
import { readEvents } from '../../server/chat/sse';
import type { ChatEvent, ChatMessageRecord } from '../../server/chat/service';
import { AccountChangedError, ApiError, peekAskHistory, peekAskHistoryInFlight, seedAskHistory } from '../data';
import { ErrorText, Sheet, StatusPanel, useClient } from './common';
import { AskAnswer, ProposalCard, type ProposalMutationOutcome } from './AskReview';
import { AskIcon, ChevronRightIcon, EmptyState, FlatList, FlatRow, ReadingSurface, RowsSkeleton, SendIcon, StatusText, StopIcon } from './ui';

export type ChatStatus = {
  enabled: boolean; allowed: boolean; online: boolean; provider: string; model: string; detail: string;
  reason?: string | null; checked_at: string; daily_usage: { date: string; used: number; limit: number; remaining: number } | null; note: string;
};
type MessageProposalMeta = { id: string; title?: string; fingerprint?: string; answer?: string };
type StreamingState = { turnId: string; messageId: string | null; question: string; content: string; answer?: string; reviewing: boolean };
type RetryState = { message: string; turnId: string; error: string };
const SUGGESTIONS = ['Who owes the bank right now?', 'Summarize tonight’s table.'];
const FRESH_HISTORY_MS = 5000;
const HISTORY_SKELETON_DELAY_MS = 180;

function EarlierProposal({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return open ? <>{children}</> : <button type="button" className="text-button ask-earlier" onClick={() => setOpen(true)}>Show earlier proposal</button>;
}

export function AskScreen({ status, authPending = false, active = true, onRefreshStatus, onBusyChange, onDataChanged, dialogChange }: {
  status: ChatStatus | null; authPending?: boolean; active?: boolean; onRefreshStatus: () => void; onBusyChange: (busy: boolean) => void;
  onDataChanged: (outcome: ProposalMutationOutcome) => void; dialogChange: (open: boolean) => void;
}) {
  const { client, online } = useClient();
  const initialHistory = client ? peekAskHistory(client.bankerId) : undefined;
  const [messages, setMessages] = useState<ChatMessageRecord[]>(() => initialHistory?.messages ?? []);
  const [loaded, setLoaded] = useState(() => initialHistory !== undefined);
  const [showHistorySkeleton, setShowHistorySkeleton] = useState(false);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const [historyError, setHistoryError] = useState('');
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState<StreamingState | null>(null);
  const [liveStatus, setLiveStatus] = useState('');
  const [proposalWork, setProposalWork] = useState('');
  const [turnError, setTurnError] = useState('');
  const [retry, setRetry] = useState<RetryState | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [resolvedAnswers, setResolvedAnswers] = useState<Record<string, string>>({});
  const streamRef = useRef<{ abort: AbortController; turnId: string; stopping?: Promise<boolean> } | null>(null);

  const busy = Boolean(streaming || proposalWork || clearBusy);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => { dialogChange(clearing); return () => { dialogChange(false); setClearing(false); }; }, [clearing, dialogChange]);

  const loadHistory = useCallback(async (signal?: AbortSignal) => {
    if (!client || !online) return;
    try {
      const result = await client.api<{ messages: ChatMessageRecord[] }>('/api/chat/history?limit=50', 'GET', undefined, signal);
      if (!client.isCurrent()) return;
      seedAskHistory(client.bankerId, result.messages, { silent: true });
      setMessages(result.messages); setHistoryError(''); setLoaded(true);
    } catch (caught) {
      if (!client.isCurrent() || signal?.aborted || caught instanceof AccountChangedError) return;
      setHistoryError(caught instanceof Error ? caught.message : 'Could not load Ask history.'); setLoaded(true);
    }
  }, [client, online]);

  useEffect(() => {
    if (!client) return;
    const onHistory = (event: Event) => {
      const bankerId = (event as CustomEvent<{ bankerId?: string }> | undefined)?.detail?.bankerId;
      if (bankerId && bankerId !== client.bankerId) return;
      const cached = peekAskHistory(client.bankerId);
      if (!cached) return;
      setMessages(cached.messages); setHistoryError(''); setLoaded(true);
    };
    window.addEventListener('pb-ask-history', onHistory);
    return () => window.removeEventListener('pb-ask-history', onHistory);
  }, [client]);

  useEffect(() => {
    if (!online || !client || authPending || !active) return;
    const cached = peekAskHistory(client.bankerId);
    if (cached && Date.now() - cached.updatedAt < FRESH_HISTORY_MS) {
      if (!loadedRef.current) { setMessages(cached.messages); setHistoryError(''); setLoaded(true); }
      return;
    }
    const controller = new AbortController();
    const inFlight = !loadedRef.current ? peekAskHistoryInFlight(client.bankerId) : undefined;
    if (inFlight) {
      void inFlight.then(prefetched => {
        if (controller.signal.aborted || !client.isCurrent()) return;
        if (prefetched) { setMessages(prefetched); setHistoryError(''); setLoaded(true); }
        else void loadHistory(controller.signal);
      }, () => {
        if (!controller.signal.aborted && client.isCurrent()) void loadHistory(controller.signal);
      });
    } else {
      void loadHistory(controller.signal);
    }
    return () => controller.abort();
  }, [loadHistory, online, client, authPending, active]);

  useEffect(() => {
    if (!online || !client || authPending || !active) return;
    const refresh = () => {
      if (document.visibilityState === 'hidden' || streamRef.current) return;
      const cached = peekAskHistory(client.bankerId);
      if (cached && Date.now() - cached.updatedAt < FRESH_HISTORY_MS) return;
      void loadHistory();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loadHistory, online, client, authPending, active]);

  const latestMessage = messages.at(-1);
  const remoteRunningTurnId = !streaming && latestMessage?.role === 'assistant' && latestMessage.meta?.running === true && typeof latestMessage.meta?.turn_id === 'string' ? latestMessage.meta.turn_id : null;
  useEffect(() => {
    if (!remoteRunningTurnId || !online) return;
    const timer = window.setInterval(() => { void loadHistory(); }, 1500);
    return () => window.clearInterval(timer);
  }, [remoteRunningTurnId, online, loadHistory]);

  const stopTurn = useCallback(async (turnId: string) => {
    if (!client) return false;
    try { return (await client.api<{ status: string }>('/api/chat/stop', 'POST', { turn_id: turnId })).status !== 'unknown'; } catch { return false; }
  }, [client]);

  const stop = useCallback(() => {
    const active = streamRef.current;
    if (active) {
      active.stopping ??= Promise.race([stopTurn(active.turnId), new Promise<boolean>(resolve => window.setTimeout(() => resolve(false), 2000))]);
      active.abort.abort();
    } else if (remoteRunningTurnId) void stopTurn(remoteRunningTurnId).then(() => loadHistory());
  }, [remoteRunningTurnId, stopTurn, loadHistory]);

  const send = useCallback(async (raw: string, turnId: string = crypto.randomUUID()) => {
    const message = raw.trim();
    if (!message || !client || !online || streamRef.current || proposalWork || clearBusy) return;
    const abort = new AbortController();
    const active = { abort, turnId, stopping: undefined as Promise<boolean> | undefined };
    streamRef.current = active;
    setDraft(''); setTurnError(''); setRetry(null); setLiveStatus('Thinking…');
    let state: StreamingState = { turnId, messageId: null, question: message, content: '', reviewing: false };
    setStreaming(state);
    let finished = false;
    const publish = () => { if (client.isCurrent()) setStreaming({ ...state }); };
    try {
      await client.stream('/api/chat/stream', { message, turn_id: turnId }, async response => {
        if (!response.body) throw new Error('Stream unavailable.');
        for await (const rawEvent of readEvents(response.body)) {
          const event = JSON.parse(rawEvent.data) as ChatEvent;
          if (event.type === 'start') state = { ...state, messageId: event.message_id };
          else if (event.type === 'status') { if (client.isCurrent()) setLiveStatus(event.text); }
          else if (event.type === 'proposal') {
            // Suppress model prose once a proposal is staged so only the server review describes the changes.
            state = { ...state, reviewing: true, answer: event.proposal.answer || state.answer };
            if (client.isCurrent()) setLiveStatus('Checking your proposal…');
          } else if (event.type === 'delta') state = { ...state, content: state.content + event.text };
          else if (event.type === 'error') { state = { ...state, content: event.partial }; if (client.isCurrent()) setTurnError(event.message); }
          else if (event.type === 'done') { finished = true; state = { ...state, messageId: event.message.id, content: event.reply }; }
          publish();
        }
      }, { signal: abort.signal, idempotencyKey: turnId });
      if (!client.isCurrent()) return;
      await loadHistory(); onRefreshStatus();
    } catch (caught) {
      if (!client.isCurrent() || caught instanceof AccountChangedError) return;
      if (abort.signal.aborted) {
        const confirmed = active.stopping ? await active.stopping : false;
        if (client.isCurrent() && !confirmed) setTurnError('Could not confirm stop. Check saved chat history before sending again.');
      } else if (caught instanceof ApiError && caught.status >= 400 && caught.status < 500) setTurnError(caught.message);
      else if (!finished) setRetry({ message, turnId, error: caught instanceof Error ? caught.message : 'Connection lost before the reply finished.' });
      await loadHistory(); onRefreshStatus();
    } finally {
      if (streamRef.current === active) streamRef.current = null;
      if (client.isCurrent()) { setStreaming(null); setLiveStatus(''); }
    }
  }, [client, online, proposalWork, clearBusy, loadHistory, onRefreshStatus]);

  async function clearChat() {
    if (!client || !online || busy) return;
    setClearBusy(true); setTurnError(''); setClearing(false);
    try {
      await client.api('/api/chat/clear', 'POST', {});
      if (client.isCurrent()) { seedAskHistory(client.bankerId, [], { silent: true }); setMessages([]); setRetry(null); setResolvedAnswers({}); }
    } catch (caught) {
      if (client.isCurrent() && !(caught instanceof AccountChangedError)) setTurnError(caught instanceof Error ? caught.message : 'Could not clear chat.');
    } finally { if (client.isCurrent()) setClearBusy(false); }
  }

  const routerDown = status !== null && !status.online;
  const dailyCapped = status?.daily_usage?.remaining === 0;
  const canSend = online && !busy && !remoteRunningTurnId && !routerDown && !dailyCapped && !historyError;
  const retryActive = retry && !messages.some(m => m.role === 'assistant' && m.meta?.turn_id === retry.turnId) ? retry : null;
  const lastProposalMsg = [...messages].reverse().find(m => m.role === 'assistant' && m.meta?.proposal);
  const knownProposalIds = new Set(messages.flatMap(m => { const id = (m.meta?.proposal as MessageProposalMeta | undefined)?.id; return typeof id === 'string' ? [id] : []; }));

  type Exchange = { id: string; question: string; message?: ChatMessageRecord; proposal?: MessageProposalMeta; answer?: string; live?: StreamingState; retryItem?: RetryState };
  const exchanges: Exchange[] = [];
  let pendingQuestion = '';
  for (const msg of messages) {
    if (msg.role === 'user') { pendingQuestion = msg.content; continue; }
    if (streaming?.messageId && msg.id === streaming.messageId) { pendingQuestion = ''; continue; }
    const proposal = msg.meta?.proposal as MessageProposalMeta | undefined;
    exchanges.push({ id: msg.id, question: pendingQuestion, message: msg, proposal, answer: proposal ? (proposal.answer || resolvedAnswers[proposal.id] || undefined) : undefined });
    pendingQuestion = '';
  }
  if (streaming) exchanges.push({ id: `live-${streaming.turnId}`, question: streaming.question, answer: streaming.answer, live: streaming });
  else if (retryActive) exchanges.push({ id: `retry-${retryActive.turnId}`, question: retryActive.message, retryItem: retryActive });

  const statusText = proposalWork || liveStatus || (!online ? 'Offline' : dailyCapped ? 'Daily Ask limit reached' : routerDown ? 'New replies unavailable' : status?.daily_usage ? `${status.daily_usage.remaining} of ${status.daily_usage.limit} left today` : 'AI assistant');
  const statusTone = !online || dailyCapped || routerDown ? 'warning' : 'muted';
  const awaitingInitialHistory = online && !loaded && !historyError && exchanges.length === 0;
  useEffect(() => {
    if (!awaitingInitialHistory) { setShowHistorySkeleton(false); return; }
    // Delay loading rows briefly so fast bootstrap/history completions on frame-1 warm taps never flash gray bars.
    const timer = window.setTimeout(() => setShowHistorySkeleton(true), HISTORY_SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [awaitingInitialHistory]);

  return <div className="ask-screen" data-testid="ask-screen">
    <ReadingSurface>
      <header className="ask-heading">
        <div className="ask-heading-copy"><h1>Ask</h1><StatusText tone={statusTone} role="status">{statusText}</StatusText></div>
        {messages.length > 0 && <button type="button" className="text-button" disabled={busy || !online || !!remoteRunningTurnId} onClick={() => setClearing(true)}>Clear chat</button>}
      </header>
      {!online && <StatusPanel tone="warning" role="status" title="Offline" summary="Reconnect to send messages or review changes. Ask requests are never queued offline." className="ask-offline-notice" />}
      {online && routerDown && <StatusPanel tone="warning" role="status" title="New replies unavailable" summary="The assistant is unreachable right now. You can still approve, cancel, or undo waiting proposals below." className="ask-router-down" />}
      {historyError && <div className="ask-error-row"><ErrorText text={historyError} /><button type="button" className="text-button" onClick={() => { void loadHistory(); }}>Retry</button></div>}
      <ErrorText text={turnError} />
      <div className="ask-log" role="log" aria-label="Conversation">
        {awaitingInitialHistory && showHistorySkeleton && <RowsSkeleton rows={3} />}
        {online && loaded && !historyError && !exchanges.length && <div className="ask-empty">
          <div className="ask-empty-icon" aria-hidden="true"><AskIcon /></div>
          <EmptyState title="Ask about your games">Look up balances and reports, or prepare multi-step changes to review before anything saves.</EmptyState>
          {canSend && <FlatList>{SUGGESTIONS.map(prompt => <FlatRow key={prompt} label={prompt} value={<ChevronRightIcon />} onOpen={() => { void send(prompt); }} />)}</FlatList>}
        </div>}
        {exchanges.map((turn, index) => {
          const isNewest = index === exchanges.length - 1;
          return <article key={turn.id} className="ask-turn" data-testid="ask-turn">
            {turn.question && <p className="ask-question"><span className="sr-only">You: </span>{turn.question}</p>}
            {turn.answer && <AskAnswer text={turn.answer} />}
            {turn.live ? <p className="ask-text" role="status">{turn.live.reviewing ? 'Checking your proposal…' : (turn.live.content || 'Thinking…')}</p>
              : turn.retryItem ? <StatusPanel tone="warning" title="Connection lost" summary={turn.retryItem.error} className="ask-recovery"><div className="status-actions"><button type="button" className="primary" disabled={!canSend} onClick={() => { void send(turn.retryItem!.message, turn.retryItem!.turnId); }}>Retry</button></div></StatusPanel>
              : turn.proposal && client ? (() => {
                const isLatest = turn.message === lastProposalMsg;
                const card = <ProposalCard key={turn.proposal.id} proposalId={turn.proposal.id} current={isLatest} knownProposalIds={knownProposalIds} disabled={busy} offline={!online} routerDown={routerDown} client={client} onBusyChange={setProposalWork} onDataChanged={onDataChanged} onAskFix={prompt => { void send(prompt); }} onAnswerResolved={text => setResolvedAnswers(prev => prev[turn.proposal!.id] === text ? prev : { ...prev, [turn.proposal!.id]: text })} />;
                return isLatest ? card : <EarlierProposal>{card}</EarlierProposal>;
              })() : turn.message ? (() => {
                const meta = turn.message.meta ?? {}, err = meta.error as { message?: string } | undefined;
                const canContinue = (meta.can_continue === true || meta.interrupted === true) && isNewest && !streaming && !retryActive;
                const text = [turn.message.content, meta.running === true ? 'Answering…' : meta.interrupted === true ? (err?.message || 'Reply interrupted.') : ''].filter(Boolean).join('\n');
                return <div className="ask-reply">{text && <p className="ask-text">{text}</p>}{canContinue && <button type="button" className="text-button ask-continue" disabled={!canSend} onClick={() => { void send('Continue'); }}>Continue</button>}</div>;
              })() : null}
          </article>;
        })}
      </div>
      <form className="ask-composer" onSubmit={event => { event.preventDefault(); if (canSend && draft.trim()) void send(draft); }}>
        <label className="ask-input-wrap"><span className="sr-only">Message Ask</span><input type="text" value={draft} maxLength={2000} autoComplete="off" enterKeyHint="send" placeholder={!online ? 'Reconnect to message Ask' : routerDown ? 'New replies unavailable' : 'Ask about games or balances'} disabled={!online || (routerDown && !streaming && !remoteRunningTurnId) || dailyCapped} onChange={event => setDraft(event.target.value)} /></label>
        {streaming || remoteRunningTurnId ? <button type="button" className="primary ask-send" aria-label="Stop answering" data-testid="ask-stop" onClick={stop}><StopIcon /></button> : <button type="submit" className="primary ask-send" aria-label="Send message" data-testid="ask-send" disabled={!canSend || !draft.trim()}><SendIcon /></button>}
      </form>
    </ReadingSurface>
    {clearing && <Sheet title="Clear chat" close={() => setClearing(false)}><section className="confirmation-panel" role="alertdialog" aria-label="Clear chat" tabIndex={-1} data-initial-focus><h3>Clear chat?</h3><p>This clears the conversation history. Your games, players, and ledger entries stay unchanged.</p><div className="confirm-actions"><button type="button" disabled={clearBusy} onClick={() => setClearing(false)}>Keep chat</button><button type="button" className="danger" disabled={clearBusy || !online} onClick={() => { void clearChat(); }}>Clear chat</button></div></section></Sheet>}
  </div>;
}
