import { defaultEntryInput, entryTimeBounds, localInputTime, submittedAt, validateEntryTime } from '../clock';
import { useDebouncedSearch } from '../search';
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { EntryKind, LedgerEntry, PaymentMethod, PlayerState, SessionState } from '../../domain/session';
import { MAX_MINOR, currencyExponent, parseMoney } from '../../domain/money';
import { moneyOptions } from '../money-options';
import { retainedTimerStart } from '../undo-timing';
import { draftKey, enqueue } from '../data';
import { amountPlaceholder, decimal, duration, entryLabels, entryNouns, DraftRecovery, ErrorText, methodLabel, money, resultCurrencyDecimal, resultMoney, resultNumber, revealField, Sheet, useClient, useDraft, useEntryTime, useFormBusy, useRevealError } from './common';
import { ChevronDownIcon, ChevronRightIcon, FitText, MoreIcon, PlayerAvatar, PlusIcon } from './ui';

type RosterPlayer = { id: string; display_name: string };
export type DisplayMode = 'total' | 'hourly' | 'blinds';
function resultText(player: Extract<PlayerState, { state: 'cashed_out' }>, currency: string, mode: DisplayMode) {
  if (mode === 'hourly') {
    if (!player.performance.per_hour) return 'No time recorded';
    if (underMinute(player)) return 'Under 1 min';
    const text = resultCurrencyDecimal(player.performance.per_hour, currency);
    return text === 'Even' ? text : `${text}/hour`;
  }
  if (mode === 'blinds') {
    if (!player.performance.big_blinds) return 'No big blind set';
    const text = resultNumber(player.performance.big_blinds);
    return text === 'Even' ? text : `${text} BB`;
  }
  return resultMoney(player.result_minor, currency);
}
function underMinute(player: Extract<PlayerState, { state: 'cashed_out' }>) {
  return player.duration_ms !== null && BigInt(player.duration_ms) < 60000n;
}
function resultTone(player: Extract<PlayerState, { state: 'cashed_out' }>, mode: DisplayMode) {
  if (mode === 'hourly' && underMinute(player)) return 'unavailable';
  const value = mode === 'hourly' ? player.performance.per_hour?.numerator : mode === 'blinds' ? player.performance.big_blinds?.numerator : player.result_minor;
  if (value === undefined) return 'unavailable';
  const amount = BigInt(value);
  return amount > 0n ? 'up' : amount < 0n ? 'down' : 'even';
}
function balanceText(player: PlayerState, currency: string) {
  const balance = BigInt(player.balance_minor);
  return balance === 0n ? 'Paid up' : balance > 0n ? `Owes bank ${money(player.balance_minor, currency)}` : `Bank owes ${money(String(-balance), currency)}`;
}
function clock(value: bigint) {
  const seconds = value / 1000n;
  return `${seconds / 3600n}:${String((seconds % 3600n) / 60n).padStart(2, '0')}:${String(seconds % 60n).padStart(2, '0')}`;
}
function Timer({ state, unknownStart }: { state: SessionState; unknownStart: boolean }) {
  const [tick, setTick] = useState(0);
  const loaded = useRef(performance.now());
  const running = state.timing.elapsed_ms !== null && state.session.ended_at === null;
  useEffect(() => { loaded.current = performance.now(); setTick(0); }, [state.server_now]);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setTick(Math.max(0, Math.floor(performance.now() - loaded.current))), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (state.timing.elapsed_ms === null) return unknownStart ? <span data-testid="session-timer" className="meta-item timer">Start time unknown</span> : null;
  const elapsed = BigInt(state.timing.elapsed_ms) + (running ? BigInt(tick) : 0n);
  return <span data-testid="session-timer" className="meta-item timer"><span className="sr-only">{running ? 'Playing time ' : 'Finished, played '}</span>{running ? clock(elapsed) : duration(String(elapsed))}</span>;
}
let measureCanvas: CanvasRenderingContext2D | null | undefined;
function textMeasureContext() {
  if (measureCanvas === undefined) measureCanvas = document.createElement('canvas').getContext('2d');
  return measureCanvas;
}

export const SessionView = memo(function SessionView({ state, viewer = false }: { state: SessionState; viewer?: boolean }) {
  const { open } = useClient();
  const [mode, setMode] = useState<DisplayMode>(() => (localStorage.getItem('pb-display') as DisplayMode) || 'total');
  const settings = state.session;
  const currency = settings.currency;
  const unknownStart = settings.started_at === null && state.players.some(player => player.buy_in_count > 0);
  const status = settings.status === 'open' ? 'In progress' : settings.closed_balanced ? 'Closed · chips balanced' : 'Closed · chip discrepancy';
  const info = [new Date(`${settings.played_on}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), settings.location, settings.game, currency, settings.big_blind_minor ? `${money(settings.big_blind_minor, currency)} BB` : null].filter(Boolean).join(' · ');
  const hasResults = state.players.some(player => player.state === 'cashed_out');
  const readyToClose = !viewer && settings.status === 'open' && hasResults && !state.players.some(player => player.state === 'playing');
  const unsettled = state.players.filter(player => BigInt(player.balance_minor) !== 0n).length;
  const retainedTimer = !viewer ? retainedTimerStart(state) : null;
  const actions = !viewer && settings.status === 'open';
  const chips = state.totals.on_table_minor ?? state.totals.discrepancy_minor ?? '0';
  const collect = state.totals.owed_to_banker_minor, pay = state.totals.owed_by_banker_minor;
  const totalIn = state.totals.total_in_minor, totalOut = state.totals.total_out_minor;
  const discrepant = state.totals.on_table_minor === null && state.totals.discrepancy_minor !== null && state.totals.discrepancy_minor !== '0';
  const totalsOversize = [collect, pay, chips].some(value => money(value, currency).length > 12);
  const heroOversize = [totalIn, totalOut].some(value => money(value, currency).length > 13);
  const playersRef = useRef<HTMLElement>(null);
  const modesRef = useRef<HTMLDivElement>(null);
  const [crowded, setCrowded] = useState('');
  const [stacked, setStacked] = useState('');
  const [ledgerFull, setLedgerFull] = useState(false);
  const layoutSignature = state.players.map(player => `${player.id}:${player.display_name}:${player.state}:${player.bought_in_minor}:${player.cashed_out_minor}:${player.balance_minor}:${player.state === 'cashed_out' ? player.result_minor : ''}`).join('|');
  useLayoutEffect(() => {
    const section = playersRef.current;
    if (!section) { setCrowded(''); setStacked(''); setLedgerFull(false); return; }
    const canvas = textMeasureContext();
    const subgrid = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('grid-template-columns', 'subgrid');
    const measure = () => {
      const styles = new Map<Element, CSSStyleDeclaration>();
      const styleOf = (element: Element) => { let style = styles.get(element); if (!style) { style = getComputedStyle(element); styles.set(element, style); } return style; };
      const cards = [...section.querySelectorAll<HTMLElement>('.player-card')];
      if (!cards.length || !canvas) { setCrowded(''); setStacked(''); setLedgerFull(false); return; }
      const sectionWas = section.className;
      const was = cards.map(card => card.className);
      for (let i = 0; i < cards.length; i++) cards[i]!.classList.remove('amount-below', 'actions-below');
      let actionsWidth = 0;
      for (const group of section.querySelectorAll<HTMLElement>('.player-actions')) {
        const buttons = [...group.querySelectorAll<HTMLElement>('button')];
        if (!buttons.length) continue;
        const gap = Number.parseFloat(styleOf(group).columnGap) || 0;
        const natural = buttons.reduce((sum, button) => { const style = styleOf(button); canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`; return sum + Math.max(Number.parseFloat(style.minWidth) || 0, Math.ceil(canvas.measureText(button.textContent ?? '').width + Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight) + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.borderRightWidth)) + 1); }, 0) + gap * (buttons.length - 1);
        actionsWidth = Math.max(actionsWidth, natural);
      }
      const actions = `${Math.ceil(actionsWidth)}px`;
      if (section.style.getPropertyValue('--actions-w') !== actions) section.style.setProperty('--actions-w', actions);
      const textWidth = (element: HTMLElement | null) => {
        if (!element) return 0;
        const inline = element.style.fontSize;
        element.style.fontSize = '';
        const style = styleOf(element);
        canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        element.style.fontSize = inline;
        return canvas.measureText((element.textContent ?? '').trim()).width;
      };
      const amountWidth = (card: HTMLElement) => {
        const wrap = card.querySelector<HTMLElement>('.player-position-wrap');
        if (!wrap) return 0;
        const label = wrap.querySelector<HTMLElement>('.position-label');
        const gap = Number.parseFloat(styleOf(wrap).columnGap) || 0;
        return Math.ceil(textWidth(wrap.querySelector<HTMLElement>('.player-position')) + (label ? textWidth(label) + gap : 0)) + 1;
      };
      const fits = new Map<HTMLElement, { normal: ReturnType<typeof fitName> | null; compact: ReturnType<typeof fitName> | null }>();
      function fitName(card: HTMLElement, compact: boolean) {
        const name = card.querySelector<HTMLElement>('.player-name strong');
        if (!name) return null;
        const row = card.querySelector<HTMLElement>('.player-row');
        const amount = compact ? amountWidth(card) : 0;
        const style = styleOf(name);
        canvas!.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const width = compact && row ? row.clientWidth - (amount ? amount + (Number.parseFloat(styleOf(row).columnGap) || 0) : 0) : name.clientWidth;
        const text = name.textContent ?? '';
        const longest = Math.max(0, ...text.split(/[\s-]+/).map(word => canvas!.measureText(word).width));
        const full = canvas!.measureText(text).width;
        const unbroken = compact && !!row && longest > row.clientWidth - 1;
        return { width, wide: full > width * 2.05 || unbroken, tight: longest > width, wraps: full > width };
      }
      const nameFit = (card: HTMLElement, compact: boolean) => {
        let fit = fits.get(card);
        if (!fit) { fit = { normal: null, compact: null }; fits.set(card, fit); }
        if (compact) { if (fit.compact === null) fit.compact = fitName(card, true); return fit.compact; }
        if (fit.normal === null) fit.normal = fitName(card, false);
        return fit.normal;
      };
      let full = false;
      if (subgrid && section.clientWidth >= 520) {
        section.classList.add('ledger-full');
        full = section.scrollWidth <= section.clientWidth + 1 && cards.every(card => {
          const fit = nameFit(card, false);
          if (fit && (fit.wide || fit.tight || fit.width < 88)) return false;
          return [...card.querySelectorAll<HTMLElement>('.ledger-cell, .player-detail')].every(cell => cell.scrollWidth <= cell.clientWidth + 1) && card.scrollWidth <= card.clientWidth + 1;
        });
      }
      section.classList.remove('ledger-full');
      styles.clear();
      const tight: string[] = [], wide: string[] = [];
      if (!full) {
        for (const card of cards) if (nameFit(card, true)?.wide) wide.push(card.dataset.player ?? '');
        if (wide.length) for (const card of cards) card.classList.add('actions-below');
        fits.clear();
        styles.clear();
        for (let i = 0; i < cards.length; i++) {
          const card = cards[i]!;
          const fit = nameFit(card, true);
          if (!fit) continue;
          const name = card.querySelector<HTMLElement>('.player-name strong');
          const detail = card.querySelector<HTMLElement>('.player-position-wrap');
          const range = name ? document.createRange() : null;
          range?.selectNodeContents(name!);
          const gap = name && detail && range ? detail.getBoundingClientRect().left - name.getBoundingClientRect().left - range.getBoundingClientRect().width : Infinity;
          const collides = !!name && (name.scrollWidth > name.clientWidth + 0.5 || gap < 7.5);
          if (fit.wraps || fit.tight || collides) tight.push(card.dataset.player ?? '');
        }
      }
      for (let i = 0; i < cards.length; i++) if (cards[i]!.className !== was[i]) cards[i]!.className = was[i]!;
      if (section.className !== sectionWas) section.className = sectionWas;
      setLedgerFull(previous => previous === full ? previous : full);
      setCrowded(previous => previous === tight.join(' ') ? previous : tight.join(' '));
      setStacked(previous => previous === wide.join(' ') ? previous : wide.join(' '));
    };
    measure();
    let last = -1;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => { const width = Math.round(entries[0]!.contentRect.width); if (width !== last) { last = width; measure(); } });
    observer?.observe(section);
    return () => observer?.disconnect();
  }, [layoutSignature, mode, actions, viewer]);
  useEffect(() => { if (hasResults) return; const active = document.activeElement; if (!(active instanceof HTMLElement) || !modesRef.current?.contains(active)) return; const target = document.querySelector<HTMLElement>('.section-heading .text-button'); if (target) target.focus(); else active.blur(); }, [hasResults]);
  const titleWords = settings.name.trim().split(/\s+/);
  const titleTail = titleWords.length > 1 ? titleWords.pop()! : '';
  const titleHead = titleWords.join(' ') + (titleTail ? ' ' : '');
  function display(next: DisplayMode) { setMode(next); localStorage.setItem('pb-display', next); }
  return <div className="session-board">
    <div className="session-overview">
      <header className="session-heading">
        <div className="session-heading-text">
          <h1 aria-label={settings.name} title={settings.name}>{viewer ? <span className="session-title">{settings.name}</span> : <button className="session-title" data-testid={`session-tab-${settings.id}`} aria-label="Switch session" aria-haspopup="dialog" onClick={() => open({ kind: 'history' })}><span className="session-title-text"><span className="session-title-head">{titleHead}</span><span className="session-title-end">{titleTail}{'\u2060'}<ChevronDownIcon /></span></span></button>}</h1>
        </div>
        {!viewer && <div className="session-heading-actions"><button className={`icon-button${settings.status === 'closed' ? ' closed-session-new' : ''}`} aria-label="New session" title="New session" onClick={() => open({ kind: 'new' })}><PlusIcon /></button><button className="icon-button" aria-label="Session menu" title="Session menu" onClick={() => open({ kind: 'menu' })}><MoreIcon /></button></div>}
        <p className="session-meta"><span className="meta-item meta-info" title={info}>{info}</span><span className="meta-item status-line">{status}</span><Timer state={state} unknownStart={unknownStart} />{!viewer && (unknownStart ? <button className="text-button meta-action" onClick={() => open({ kind: 'timing' })}>Correct times</button> : settings.started_at === null && settings.status === 'open' && <StartTimer />)}</p>
        {retainedTimer && <p className="retained-timer-notice" data-testid="retained-timer-notice">Timer started {new Date(retainedTimer).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · <button className="text-button" onClick={() => open({ kind: 'timing' })}>Correct times</button></p>}
      </header>
      <section className={`totals${totalsOversize ? ' oversize' : ''}${heroOversize ? ' hero-oversize' : ''}`} aria-label="Session totals" data-testid="totals">
        <div className="totals-hero">
          <div><span className="totals-label">Total bought in</span><FitText as="b" className="money-value totals-hero-amount" text={money(totalIn, currency)} /></div>
          <div><span className="totals-label">Total cashed out</span><FitText as="b" className="money-value totals-hero-amount" text={money(totalOut, currency)} /></div>
        </div>
        <div className="totals-strip">
          <div><span className="totals-label">To collect</span><FitText as="strong" className={`money-value totals-amount${BigInt(collect) > 0n ? ' collect' : ' settled'}`} text={money(collect, currency)} /></div>
          <div><span className="totals-label">To pay</span><FitText as="strong" className={`money-value totals-amount${BigInt(pay) > 0n ? ' pay' : ' settled'}`} text={money(pay, currency)} /></div>
          <div><span className="totals-label">{state.totals.on_table_minor !== null ? 'Chips in play' : 'Chip difference'}</span><FitText as="strong" className={`money-value totals-chips-value${discrepant ? ' discrepant' : ''}`} text={money(chips, currency)} /></div>
        </div>
        {discrepant && <p className="hint discrepancy-note">Returned chips differ from bought chips. Payments are separate.</p>}
      </section>
    </div>
    <div className="session-table">{readyToClose && <button className="ready-to-close" data-testid="ready-to-close" onClick={() => open({ kind: 'close' })}><span>Everyone has cashed out · Close session{unsettled > 0 ? ` · ${unsettled} unsettled` : ''}</span><ChevronRightIcon /></button>}
      <div className="section-heading"><h2>Players <span className="count">{state.players.length}</span></h2>{actions && state.players.length > 0 && <button className="text-button" onClick={() => open({ kind: 'add' })}>Add player</button>}<div ref={modesRef} className={`segmented display-modes${hasResults ? '' : ' is-inactive'}`} role="group" aria-label="Result display" aria-hidden={!hasResults}><button tabIndex={hasResults ? 0 : -1} aria-pressed={mode === 'total'} onClick={() => display('total')}>Total</button><button tabIndex={hasResults ? 0 : -1} aria-pressed={mode === 'hourly'} onClick={() => display('hourly')}>Per hour</button><button tabIndex={hasResults ? 0 : -1} aria-pressed={mode === 'blinds'} onClick={() => display('blinds')}>BB</button></div></div>
      <section ref={playersRef} className={`players${actions ? ' with-actions' : ''}${ledgerFull ? ' ledger-full' : ''}`} aria-label="Session players">{state.players.length === 0 ? <div className="empty-row"><span>No players yet</span></div> : <div className="ledger-head" aria-hidden="true"><span>Player</span><span>Bought in</span><span>Cashed out</span><span>Net</span>{actions && <span />}</div>}{state.players.map(player => {
        const { lastBuy } = moneyOptions(state.entries, player.id);
        const balance = BigInt(player.balance_minor);
        const fallback = `${crowded.split(' ').includes(player.id) ? ' amount-below' : ''}${stacked ? ' actions-below' : ''}`;
        const cashedOut = player.state === 'cashed_out';
        const refit = `${fallback}${ledgerFull ? ' full' : ''}`;
        const content = <>
          <span className="player-name"><strong title={player.display_name}>{player.display_name}</strong><span className="player-state"><span className={`player-status${cashedOut && balance !== 0n ? ' status-quiet' : ''}`} data-testid={!cashedOut ? `result-${player.id}` : undefined}>{player.state === 'seated' ? 'Not bought in' : player.state === 'playing' ? 'Playing' : 'Cashed out'}</span>{(player.state !== 'seated' || balance !== 0n) && (balance === 0n ? <span className="player-paid">Paid up</span> : <FitText className={`player-balance ${balance > 0n ? 'owe' : 'owed'}`} text={balanceText(player, currency)} refit={refit} />)}</span></span>
          <span className="ledger-cell ledger-in"><span className="sr-only">Bought in </span>{player.state === 'seated' ? <span className="ledger-dash">—</span> : <span className="money-value">{money(player.bought_in_minor, currency)}</span>}</span>
          <span className="ledger-cell ledger-out"><span className="sr-only">Cashed out </span>{cashedOut ? <span className="money-value">{money(player.cashed_out_minor, currency)}</span> : <span className="ledger-dash">—</span>}</span>
          <span className="player-detail">
            {cashedOut ? <span className="player-position-wrap">{!resultText(player, currency, mode).startsWith('No ') && <span className="position-label">Result </span>}<FitText className={`money-value player-position tone-${resultTone(player, mode)}`} testId={`result-${player.id}`} text={resultText(player, currency, mode)} refit={refit} /></span> : <>{player.state === 'playing' && <span className="player-position-wrap bought"><span className="position-label" aria-hidden="true">In </span><span className="sr-only">Bought </span><FitText className="money-value player-position" text={money(player.bought_in_minor, currency)} refit={refit} /></span>}<span className="ledger-dash ledger-net-dash"><span className="sr-only">Net not final </span>—</span></>}
          </span>
        </>;
        const hasControls = player.state === 'seated' || player.state === 'playing' || balance !== 0n;
        const controls = actions && hasControls && <div className="player-actions">{player.state === 'seated' ? <button data-testid={`buy-in-${player.id}`} aria-label={`Buy-in for ${player.display_name}`} onClick={() => open({ kind: 'money', player: player.id })}>Buy-in</button> : player.state === 'playing' ? <><button data-testid={`cash-out-${player.id}`} aria-label={`Cash out ${player.display_name}`} onClick={() => open({ kind: 'cash_out', player: player.id })}>Cash out</button>{lastBuy && <button data-testid={`repeat-buy-in-${player.id}`} aria-label={`Repeat last buy-in for ${player.display_name}`} title={`Rebuy ${money(lastBuy, currency)}`} onClick={() => open({ kind: 'money', player: player.id, amount: lastBuy })}>Rebuy</button>}</> : <button data-testid={`settle-${player.id}`} aria-label={`Settle ${player.display_name}`} onClick={() => open({ kind: balance < 0n ? 'payment_out' : 'payment_in', player: player.id, amount: String(balance < 0n ? -balance : balance) })}>Settle</button>}</div>;
        return viewer ? <div className={`player-card${fallback}`} data-player={player.id} key={player.id}><div data-testid={`player-${player.id}`} className="player-row">{content}</div></div> : <div className={`player-card${fallback}`} data-player={player.id} key={player.id}><button data-testid={`player-${player.id}`} className="player-row" onClick={() => open({ kind: 'player', player: player.id })}>{content}</button>{controls}</div>;
      })}</section>
      {!viewer && <RemovedPlayers state={state} />}
    </div>
    <Activity state={state} />
  </div>;
});
function StartTimer() {
  const { state, mutate, notify } = useClient();
  return <button className="text-button meta-action" onClick={() => { void mutate(`/api/sessions/${state!.session.id}/start`, { op_id: crypto.randomUUID() }).catch(error => notify(error.message)); }}>Start timer</button>;
}
const entryTimeFormat = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
type EntryMark = 'live' | 'void' | 'hidden' | 'deleted' | 'removed' | 'voided';
export function entryMarks(entries: LedgerEntry[]) {
  const byId = new Map<string, LedgerEntry>();
  const voids = new Map<string, LedgerEntry>();
  const restored = new Set<string>();
  const replacements = new Map<string, LedgerEntry[]>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    byId.set(entry.id, entry);
    if (entry.voids_entry_id) voids.set(entry.voids_entry_id, entry);
    else {
      const key = `${entry.revision}/${entry.player_id}/${entry.kind}`;
      let list = replacements.get(key);
      if (!list) { list = []; replacements.set(key, list); }
      list.push(entry);
    }
    if (entry.restores_entry_id) restored.add(entry.restores_entry_id);
  }
  const replaced = (original: LedgerEntry, row: LedgerEntry) => {
    const list = replacements.get(`${row.revision}/${original.player_id}/${original.kind}`);
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const candidate = list[i]!;
      if (candidate.id !== row.id && candidate.id !== original.id) return true;
    }
    return false;
  };
  return (entry: LedgerEntry): EntryMark => {
    if (entry.voids_entry_id) {
      const original = byId.get(entry.voids_entry_id);
      return original && !entry.removal_id && replaced(original, entry) ? 'void' : 'hidden';
    }
    const row = voids.get(entry.id);
    if (!row) return 'live';
    if (!row.removal_id && replaced(entry, row)) return 'voided';
    if (restored.has(entry.id)) return 'hidden';
    return row.removal_id ? 'removed' : 'deleted';
  };
}
const markLabels: Partial<Record<EntryMark, string>> = { deleted: 'Deleted', removed: 'Removed', voided: 'Voided' };
export const Activity = memo(function Activity({ state, onlyPlayer }: { state: SessionState; onlyPlayer?: string }) {
  const { banker, open, pending } = useClient();
  const mark = entryMarks(state.entries);
  const deleting = new Set(pending.filter(item => item.session_id === state.session.id).flatMap(item => { const match = /\/entries\/([^/]+)\/void$/.exec(item.path); return match ? [match[1]!] : []; }));
  const names = new Map([...state.players, ...(state.removed_players ?? [])].map(player => [player.id, player.display_name]));
  const seatedIds = new Set(state.players.map(player => player.id));
  const rows = state.entries.filter(entry => (!onlyPlayer || entry.player_id === onlyPlayer) && mark(entry) !== 'hidden');
  const writable = !!banker && state.session.status === 'open';
  const unsent = pending.some(item => item.session_id === state.session.id && /\/entries$/.test(item.path) && (!onlyPlayer || item.body.player_id === onlyPlayer));
  return <section className="activity" data-testid="activity"><h2>{onlyPlayer ? 'Timeline' : 'Activity'}</h2>{rows.length > 0 && <p className="hint" data-testid="activity-order">In the order recorded, newest first</p>}{!rows.length && <p className="muted empty-line">{unsent ? 'No confirmed entries yet' : 'No entries yet'}</p>}<ul className="entry-list">{rows.map(entry => {
    const status = mark(entry);
    const cancelled = !!markLabels[status];
    const name = names.get(entry.player_id);
    const amount = money(entry.amount_minor, state.session.currency);
    const shownAmount = entry.kind === 'payment_in' ? `+${amount}` : entry.kind === 'payment_out' ? `−${amount}` : amount;
    const label = [status === 'void' ? `Void · ${entryLabels[entry.kind]}` : entryLabels[entry.kind], entry.method ? methodLabel(entry.method) : null].filter(Boolean).join(' · ');
    const statusText = markLabels[status] ?? (deleting.has(entry.id) ? 'Delete pending' : null);
    const time = entry.occurred_at === null ? 'Time unavailable' : entryTimeFormat.format(new Date(entry.occurred_at));
    const spoken = (verb: string) => [`${verb} ${entryLabels[entry.kind]} ${amount}`, name, entry.method ? methodLabel(entry.method) : null, time, entry.note].filter(Boolean).join(' · ');
    const body = <><span className="entry-main"><span className={`entry-title${cancelled ? ' voided' : ''}`}>{!onlyPlayer && name && <><strong className="entry-player">{name}</strong><span className="entry-separator"> · </span></>}<span className="entry-label">{label}</span></span><small>{time}{entry.note ? ` · ${entry.note}` : ''}</small></span><span className="entry-side"><FitText as="strong" className={`money-value entry-amount${cancelled ? ' voided' : entry.kind === 'payment_in' ? ' entry-in entry-cash' : entry.kind === 'payment_out' ? ' entry-out entry-cash' : ''}`} text={shownAmount} />{statusText && <span className={`entry-status${cancelled ? ` entry-tag tag-${status}` : ''}`}>{statusText}</span>}</span></>;
    const editable = writable && status === 'live' && !deleting.has(entry.id);
    const awaiting = writable && status === 'live' && deleting.has(entry.id);
    const restorable = writable && status === 'deleted' && seatedIds.has(entry.player_id);
    return <li key={entry.id} data-testid={`entry-${entry.id}`} className={cancelled ? 'is-voided' : undefined}>{editable ? <button className="entry-row" aria-label={spoken('Correct')} onClick={() => open({ kind: 'correction', entry: entry.id, player: entry.player_id })}>{body}</button> : restorable ? <button className="entry-row" aria-label={spoken('Deleted')} onClick={() => open({ kind: 'restore-entry', entry: entry.id, player: entry.player_id })}>{body}</button> : awaiting ? <button className="entry-row" aria-disabled="true" aria-label={spoken('Delete pending')} onClick={event => event.preventDefault()}>{body}</button> : <div className="entry-row">{body}</div>}</li>;
  })}</ul></section>;
});
export function PlayerSheet({ playerId }: { playerId: string }) {
  const { state, open } = useClient();
  const player = state!.players.find(player => player.id === playerId)!;
  const currency = state!.session.currency;
  const balance = BigInt(player.balance_minor);
  const lead = player.state === 'playing' ? 'cash' : player.state === 'cashed_out' ? balance !== 0n ? 'pay' : '' : 'buy';
  const cashedOut = player.state === 'cashed_out';
  const result = cashedOut ? BigInt(player.result_minor) : 0n;
  const writable = state!.session.status === 'open';
  const choices = [
    { key: 'buy', label: 'Buy-in', go: () => open({ kind: 'money', player: playerId }) },
    ...(cashedOut ? [] : [{ key: 'cash', label: 'Cash out', go: () => open({ kind: 'cash_out', player: playerId }) }]),
    { key: 'pay', label: balance > 0n ? `Collect ${money(String(balance), currency)} from ${player.display_name}` : balance < 0n ? `Pay ${money(String(-balance), currency)} to ${player.display_name}` : 'Record payment', go: () => open({ kind: balance < 0n ? 'payment_out' : 'payment_in', player: playerId, amount: balance === 0n ? undefined : String(balance < 0n ? -balance : balance) }) },
    { key: 'expense', label: 'Tips and meals', go: () => open({ kind: 'expense', player: playerId }) },
  ];
  const summaryWide = [money(player.bought_in_minor, currency), cashedOut ? money(player.cashed_out_minor, currency) : '', cashedOut ? resultMoney(player.result_minor, currency) : ''].some(text => text.length > 10);
  const primary = choices.find(choice => choice.key === lead);
  const secondary = choices.filter(choice => choice !== primary);
  return <div className="player-sheet">
    <div className={`player-hero${balance === 0n ? ' settled' : ''}`}><PlayerAvatar name={player.display_name} size="lg" />{balance !== 0n ? <><p className="player-hero-label">{balance > 0n ? 'Owes the bank' : 'Bank owes'}</p><FitText as="strong" className={`money-value player-hero-amount ${balance > 0n ? 'owe' : 'owed'}`} text={money(String(balance > 0n ? balance : -balance), currency)} /></> : <p className="status-pill">{player.state === 'seated' ? 'Not bought in' : 'Paid up'}</p>}<p className="player-hero-state">{player.state === 'seated' ? 'Seated' : player.state === 'playing' ? 'Playing' : 'Cashed out'}</p></div>
    <dl className={`player-summary${summaryWide ? ' summary-wide' : ''}`}><div><dt>Bought in</dt><dd><FitText className="money-value" text={money(player.bought_in_minor, currency)} /></dd></div><div><dt>Cashed out</dt><dd>{cashedOut ? <FitText className="money-value" text={money(player.cashed_out_minor, currency)} /> : <span className="ledger-dash"><span className="sr-only">Not cashed out </span>—</span>}</dd></div><div><dt>Net</dt><dd>{cashedOut ? <FitText className={`money-value tone-${result > 0n ? 'up' : result < 0n ? 'down' : 'even'}`} text={resultMoney(player.result_minor, currency)} /> : <span className="ledger-dash"><span className="sr-only">Not final </span>—</span>}</dd></div></dl>
    <dl className="player-time"><div><dt>Time played</dt><dd className="tabular">{player.duration_ms !== null && BigInt(player.duration_ms) > 0n && BigInt(player.duration_ms) < 60000n ? '< 1 min' : duration(player.duration_ms)}</dd></div></dl>
    {writable && secondary.length > 0 && <div className="action-grid">{secondary.map(choice => <button key={choice.key} type="button" className={choice.key === 'pay' && balance !== 0n ? `payment-action ${balance > 0n ? 'collect' : 'pay'}` : undefined} data-testid={choice.key === 'pay' ? 'player-payment-action' : undefined} onClick={choice.go}>{choice.label}</button>)}</div>}
    <Activity state={state!} onlyPlayer={playerId} />
    {writable && <RemovePlayer playerId={playerId} />}
    {writable && primary && <div className="sticky-action"><button type="button" className="primary wide" data-testid={primary.key === 'pay' ? 'player-payment-action' : undefined} onClick={primary.go}>{primary.label}</button></div>}
  </div>;
}
function RemovePlayer({ playerId }: { playerId: string }) {
  const { banker, state, pending, open, notify } = useClient();
  const player = state!.players.find(player => player.id === playerId)!;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null);
  useFormBusy(busy);
  useEffect(() => {
    if (!confirming) return;
    const reveal = () => panel.current?.scrollIntoView({ block: 'nearest' });
    panel.current?.focus({ preventScroll: true }); reveal();
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [confirming]);
  const path = `/api/sessions/${state!.session.id}/players/${playerId}/remove`;
  const voided = new Set(state!.entries.flatMap(entry => entry.voids_entry_id ? [entry.voids_entry_id] : []));
  const count = state!.entries.filter(entry => entry.player_id === playerId && !entry.voids_entry_id && !voided.has(entry.id)).length;
  if (pending.some(item => item.path === path)) return <p className="hint remove-pending">Removal not saved yet</p>;
  async function remove() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await enqueue({ banker_id: banker!.id, session_id: state!.session.id, path, body: { op_id: crypto.randomUUID() }, label: `Remove ${player.display_name}` });
      notify('Not saved yet'); open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not remove player'); setBusy(false); }
  }
  return confirming ? <section className="confirmation-panel" role="alertdialog" aria-label="Remove player" tabIndex={-1} ref={panel}><h3>Remove {player.display_name} from this game?</h3><p>{count ? `Their ${count} ${count === 1 ? 'entry' : 'entries'} will be deleted.` : 'They have no entries.'} Totals update right away.</p><ErrorText text={error} /><div className="confirm-actions"><button type="button" disabled={busy} onClick={() => setConfirming(false)}>Keep player</button><button type="button" className="danger" disabled={busy} onClick={() => { void remove(); }}>Confirm remove</button></div></section> : <button type="button" className="quiet-danger" onClick={() => setConfirming(true)}>Remove from game</button>;
}
export function RemovedPlayers({ state }: { state: SessionState }) {
  const { mutate, notify, online } = useClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  useFormBusy(busy !== null);
  const removed = state.removed_players ?? [];
  if (!removed.length) return null;
  async function restore(id: string, name: string) {
    if (busy) return;
    setBusy(id); setError('');
    const y = window.scrollY;
    try { await mutate(`/api/sessions/${state.session.id}/players/${id}/restore`, { op_id: crypto.randomUUID() }); notify(`Restored ${name}`, { playerId: id }, y); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not restore player'); }
    finally { setBusy(null); }
  }
  return <details className="recover-list" data-testid="removed-players" onToggle={event => { const details = event.currentTarget; if (details.open) requestAnimationFrame(() => (details.querySelector('button') ?? details).scrollIntoView({ block: 'center' })); }}><summary>Removed ({removed.length})</summary><ul>{removed.map(player => <li key={player.id}><span className="recover-name" title={player.display_name}>{player.display_name}</span>{state.session.status === 'open' && <button type="button" aria-label={`Restore ${player.display_name}`} disabled={busy !== null || !online} onClick={() => { void restore(player.id, player.display_name); }}>{busy === player.id ? 'Restoring…' : 'Restore'}</button>}</li>)}</ul><ErrorText text={error} /></details>;
}
function PaymentMethods({ label = 'Payment method', value, change }: { label?: string; value: PaymentMethod; change: (value: PaymentMethod) => void }) {
  return <fieldset className="payment-methods"><legend>{label}</legend><div className="method-pills">{(['cash', 'venmo', 'zelle'] as const).map(method => <button key={method} type="button" aria-pressed={value === method} onClick={() => change(method)}>{methodLabel(method)}</button>)}</div></fieldset>;
}
type MoneyDraft = { op_id: string; amount: string; paid_now: boolean; method: PaymentMethod; occurred_at: string; note: string; kind: EntryKind; __recovered_occurred_at?: string | null };
function usePrefilledTap(input: RefObject<HTMLInputElement | null>, initial: string, replace: (value: string) => void) {
  const stage = useRef<'fresh' | 'tapped' | 'edited'>(initial !== '' ? 'fresh' : 'edited');
  const latest = useRef({ initial, replace });
  latest.current = { initial, replace };
  useEffect(() => { stage.current = initial !== '' ? 'fresh' : 'edited'; }, [initial]);
  useEffect(() => {
    const before = (event: InputEvent) => {
      const element = input.current;
      if (!element || event.target !== element || stage.current === 'edited') return;
      const { initial, replace } = latest.current;
      stage.current = 'edited';
      if (element.value !== initial || !event.cancelable) return;
      const text = event.data ?? event.dataTransfer?.getData('text/plain') ?? '';
      const inserting = (event.inputType === 'insertText' || event.inputType === 'insertCompositionText' || event.inputType === 'insertReplacementText' || event.inputType === 'insertFromPaste' || event.inputType === 'insertFromDrop') && text !== '';
      const deleting = event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward';
      if (!inserting && !deleting) return;
      event.preventDefault();
      const next = inserting ? text : '';
      replace(next);
      requestAnimationFrame(() => { if (document.activeElement === element && element.value === next) element.setSelectionRange(next.length, next.length); });
    };
    const key = (event: globalThis.KeyboardEvent) => {
      const element = input.current;
      if (!element || event.target !== element || stage.current === 'edited') return;
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) { stage.current = 'edited'; return; }
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;
      stage.current = 'edited';
      if (element.value !== latest.current.initial) return;
      event.preventDefault();
      latest.current.replace('');
    };
    document.addEventListener('beforeinput', before, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('beforeinput', before, true); document.removeEventListener('keydown', key, true); };
  }, [input]);
  return {
    armed: () => stage.current !== 'edited',
    touch() { stage.current = 'edited'; },
    tap() {
      const element = input.current;
      if (!element || stage.current === 'edited') return;
      if (stage.current === 'tapped' || element.value !== latest.current.initial) { stage.current = 'edited'; return; }
      stage.current = 'tapped';
      requestAnimationFrame(() => { if (document.activeElement === element && element.value === latest.current.initial) element.setSelectionRange(0, element.value.length); });
    },
  };
}
function ClearAmount({ clear, disabled }: { clear: () => void; disabled?: boolean }) {
  return <button type="button" className="amount-clear" aria-label="Clear amount" title="Clear amount" data-testid="clear-amount" disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={clear}><svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M18 6 6 18M6 6l12 12" /></svg></button>;
}
export function MoneySheet({ title, playerId, kind: initialKind, initialAmount }: { title: string; playerId: string; kind: EntryKind; initialAmount?: string }) {
  const { banker, state, notify, open } = useClient();
  const currency = state!.session.currency;
  const player = state!.players.find(player => player.id === playerId)!;
  const { lastBuy, typicalBuy, lastBuyMethod, method: lastMethod } = moneyOptions(state!.entries, playerId);
  const key = draftKey(banker!.id, state!.session.id, initialKind, playerId);
  const balance = BigInt(state!.players.find(player => player.id === playerId)!.balance_minor);
  const suggestedKind = initialKind === 'payment_in' && balance < 0n ? 'payment_out' : initialKind;
  const remembered = initialKind === 'buy_in' && lastBuyMethod !== undefined && balance <= 0n;
  const initialDecimal = initialAmount !== undefined ? decimal(initialAmount, currency) : '';
  const defaultMethod = (remembered && lastBuyMethod) || lastMethod;
  const draft = useDraft<MoneyDraft>(key, { op_id: crypto.randomUUID(), amount: initialDecimal, paid_now: remembered, method: defaultMethod, occurred_at: '', note: '', kind: suggestedKind });
  const editedInSession = useRef(false);
  const updateDraft = (next: MoneyDraft) => { editedInSession.current = true; draft.update(next); };
  const [error, setError] = useState('');
  const [amountError, setAmountError] = useState('');
  const [timeError, setTimeError] = useState('');
  const [timeBoundsRevision, setTimeBoundsRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const amountInput = useRef<HTMLInputElement>(null);
  const amountId = useId();
  const prefilled = usePrefilledTap(amountInput, initialDecimal, value => { updateDraft({ ...draft.value, amount: value }); setAmountError(''); setError(''); });
  const cancelPanel = useRef<HTMLElement>(null);
  const [fields, setFields] = useState<HTMLDivElement | null>(null);
  const [below, setBelow] = useState(false);
  useLayoutEffect(() => {
    const element = fields;
    if (!element) { setBelow(false); return; }
    const check = () => setBelow(element.scrollTop + element.clientHeight < element.scrollHeight - 1);
    check();
    element.addEventListener('scroll', check, { passive: true });
    element.addEventListener('toggle', check, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    observer?.observe(element);
    return () => { element.removeEventListener('scroll', check); element.removeEventListener('toggle', check, true); observer?.disconnect(); };
  }, [fields]);
  useLayoutEffect(() => {
    const element = fields;
    if (element) setBelow(element.scrollTop + element.clientHeight < element.scrollHeight - 1);
  }, [fields, draft.value.kind, amountError, timeError, error, draft.error]);
  useEffect(() => {
    if (canceling) { cancelPanel.current?.focus(); return; }
    const input = amountInput.current;
    if (!input || !draft.ready) return;
    input.focus();
    if (prefilled.armed() && initialDecimal && input.value === initialDecimal) input.select();
  }, [canceling, initialDecimal, draft.ready]);
  useFormBusy(saving);
  const submitting = useRef(false);
  const payment = draft.value.kind === 'payment_in' || draft.value.kind === 'payment_out';
  const chip = draft.value.kind === 'buy_in' || draft.value.kind === 'cash_out';
  const stampTime = useMemo(() => defaultEntryInput(chip ? { started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now } : undefined), [chip, draft.ready]);
  const shownTime = draft.value.__recovered_occurred_at !== undefined ? localInputTime(draft.value.__recovered_occurred_at) : stampTime;
  const entryTime = useEntryTime(draft.value.occurred_at, shownTime, occurred_at => updateDraft({ ...draft.value, occurred_at }));
  const timeWindow = { started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now, chip };
  // Keep min/max attributes stable while editing so Chromium does not reset native datetime-local segments when the clock crosses a second boundary.
  const timeBounds = useMemo(() => entryTimeBounds(timeWindow), [chip, state!.session.started_at, state!.session.ended_at, draft.ready, timeBoundsRevision]);
  const timeDetails = useRef<HTMLDetailsElement>(null);
  useRevealError('money-time-error', timeError);
  const timeInput = useRef<HTMLInputElement>(null);
  let doubleAmount: string | undefined;
  try {
    const base = parseMoney(draft.value.amount || decimal(lastBuy ?? typicalBuy ?? '0', currency), currency);
    if (base > 0n && base * 2n <= MAX_MINOR) doubleAmount = String(base * 2n);
  } catch {}
  const shownQuick = [lastBuy, typicalBuy, doubleAmount];
  const presets = initialKind === 'buy_in' && currencyExponent(currency) === 2 ? ['2000', '5000', '10000'].filter(value => !shownQuick.includes(value)) : [];
  const presetRow = presets.length >= 2;
  const presetButtons = presets.map(value => <button key={value} type="button" className="quick-preset" disabled={!draft.ready} onClick={() => quick(value)}><span className="money-value">{money(value, currency).replace(/\.00$/, '')}</span></button>);
  let amountFeedback = '';
  if (draft.value.amount.trim()) {
    try {
      const amount = parseMoney(draft.value.amount, currency);
      let plain: bigint | null = null;
      try { plain = parseMoney(draft.value.amount.replace(/,/g, ''), currency); } catch {}
      if (plain !== amount) amountFeedback = `Will record ${money(String(amount), currency)}`;
    } catch {}
  }
  let committed: bigint | null = null;
  try {
    if (draft.value.amount.trim()) {
      const parsed = parseMoney(draft.value.amount, currency);
      if (parsed > 0n || (parsed === 0n && draft.value.kind === 'cash_out')) committed = parsed;
    }
  } catch {}
  const who = player.display_name;
  const shown = committed === null ? '' : `${money(String(committed), currency)} `;
  const paidText = draft.value.paid_now ? methodLabel(draft.value.method) : 'Unpaid';
  const buyWord = player.state === 'playing' ? 'rebuy' : 'buy-in';
  const kindWord = draft.value.kind === 'buy_in' ? buyWord : draft.value.kind === 'cash_out' ? 'cash-out' : draft.value.kind === 'expense' ? 'expense' : 'payment';
  const [labelStart, labelEnd] = committed === null ? [`Enter ${kindWord} amount · `, '']
    : draft.value.kind === 'buy_in' ? [`Record ${shown}${buyWord} · `, ` · ${paidText}`]
    : draft.value.kind === 'cash_out' ? [`Record ${shown}cash-out · `, ` · ${committed === 0n ? 'No chips' : paidText}`]
    : draft.value.kind === 'payment_in' ? [`Collect ${shown}from `, ` · ${methodLabel(draft.value.method)}`]
    : draft.value.kind === 'payment_out' ? [`Pay ${shown}to `, ` · ${methodLabel(draft.value.method)}`]
    : [`Record ${shown}expense · `, ''];
  const shortWho = who.length > 30 ? `${who.slice(0, 24).trimEnd()}…` : who;
  function quick(value: string) { prefilled.touch(); updateDraft({ ...draft.value, amount: decimal(value, currency) }); setAmountError(''); }
  function clearAmount() { prefilled.touch(); updateDraft({ ...draft.value, amount: '' }); setAmountError(''); setError(''); amountInput.current?.focus(); }
  const hasEdit = draft.value.amount.trim() !== initialDecimal || draft.value.note.trim() !== '' || Boolean(draft.value.occurred_at) || (chip && draft.value.paid_now !== remembered) || ((payment || (chip && draft.value.paid_now)) && draft.value.method !== defaultMethod) || (payment && draft.value.kind !== suggestedKind);
  function cancel() {
    if (saving) return;
    if (hasEdit) { setDiscardError(''); setCanceling(true); }
    else if (editedInSession.current) void discard();
    else open(null);
  }
  async function keep() {
    if (saving || submitting.current || !draft.ready) return;
    submitting.current = true; setSaving(true); setError('');
    try { await draft.keep(); open(null); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not keep the draft'); submitting.current = false; setSaving(false); }
  }
  async function discard() {
    if (saving) return;
    setSaving(true); setError(''); setDiscardError('');
    try { await draft.clear(); open(null); }
    catch (problem) { const message = problem instanceof Error && problem.message ? problem.message : 'Could not discard the draft'; setError(message); setDiscardError(message); setSaving(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (submitting.current || !draft.ready) return;
    const timeProblem = validateEntryTime(draft.value.occurred_at, timeWindow);
    setTimeError(timeProblem);
    let amount: bigint;
    try {
      amount = parseMoney(draft.value.amount, currency);
      if (amount === 0n && draft.value.kind !== 'cash_out') throw new Error('Enter an amount above zero');
    } catch (problem) { setAmountError(problem instanceof Error ? problem.message : 'Enter an exact amount'); amountInput.current?.focus(); return; }
    if (timeProblem) { if (timeDetails.current) timeDetails.current.open = true; timeInput.current?.focus({ preventScroll: true }); revealField('money-time-error'); return; }
    submitting.current = true; setSaving(true); setError(''); setAmountError('');
    try {
      const body: Record<string, unknown> = { op_id: draft.value.op_id, player_id: playerId, kind: draft.value.kind, amount_minor: String(amount) };
      if (chip) body.paid_now = draft.value.paid_now;
      if (payment || (chip && draft.value.paid_now && amount > 0n)) body.method = draft.value.method;
      if (draft.value.note) body.note = draft.value.note;
      body.occurred_at = draft.value.occurred_at ? new Date(draft.value.occurred_at).toISOString() : draft.value.__recovered_occurred_at !== undefined ? draft.value.__recovered_occurred_at : submittedAt(chip ? { started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now } : undefined);
      await draft.queue({ banker_id: banker!.id, session_id: state!.session.id, path: `/api/sessions/${state!.session.id}/entries`, body, label: `${entryLabels[draft.value.kind]} · ${money(String(amount), currency)}`, draft_key: key });
      notify('Not saved yet'); open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not save entry'); submitting.current = false; setSaving(false); }
  }
  return <Sheet title={title} leadingClose closeLabel="Cancel" className="money-sheet" hideClose={canceling} close={canceling ? () => setCanceling(false) : cancel}>{canceling ? <section className="cancel-draft" role="alertdialog" aria-label="Keep or discard this draft" tabIndex={-1} ref={cancelPanel}><div className="cancel-draft-card"><div className="cancel-draft-who"><PlayerAvatar name={player.display_name} size="sm" /><p className="cancel-draft-player" data-testid="cancel-draft-player">{player.display_name}</p></div><h3>Discard unsaved changes?</h3><p>Nothing from this form has been saved to the ledger yet.</p></div><div className="cancel-draft-actions"><button type="button" className="primary wide" onClick={() => { setDiscardError(''); setCanceling(false); }}>Keep editing</button><button type="button" className="wide" disabled={saving || !draft.ready} onClick={() => { setDiscardError(''); void keep(); }}>Keep draft and close</button><button type="button" className="danger wide" onClick={() => { void discard(); }}>Discard draft</button></div>{discardError && <p className="error cancel-draft-error" role="alert" data-testid="cancel-draft-error"><strong>Draft not discarded.</strong> {discardError}</p>}<ErrorText text={draft.error && draft.error !== discardError ? draft.error : discardError ? '' : error} /></section> : <form className="money-form" noValidate onSubmit={submit}><div className="money-fields" ref={setFields}><div className="money-who"><PlayerAvatar name={player.display_name} /><p className="money-player" data-testid="money-player">{player.display_name}</p></div><div className="amount-field"><label htmlFor={amountId}>Amount <span className="field-currency">({currency})</span></label><div className="amount-input-wrap"><input id={amountId} aria-label="Amount" aria-invalid={!!amountError} aria-describedby={amountError ? 'money-amount-error' : amountFeedback ? 'money-amount-preview' : undefined} ref={amountInput} data-testid="money-amount" inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder={amountPlaceholder(currency)} value={draft.value.amount} onClick={prefilled.tap} onChange={event => { prefilled.touch(); updateDraft({ ...draft.value, amount: event.target.value }); setAmountError(''); setError(''); }} disabled={!draft.ready} required />{draft.ready && draft.value.amount !== '' && <ClearAmount clear={clearAmount} disabled={saving} />}</div></div>{amountError && <p id="money-amount-error" className="error field-error money-amount-error" role="alert">{amountError}</p>}{amountFeedback && !amountError && <p id="money-amount-preview" className="hint amount-preview" role="status">{amountFeedback}</p>}
    {(initialKind === 'buy_in' && (lastBuy || typicalBuy || doubleAmount || presets.length > 0) || initialKind === 'cash_out') && <div className="quick-amounts" aria-label="Quick amounts"><div className="quick-row">{initialKind === 'buy_in' && lastBuy && <button type="button" disabled={!draft.ready} onClick={() => quick(lastBuy)}>Last <span className="money-value">{money(lastBuy, currency)}</span></button>}{initialKind === 'buy_in' && typicalBuy && typicalBuy !== lastBuy && <button type="button" disabled={!draft.ready} onClick={() => quick(typicalBuy)}>Typical <span className="money-value">{money(typicalBuy, currency)}</span></button>}{initialKind === 'buy_in' && doubleAmount && <button type="button" disabled={!draft.ready} onClick={() => quick(doubleAmount!)}>×2 <span className="money-value">{money(doubleAmount, currency)}</span></button>}{!presetRow && presetButtons}{initialKind === 'cash_out' && <button type="button" disabled={!draft.ready} onClick={() => quick('0')}>No chips left · <span className="money-value">{money('0', currency)}</span></button>}</div>{presetRow && <div className="quick-row quick-presets">{presetButtons}</div>}</div>}
    {chip && <fieldset className="payment-methods payment-choice" aria-label="Payment method"><legend>{draft.value.kind === 'buy_in' ? 'Received from player' : 'Paid to player'}</legend><div className="payment-choice-grid"><div className="paid-toggle"><button type="button" className="paid-on" aria-pressed={draft.value.paid_now} onClick={() => updateDraft({ ...draft.value, paid_now: true })}>Paid</button><button type="button" aria-pressed={!draft.value.paid_now} onClick={() => updateDraft({ ...draft.value, paid_now: false })}>Unpaid</button></div><div className={`method-pills${draft.value.paid_now ? '' : ' is-unpaid'}`}>{(['cash', 'venmo', 'zelle'] as const).map(method => <button key={method} type="button" aria-pressed={draft.value.paid_now && draft.value.method === method} onClick={() => updateDraft({ ...draft.value, paid_now: true, method })}>{methodLabel(method)}</button>)}</div></div>{remembered && draft.value.kind === 'buy_in' && draft.value.paid_now && draft.value.method === lastBuyMethod && <p className="payment-default" data-testid="payment-default">{methodLabel(lastBuyMethod)}, same as their last buy-in</p>}</fieldset>}
    {payment && <><fieldset className="payment-methods payment-directions" aria-label="Payment direction"><legend>Payment direction</legend><div className="paid-toggle"><button type="button" aria-pressed={draft.value.kind === 'payment_in'} onClick={() => updateDraft({ ...draft.value, kind: 'payment_in' })}>Player pays bank</button><button type="button" aria-pressed={draft.value.kind === 'payment_out'} onClick={() => updateDraft({ ...draft.value, kind: 'payment_out' })}>Bank pays player</button></div></fieldset><PaymentMethods value={draft.value.method} change={method => updateDraft({ ...draft.value, method })} /></>}
    {initialKind === 'cash_out' && <><p className="hint amount-guidance">Enter the actual chips returned. Unpaid means you will pay later.</p><button type="button" className="wide photo-entry" data-testid="photo-cashout-open" disabled={!draft.ready} onClick={() => open({ kind: 'photo_cash_out', player: playerId })}>Count chips from photo</button></>}
    {initialKind === 'expense' && <label>Expense detail<input placeholder="Tip or meal" value={draft.value.note} onChange={event => updateDraft({ ...draft.value, note: event.target.value })} /></label>}
    <details ref={timeDetails} onToggle={event => { if (event.currentTarget.open) setTimeBoundsRevision(value => value + 1); }}><summary>Record an earlier time or note</summary><label>Entry time<input ref={timeInput} type="datetime-local" step="1" data-testid="money-time" {...timeBounds} aria-invalid={!!timeError} aria-describedby={timeError ? 'money-time-error' : undefined} value={entryTime.value} onChange={event => { entryTime.onChange(event); setTimeError(validateEntryTime(event.target.value, timeWindow)); }} /></label>{timeError && <p id="money-time-error" className="error field-error" data-testid="money-time-error" role="alert">{timeError}</p>}{draft.value.__recovered_occurred_at !== undefined && <p className="hint">{draft.value.__recovered_occurred_at === null ? 'The original entry time is unknown. It stays unknown unless you enter a time.' : 'The original entry time is kept unless you enter another time.'}</p>}{initialKind !== 'expense' && <label>Note<input value={draft.value.note} onChange={event => updateDraft({ ...draft.value, note: event.target.value })} /></label>}</details></div><footer className={`money-actions${below ? ' content-below' : ''}`}><ErrorText text={draft.error || error} /><button className={`primary wide money-submit${committed === null && !saving ? ' is-empty' : ''}${timeError ? ' is-blocked' : ''}`} data-testid="money-submit" aria-describedby={timeError ? 'money-time-error' : undefined} disabled={saving || !draft.ready}>{saving ? 'Saving…' : <><span className="submit-part">{labelStart}</span><span className="submit-name">{labelEnd ? `${shortWho} ` : shortWho}</span>{labelEnd && <span className="submit-part">{labelEnd.trimStart()}</span>}</>}</button></footer></form>}</Sheet>;
}
export function AddPlayerSheet() {
  const { banker, state, open, client } = useClient();
  const api = client!.api;
  const savedSearch = useDraft(draftKey(banker!.id, state!.session.id, 'add-player'), { op_id: crypto.randomUUID(), search: '' });
  const search = savedSearch.value.search;
  const settledSearch = useDebouncedSearch(search);
  const [loadedSearch, setLoadedSearch] = useState<string | null>(null);
  const searching = loadedSearch !== search;
  const setSearch = (search: string) => savedSearch.update({ ...savedSearch.value, search });
  const [players, setPlayers] = useState<RosterPlayer[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  useEffect(() => { let active = true; void api<{ players: RosterPlayer[] }>(`/api/players?q=${encodeURIComponent(settledSearch)}&minimal=1`).then(result => { if (active) { setPlayers(result.players); setLoadedSearch(settledSearch); } }).catch(error => { if (active) setError(error.message); }); return () => { active = false; }; }, [settledSearch]);
  async function add(body: Record<string, unknown>) {
    if (busy) return; setBusy(true); setError('');
    try { await savedSearch.submit(`/api/sessions/${state!.session.id}/players`, { op_id: savedSearch.value.op_id, ...body }, 'POST'); open(null); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not add player'); setBusy(false); }
  }
  const exact = !searching && players.some(player => player.display_name.trim().toLowerCase() === search.trim().toLowerCase());
  const [confirmed, setConfirmed] = useState(false);
  if (!savedSearch.ready) return savedSearch.error ? <ErrorText text={savedSearch.error} /> : <p>Restoring draft…</p>;
  if (savedSearch.submitted) return <DraftRecovery pending={busy} notice={savedSearch.error} recover={() => savedSearch.reconcile()} recovered={() => open(null)} />;
  return <><label className="picker-search">Search players<input value={search} onChange={event => { setSearch(event.target.value); setConfirmed(false); }} placeholder="Name" /></label><p className="hint">Choose an existing player to keep their history together.</p>{searching && <p role="status">Searching players…</p>}<ul className="choice-list">{[...players].sort((left, right) => Number(state!.players.some(seated => seated.id === left.id)) - Number(state!.players.some(seated => seated.id === right.id))).map(player => { const seated = state!.players.some(seated => seated.id === player.id), removed = (state!.removed_players ?? []).some(removed => removed.id === player.id); return <li key={player.id}><button aria-label={`${player.display_name}${seated ? ', In game' : removed ? ' · Removed from this game' : ''}`} disabled={busy || searching || seated || removed} onClick={() => { void add({ player_id: player.id }); }}><PlayerAvatar name={player.display_name} checked={seated} size="sm" /><span className="choice-name">{player.display_name}{removed && !seated ? ' · Removed from this game' : ''}</span>{seated && <span className="in-game">In game</span>}</button></li>; })}</ul>{search.trim() && <>{exact && <><p className="warning">An exact name match already exists. Add the existing player unless this is a different person.</p><label className="check"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />This is a different person</label></>}<button className="primary wide" disabled={busy || searching || (exact && !confirmed)} onClick={() => { void add({ new_player_name: search.trim() }); }}>Add '{search.trim()}' as new</button></>}<ErrorText text={savedSearch.error || error} /></>;
}
export function CorrectionSheet({ entryId }: { entryId: string }) {
  const { banker, state, open, notify } = useClient();
  const entry = state!.entries.find(row => row.id === entryId)!;
  const player = state!.players.find(row => row.id === entry.player_id);
  const currency = state!.session.currency;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deletePanel = useRef<HTMLElement>(null);
  useEffect(() => { if (confirmingDelete) deletePanel.current?.focus(); }, [confirmingDelete]);
  const key = draftKey(banker!.id, state!.session.id, 'correction', entryId);
  const originalTime = localInputTime(entry.occurred_at);
  const draft = useDraft(key, { op_id: crypto.randomUUID(), amount: decimal(entry.amount_minor, currency), method: entry.method ?? 'cash', time: originalTime, original_time: originalTime });
  const { amount, method, time } = draft.value;
  const setAmount = (amount: string) => draft.update({ ...draft.value, amount });
  const setMethod = (method: PaymentMethod) => draft.update({ ...draft.value, method });
  const setTime = (time: string) => draft.update({ ...draft.value, time });
  const [error, setError] = useState('');
  const [amountError, setAmountError] = useState('');
  const amountInput = useRef<HTMLInputElement>(null);
  const amountId = useId();
  const prefilled = usePrefilledTap(amountInput, decimal(entry.amount_minor, currency), value => { setAmount(value); setAmountError(''); });
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  const payment = entry.kind === 'payment_in' || entry.kind === 'payment_out';
  const timeWindow = { started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now, chip: entry.kind === 'buy_in' || entry.kind === 'cash_out' };
  const timeBounds = useMemo(() => entryTimeBounds(timeWindow), [timeWindow.chip, state!.session.started_at, state!.session.ended_at, draft.ready]);
  const [timeError, setTimeError] = useState('');
  const timeInput = useRef<HTMLInputElement>(null);
  useRevealError('correction-time-error', timeError);
  const checkTime = (value: string) => value && value !== (draft.value.original_time ?? originalTime) ? validateEntryTime(value, timeWindow) : '';
  const name = player?.display_name ?? 'Player';
  const shown = money(entry.amount_minor, currency);
  async function save() {
    if (busy) return;
    const timeProblem = checkTime(time);
    setTimeError(timeProblem);
    let parsed: bigint;
    try {
      parsed = parseMoney(amount, currency);
      if (parsed === 0n && entry.kind !== 'cash_out') throw new Error('Enter an amount above zero');
    } catch (problem) { setAmountError(problem instanceof Error ? problem.message : 'Enter an exact amount'); amountInput.current?.focus(); return; }
    if (timeProblem) { timeInput.current?.focus({ preventScroll: true }); revealField('correction-time-error'); return; }
    setBusy(true); setError(''); setAmountError('');
    try {
      const body: Record<string, unknown> = { op_id: draft.value.op_id, replacement_amount_minor: String(parsed) };
      if (payment) body.replacement_method = method;
      if (time && time !== (draft.value.original_time ?? originalTime)) body.replacement_occurred_at = new Date(time).toISOString();
      await draft.submit(`/api/sessions/${state!.session.id}/entries/${entryId}/void`, body, 'POST'); open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not correct entry'); setBusy(false); }
  }
  async function remove() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await draft.queue({ banker_id: banker!.id, session_id: state!.session.id, path: `/api/sessions/${state!.session.id}/entries/${entryId}/void`, body: { op_id: draft.value.op_id }, label: `Delete ${entryNouns[entry.kind]} · ${name} · ${shown}`, draft_key: key });
      notify('Not saved yet'); open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not delete entry'); setBusy(false); }
  }
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  return <form className="sheet-form" noValidate onSubmit={event => { event.preventDefault(); if (!confirmingDelete) void save(); }}><div className="form-body"><EntrySummary kind={entryLabels[entry.kind]} name={name} shown={shown} method={entry.method ? methodLabel(entry.method) : null} />{confirmingDelete ? <section className="confirmation-panel" role="alertdialog" aria-label="Delete entry" tabIndex={-1} ref={deletePanel}><h3>Delete {name}'s <span className="money-value">{shown}</span> {entryNouns[entry.kind]}?</h3><p>Totals update right away.</p></section> : <><p className="hint">The original stays in the ledger, marked Voided, with a replacement alongside it.</p><div className="amount-field"><label htmlFor={amountId}>Replacement amount</label><div className="amount-input-wrap"><input id={amountId} ref={amountInput} className="amount-input" inputMode="decimal" aria-invalid={!!amountError} aria-describedby={amountError ? 'replacement-amount-error' : undefined} value={amount} onClick={prefilled.tap} onChange={event => { prefilled.touch(); setAmount(event.target.value); setAmountError(''); }} required />{amount !== '' && <ClearAmount clear={() => { prefilled.touch(); setAmount(''); setAmountError(''); setError(''); amountInput.current?.focus(); }} disabled={busy} />}</div></div>{amountError && <p id="replacement-amount-error" className="error field-error" role="alert">{amountError}</p>}{payment && <PaymentMethods label="Replacement method" value={method} change={setMethod} />}<label>Entry time<input ref={timeInput} type="datetime-local" step="1" data-testid="correction-time" {...timeBounds} aria-invalid={!!timeError} aria-describedby={timeError ? 'correction-time-error' : undefined} value={time} onChange={event => { setTime(event.target.value); setTimeError(checkTime(event.target.value)); }} /></label>{timeError && <p id="correction-time-error" className="error field-error" data-testid="correction-time-error" role="alert">{timeError}</p>}</>}</div><footer className="form-actions"><ErrorText text={draft.error || error} />{confirmingDelete ? <div className="confirm-actions"><button key="keep-entry" type="button" disabled={busy} onClick={event => { event.preventDefault(); setConfirmingDelete(false); }}>Keep entry</button><button key="confirm-delete" className="danger" type="button" disabled={busy} onClick={event => { event.preventDefault(); void remove(); }}>Confirm delete</button></div> : <><button key="save-correction" type="submit" className={`primary wide${timeError ? ' is-blocked' : ''}`} aria-describedby={timeError ? 'correction-time-error' : undefined} disabled={busy}>Save correction</button><button key="request-delete" className="quiet-danger" type="button" disabled={busy} onClick={event => { event.preventDefault(); setConfirmingDelete(true); }}>Delete entry</button></>}</footer></form>;
}
export function RestoreEntrySheet({ entryId }: { entryId: string }) {
  const { state, mutate, open, notify, online } = useClient();
  const entry = state!.entries.find(row => row.id === entryId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useFormBusy(busy);
  if (!entry) return <p>This entry is no longer available.</p>;
  const name = state!.players.find(row => row.id === entry.player_id)?.display_name ?? 'Player';
  const shown = money(entry.amount_minor, state!.session.currency);
  const deletion = state!.entries.find(row => row.voids_entry_id === entry.id);
  async function restore() {
    if (busy) return;
    setBusy(true); setError('');
    const y = window.scrollY;
    try { await mutate(`/api/sessions/${state!.session.id}/entries/${entryId}/restore`, { op_id: crypto.randomUUID() }); notify(`Restored ${entryNouns[entry!.kind]} · ${name} · ${shown}`, { playerId: entry!.player_id, entryId }, y); open(null); }
    catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not restore entry'); setBusy(false); }
  }
  return <><EntrySummary kind={entryLabels[entry.kind]} name={name} shown={shown} method={entry.method ? methodLabel(entry.method) : null} tag="Deleted" /><p className="hint">Deleted{deletion ? ` at ${new Date(deletion.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}. It doesn’t count toward totals.</p><ErrorText text={error} /><div className="sticky-action">{!online && <p>Reconnect to restore.</p>}<button className="primary wide" disabled={busy || !online} onClick={() => { void restore(); }}>{busy ? 'Restoring…' : 'Restore entry'}</button></div></>;
}
function EntrySummary({ kind, name, shown, method, tag }: { kind: string; name: string; shown: string; method: string | null; tag?: string }) {
  return <div className="correction-summary"><PlayerAvatar name={name} size="sm" /><p className="correction-summary-text"><span className="correction-title">{kind} · {name}</span>{(method || tag) && <span className="correction-meta">{method}{tag && <span className="entry-tag tag-deleted">{tag}</span>}</span>}</p><strong className="money-value correction-amount">{shown}</strong></div>;
}
