import { memo, useEffect, useRef, useState } from 'react';
import type { SessionState } from '../../domain/session';
import { retainedTimerStart } from '../undo-timing';
import { duration, money, useClientActions } from './common';
import { Amount, ChevronDownIcon, ClockIcon, MoreIcon, PBChip, PlusIcon, ShareIcon } from './ui';

const overviewDateFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const overviewTimeFormat = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });

type OverviewProps = { state: SessionState; viewer: boolean };

function clock(value: bigint) {
  const seconds = value / 1000n;
  return `${seconds / 3600n}:${String((seconds % 3600n) / 60n).padStart(2, '0')}:${String(seconds % 60n).padStart(2, '0')}`;
}

function Timer({ state, viewer }: OverviewProps) {
  const { open } = useClientActions();
  const [tick, setTick] = useState(0);
  const loaded = useRef(performance.now());
  const running = state.timing.elapsed_ms !== null && state.session.ended_at === null;
  useEffect(() => { loaded.current = performance.now(); setTick(0); }, [state.server_now]);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setTick(Math.max(0, Math.floor(performance.now() - loaded.current))), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (state.timing.elapsed_ms === null) {
    if (state.session.started_at !== null) return null;
    if (state.players.some(player => player.buy_in_count > 0)) return <>
      <span data-testid="session-timer">Start time unknown</span>
      {!viewer && <button className="text-button" onClick={() => open({ kind: 'timing' })}>Correct times</button>}
    </>;
    return !viewer && state.session.status === 'open' ? <StartTimer sessionId={state.session.id} /> : null;
  }
  const elapsed = BigInt(state.timing.elapsed_ms) + (running ? BigInt(tick) : 0n);
  const time = <span data-testid="session-timer" className="timer">
    <span className="sr-only">{running ? 'Playing time ' : 'Finished, played '}</span>
    {running ? clock(elapsed) : duration(String(elapsed))}
  </span>;
  return viewer ? time : <button className="text-button" title="Correct times" onClick={() => open({ kind: 'timing' })}>
    <ClockIcon />{time}<span className="sr-only"> · Correct times</span>
  </button>;
}

function StartTimer({ sessionId }: { sessionId: string }) {
  const { mutate, notify } = useClientActions();
  return <button className="text-button" onClick={() => { void mutate(`/api/sessions/${sessionId}/start`, { op_id: crypto.randomUUID() }).catch(error => notify(error.message)); }}><ClockIcon />Start timer</button>;
}

function SessionTitle({ state: { session }, viewer }: OverviewProps) {
  const { openSessions } = useClientActions();
  const words = session.name.trim().split(/\s+/);
  const last = words.pop();
  return <h1 aria-label={session.name} title={session.name}>
    {viewer ? session.name : <button className="session-title" data-testid={`session-tab-${session.id}`}
      aria-label="Switch session" onClick={openSessions}>
      <PBChip />
      <span>{words.length > 0 && `${words.join(' ')} `}<span className="session-title-end">{last}{'\u2060'}<ChevronDownIcon /></span></span>
    </button>}
  </h1>;
}

function SessionTotals({ state }: { state: SessionState }) {
  const { currency } = state.session;
  const totals = state.totals;
  const difference = totals.discrepancy_minor;
  const mismatch = difference !== null && difference !== '0';
  function balance(label: string, value: string, tone: 'collect' | 'pay' | 'result') {
    return { label, text: money(value, currency), tone: value === '0' ? 'muted' as const : tone };
  }
  const balances = [
    balance('To collect', totals.owed_to_banker_minor, 'collect'),
    balance('To pay', totals.owed_by_banker_minor, 'pay'),
    balance(difference === null ? 'Chips in play' : 'Chip difference', totals.on_table_minor ?? difference ?? '0', 'result'),
  ];
  return <>
    <div className="session-balances" data-wide={balances.some(({ text }) => text.length > 7)}>
      {balances.map(({ label, text, tone }) => <div key={label}>
        <span>{label}</span>
        <strong><Amount text={text} balance tone={tone} /></strong>
      </div>)}
    </div>
    <div className="session-gross">
      <div>Bought in <Amount text={money(totals.total_in_minor, currency)} /></div>
      <div>Cashed out <Amount text={money(totals.total_out_minor, currency)} /></div>
    </div>
    {mismatch && <p className="discrepancy-note">
      {BigInt(difference) < 0n ? 'Chips returned are short.' : 'Chips returned exceed buy-ins.'} Payments are separate.
    </p>}
  </>;
}

export const SessionOverview = memo(function SessionOverview({ state, viewer }: OverviewProps) {
  const { open } = useClientActions();
  const { session } = state;
  const status = session.status === 'open' ? 'In progress' : session.closed_balanced ? 'Closed · chips balanced' : 'Closed · chip discrepancy';
  const date = overviewDateFormat.format(new Date(`${session.played_on}T12:00:00`));
  const blind = session.big_blind_minor && `${money(session.big_blind_minor, session.currency)} BB`;
  const info = [date, session.location, session.game, session.currency, blind].filter(Boolean).join(' · ');
  const retained = !viewer && retainedTimerStart(state);
  const hasEntries = state.entries.length > 0;
  return <div className="session-overview">
    <header className="session-heading">
      <SessionTitle state={state} viewer={viewer} />
      {!viewer && <div className="session-heading-actions">
        <button className={`icon-button${session.status === 'closed' ? ' closed-session-new' : ''}`} aria-label="New session" title="New session" onClick={() => open({ kind: 'new' })}><PlusIcon /></button>
        <button className="icon-button" aria-label="Share session" title="Share session" onClick={() => open({ kind: 'share' })}><ShareIcon /></button>
        <button className="icon-button" aria-label="Session menu" title="Session menu" onClick={() => open({ kind: 'menu' })}><MoreIcon /></button>
      </div>}
      <p className="session-info">{info}</p>
      <p className="session-meta"><span>{status}</span><Timer state={state} viewer={viewer} /></p>
      {retained && <p className="retained-timer-notice" data-testid="retained-timer-notice">
        Timer started {overviewTimeFormat.format(new Date(retained))} · <button className="text-button" onClick={() => open({ kind: 'timing' })}>Correct times</button>
      </p>}
    </header>
    <section className="totals" aria-label="Session totals" data-testid="totals" hidden={!hasEntries}>
      {hasEntries && <SessionTotals state={state} />}
    </section>
  </div>;
});
