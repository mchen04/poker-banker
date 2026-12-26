import { defaultEntryInput, entryTimeBounds, localInputTime, submittedAt, validateEntryTime } from '../clock';
import { SavedSeats, playerLabels } from './Seats';
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { EntryKind, LedgerEntry, PaymentMethod, PlayerState, SessionState } from '../../domain/session';
import { MAX_MINOR, currencyExponent, parseMoney } from '../../domain/money';
import { moneyOptions } from '../money-options';
import { SessionOverview } from './SessionOverview';
import { draftKey, enqueue } from '../data';
import { amountPlaceholder, decimal, duration, entryLabels, entryNouns, DraftRecovery, ErrorText, methodLabel, money, resultCurrencyDecimal, resultMoney, resultNumber, revealField, Sheet, type SheetState, useClient, useClientActions, useClientOnline, useClientPendingVoids, useDraft, useEntryTime, useFormBusy, useRevealError } from './common';
import { clearDirectOpId, DestructiveBlocked, DestructiveConfirm, directFailureMessage, directOpId, entryDeleteBalanceAfter, RecoveryDisclosure } from './Destructive';
import { Amount, CameraIcon, ChevronRightIcon, EmptyState, FieldGroup, FitText, FlatList, FlatRow, PlayerAvatar, ReadingField, StatusText } from './ui';
import { PaymentChoice, PaymentDirection, PaymentMethods } from './PaymentChoice';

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
let measureCanvas: CanvasRenderingContext2D | null | undefined;
function textMeasureContext() {
  if (measureCanvas === undefined) measureCanvas = document.createElement('canvas').getContext('2d');
  return measureCanvas;
}

const displayModes: readonly DisplayMode[] = ['total', 'hourly', 'blinds'];
function readDisplayMode(bankerId?: string): DisplayMode {
  if (!bankerId) return 'total';
  try {
    const saved = localStorage.getItem(`pb-display-${bankerId}`);
    return displayModes.includes(saved as DisplayMode) ? saved as DisplayMode : 'total';
  } catch { return 'total'; }
}

const digitShape = (text: string) => text.replace(/\d/g, '0');

type PlayerCardProps = {
  id: string;
  name: string;
  status: PlayerState['state'];
  boughtIn: string;
  cashedOut: string;
  balance: string;
  resultLabel: string;
  lastBuy: string | undefined;
  returned: boolean;
  currency: string;
  mode: DisplayMode;
  actions: boolean;
  viewer: boolean;
  amountBelow: boolean;
  actionsBelow: boolean;
  ledgerFull: boolean;
  textHeight: number;
  onOpen: (sheet: SheetState) => void;
};

const PlayerCard = memo(function PlayerCard({
  id,
  name,
  status,
  boughtIn,
  cashedOut,
  balance: balanceMinor,
  resultLabel,
  lastBuy,
  returned,
  currency,
  mode,
  actions,
  viewer,
  amountBelow,
  actionsBelow,
  ledgerFull,
  textHeight,
  onOpen,
}: PlayerCardProps) {
  const balance = BigInt(balanceMinor);
  const isCashedOut = status === 'cashed_out';
  const fallback = `${amountBelow ? ' amount-below' : ''}${actionsBelow ? ' actions-below' : ''}`;
  const refit = `${textHeight}${fallback}${ledgerFull ? ' full' : ''}`;
  const balanceLabel = balance === 0n ? 'Paid up' : balance > 0n ? `Owes bank ${money(balanceMinor, currency)}` : `Bank owes ${money(String(-balance), currency)}`;
  const content = <>
    <span className="player-name">
      <strong title={name}>{name}</strong>
      <span className="player-state">
        <span className="player-status" data-testid={!isCashedOut ? `result-${id}` : undefined}>
          {status === 'seated' ? 'Not bought in' : status === 'playing' ? 'Playing' : 'Cashed out'}
        </span>
        {balance !== 0n ? <FitText className={`player-balance ${balance > 0n ? 'owe' : 'owed'}`} text={balanceLabel} refit={refit} />
          : status !== 'seated' && <StatusText>Paid up</StatusText>}
      </span>
    </span>
    <span className="ledger-cell ledger-in">{status !== 'seated' && <><span className="sr-only">Bought in </span><span className="money-value">{money(boughtIn, currency)}</span></>}</span>
    <span className="ledger-cell ledger-out">{returned && <><span className="sr-only">Cashed out </span><span className="money-value">{money(cashedOut, currency)}</span></>}</span>
    <span className="player-detail">
      {isCashedOut ? <span className="player-position-wrap">
        {mode === 'total' && <span className="position-label">Net </span>}
        <FitText className="money-value player-position" testId={`result-${id}`} text={resultLabel} refit={refit} />
      </span> : status === 'playing' && <span className="player-position-wrap bought">
        <span className="position-label" aria-hidden="true">In </span><span className="sr-only">Bought </span>
        <FitText className="money-value player-position" text={money(boughtIn, currency)} refit={refit} />
      </span>}
    </span>
  </>;
  const controls = actions && <div className="player-actions flat-row-actions">
    {status === 'seated' ? <button data-testid={`buy-in-${id}`} aria-label={`Buy-in for ${name}`} onClick={() => onOpen({ kind: 'money', player: id })}>Buy-in</button>
      : status === 'playing' ? <>
        <button data-testid={`cash-out-${id}`} aria-label={`Cash out ${name}`} onClick={() => onOpen({ kind: 'cash_out', player: id })}>Cash out</button>
        {lastBuy && <button data-testid={`repeat-buy-in-${id}`} aria-label={`Repeat last buy-in for ${name}`} title={`Rebuy ${money(lastBuy, currency)}`} onClick={() => onOpen({ kind: 'money', player: id, amount: lastBuy })}>Rebuy</button>}
      </> : balance !== 0n ? <button data-testid={`settle-${id}`} aria-label={`Settle ${name}`} onClick={() => onOpen({ kind: balance < 0n ? 'payment_out' : 'payment_in', player: id, amount: String(balance < 0n ? -balance : balance) })}>Settle</button>
      : <button aria-label={`Re-enter ${name}`} onClick={() => onOpen({ kind: 'money', player: id })}>Re-enter</button>}
  </div>;
  return viewer
    ? <div className={`player-card${fallback}`} data-player={id}><div data-testid={`player-${id}`} className="player-row">{content}</div></div>
    : <div className={`player-card${fallback}`} data-player={id}><button data-testid={`player-${id}`} className="player-row" onClick={() => onOpen({ kind: 'player', player: id })}>{content}</button>{controls}</div>;
});

export const SessionView = memo(function SessionView({ state, viewer = false, tableVisible = true }: { state: SessionState; viewer?: boolean; tableVisible?: boolean }) {
  const { banker, open } = useClientActions();
  const displayBanker = viewer ? undefined : banker?.id;
  const [mode, setMode] = useState<DisplayMode>(() => readDisplayMode(displayBanker));
  useEffect(() => { setMode(readDisplayMode(displayBanker)); }, [displayBanker]);
  const settings = state.session;
  const currency = settings.currency;
  const label = useMemo(() => playerLabels(state.players), [state.players]);
  // Re-entry hides the final result, not an earlier cash-out. Its amount can be zero.
  const returned = useMemo(() => {
    const mark = entryMarks(state.entries);
    return new Set(state.entries.filter(entry => entry.kind === 'cash_out' && mark(entry) === 'live').map(entry => entry.player_id));
  }, [state.entries]);
  const hasResults = state.players.some(player => player.state === 'cashed_out');
  const readyToClose = !viewer && settings.status === 'open' && hasResults && !state.players.some(player => player.state === 'playing');
  const unsettled = state.players.filter(player => BigInt(player.balance_minor) !== 0n).length;
  const actions = !viewer && settings.status === 'open';
  const playersRef = useRef<HTMLElement>(null);
  const modesRef = useRef<HTMLDivElement>(null);
  const [crowded, setCrowded] = useState('');
  const [stacked, setStacked] = useState('');
  const [ledgerFull, setLedgerFull] = useState(false);
  const [textHeight, setTextHeight] = useState(0);
  const crowdedSet = useMemo(() => new Set(crowded ? crowded.split(' ') : []), [crowded]);
  const actionsBelow = Boolean(stacked);
  const playerRows = useMemo(() => state.players.map(player => {
    const { lastBuy } = moneyOptions(state.entries, player.id);
    const name = label(player);
    const resultLabel = player.state === 'cashed_out' ? resultText(player, currency, mode) : '';
    const hasReturned = returned.has(player.id);
    const actionKind = !actions ? ''
      : player.state === 'seated' ? 'b'
        : player.state === 'playing' ? (lastBuy ? 'cr' : 'c')
          : BigInt(player.balance_minor) !== 0n ? 's' : 'r';
    // Tabular digits keep same-length amounts at identical width, so only digit-count, sign, name or button changes need re-measurement.
    const posShape = player.state === 'cashed_out'
      ? digitShape(resultLabel)
      : player.state === 'playing' ? digitShape(money(player.bought_in_minor, currency)) : '';
    const inShape = player.state !== 'seated' ? digitShape(money(player.bought_in_minor, currency)) : '';
    const outShape = hasReturned ? digitShape(money(player.cashed_out_minor, currency)) : '';
    const sig = `${player.id}:${name}:${player.state}:${actionKind}:${posShape}:${inShape}:${outShape}`;
    return { player, name, lastBuy, resultLabel, returned: hasReturned, sig };
  }), [state.players, state.entries, label, currency, mode, returned, actions]);
  const layoutSignature = playerRows.map(row => row.sig).join('|');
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
    // Text zoom can change the shared action width without resizing the viewport.
    let lastWidth = -1, lastHeight = -1;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      let changed = false;
      for (const { target, contentRect } of entries) {
        if (target === section && contentRect.width !== lastWidth) { lastWidth = contentRect.width; changed = true; }
        if (target !== section && contentRect.height !== lastHeight) {
          lastHeight = contentRect.height; setTextHeight(lastHeight); changed = true;
        }
      }
      if (changed && section.clientWidth) measure();
    });
    observer?.observe(section);
    const status = section.querySelector('.player-status');
    if (status) observer?.observe(status);
    return () => observer?.disconnect();
  }, [layoutSignature, mode, actions, viewer, currency]);
  useEffect(() => { if (hasResults) return; const active = document.activeElement; if (!(active instanceof HTMLElement) || !modesRef.current?.contains(active)) return; const target = document.querySelector<HTMLElement>('.section-heading .text-button'); if (target) target.focus(); else active.blur(); }, [hasResults]);
  function display(next: DisplayMode) {
    setMode(next);
    if (displayBanker) { try { localStorage.setItem(`pb-display-${displayBanker}`, next); } catch {} }
  }
  return <div className="session-board">
    <SessionOverview state={state} viewer={viewer} />
    <div className="session-table">{readyToClose && <button type="button" className="ready-to-close" data-testid="ready-to-close" onClick={() => open({ kind: 'close' })}><span>Everyone has cashed out · Close session{unsettled > 0 ? ` · ${unsettled} unsettled` : ''}</span><ChevronRightIcon /></button>}
      {!state.players.length ? viewer ? <EmptyState title="Waiting for players">Players appear when the banker seats them.</EmptyState>
        : !actions ? <EmptyState title="No players in this game">Reopen to make changes.</EmptyState>
        : tableVisible && <SavedSeats key={settings.id} /> : <>
      <div className="section-heading reading-heading"><h2>Players <span className="count">{state.players.length}</span></h2>{actions && <button className="text-button" onClick={() => open({ kind: 'add' })}>Add player</button>}<div ref={modesRef} className={`display-modes${hasResults ? '' : ' is-inactive'}`} role="group" aria-label="Result display" aria-hidden={!hasResults}><button tabIndex={hasResults ? 0 : -1} aria-pressed={mode === 'total'} onClick={() => display('total')}>Total</button><button tabIndex={hasResults ? 0 : -1} aria-pressed={mode === 'hourly'} onClick={() => display('hourly')}>Per hour</button><button tabIndex={hasResults ? 0 : -1} aria-pressed={mode === 'blinds'} onClick={() => display('blinds')}>BB</button></div></div>
      <section ref={playersRef} className={`players${actions ? ' with-actions' : ''}${ledgerFull ? ' ledger-full' : ''}`} aria-label="Session players"><div className="ledger-head" aria-hidden="true"><span>Player</span><span>Bought in</span><span>Cashed out</span><span>{mode === 'hourly' ? 'Per hour' : mode === 'blinds' ? 'BB' : 'Net'}</span>{actions && <span />}</div>{playerRows.map(({ player, name, lastBuy, resultLabel, returned: hasReturned }) => (
        <PlayerCard
          key={player.id}
          id={player.id}
          name={name}
          status={player.state}
          boughtIn={player.bought_in_minor}
          cashedOut={player.cashed_out_minor}
          balance={player.balance_minor}
          resultLabel={resultLabel}
          lastBuy={lastBuy}
          returned={hasReturned}
          currency={currency}
          mode={mode}
          actions={actions}
          viewer={viewer}
          amountBelow={crowdedSet.has(player.id)}
          actionsBelow={actionsBelow}
          ledgerFull={ledgerFull}
          textHeight={textHeight}
          onOpen={open}
        />
      ))}</section>
      {!state.entries.length && settings.status === 'open' && <p className="first-buy-hint">
        {viewer ? 'Waiting for the first buy-in.' : settings.started_at ? 'Choose a player for the first buy-in.' : 'Tap Buy-in beside a player to start the timer automatically.'}
      </p>}
      </>}
      {!viewer && <RemovedPlayers state={state} />}
    </div>
    <Activity state={state} />
  </div>;
});
const entryTimeFormat = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
type EntryMark = 'live' | 'void' | 'hidden' | 'deleted' | 'removed' | 'voided';
const entryMarksCache = new WeakMap<LedgerEntry[], (entry: LedgerEntry) => EntryMark>();
export function entryMarks(entries: LedgerEntry[]) {
  const cached = entryMarksCache.get(entries);
  if (cached) return cached;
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
  const mark = (entry: LedgerEntry): EntryMark => {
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
  entryMarksCache.set(entries, mark);
  return mark;
}
const markLabels: Partial<Record<EntryMark, string>> = { deleted: 'Deleted', removed: 'Removed', voided: 'Voided' };
type ActivityRowProps = {
  id: string;
  playerId: string;
  kind: LedgerEntry['kind'];
  amountMinor: string;
  method: PaymentMethod | null;
  occurredAt: string | null;
  note: string | null;
  status: EntryMark;
  name: string | undefined;
  currency: string;
  onlyPlayer: boolean;
  writable: boolean;
  deleting: boolean;
  seated: boolean;
  onOpen: (sheet: SheetState) => void;
};
const ActivityRow = memo(function ActivityRow({
  id,
  playerId,
  kind,
  amountMinor,
  method,
  occurredAt,
  note,
  status,
  name,
  currency,
  onlyPlayer,
  writable,
  deleting,
  seated,
  onOpen,
}: ActivityRowProps) {
  const cancelled = !!markLabels[status];
  const amount = money(amountMinor, currency);
  const shownAmount = kind === 'payment_in' ? `+${amount}` : kind === 'payment_out' ? `−${amount}` : amount;
  const methodText = method ? methodLabel(method) : null;
  const label = [status === 'void' ? `Void · ${entryLabels[kind]}` : entryLabels[kind], methodText].filter(Boolean).join('\u00a0·\u00a0');
  const statusText = markLabels[status] ?? (deleting ? 'Delete pending' : null);
  const time = occurredAt === null ? 'Time unavailable' : entryTimeFormat.format(new Date(occurredAt));
  const spoken = (verb: string) => [`${verb} ${entryLabels[kind]} ${amount}`, name, methodText, time, note].filter(Boolean).join('\u00a0·\u00a0');
  const editable = writable && status === 'live' && !deleting;
  const awaiting = writable && status === 'live' && deleting;
  const restorable = writable && status === 'deleted' && seated;
  const cashTone = cancelled || status === 'void' ? '' : kind === 'payment_in' ? ' entry-in entry-cash' : kind === 'payment_out' ? ' entry-out entry-cash' : '';
  const wideAmount = shownAmount.length > 12;
  const body = <><span className="entry-main"><span className={`entry-title${cancelled ? ' voided' : ''}`}>{!onlyPlayer && name && <><strong className="entry-player">{name}</strong><span className="entry-separator"> · </span></>}<span className="entry-label">{label}</span></span><small>{time}{note ? ` · ${note}` : ''}</small></span><span className="entry-side" data-full={wideAmount || undefined}><FitText as="strong" className={`money-value entry-amount${cancelled ? ' voided' : cashTone}`} text={shownAmount} />{statusText && <span className={`entry-status${cancelled ? ` entry-tag tag-${status}` : ''}`}>{statusText}{restorable && <span className="entry-restore"> · Restore</span>}</span>}</span></>;
  // Keep interactive delete/restore states on the same <button> node so closing the sheet returns focus to this row.
  return <li data-testid={`entry-${id}`} className={cancelled ? 'is-voided' : undefined}>{editable ? <button type="button" className="entry-row" aria-label={spoken('Correct')} onClick={() => onOpen({ kind: 'correction', entry: id, player: playerId })}>{body}</button> : restorable ? <button type="button" className="entry-row" aria-label={spoken('Deleted')} onClick={() => onOpen({ kind: 'restore-entry', entry: id, player: playerId })}>{body}</button> : awaiting ? <button type="button" className="entry-row" aria-disabled="true" aria-label={spoken('Delete pending')} onClick={event => event.preventDefault()}>{body}</button> : <div className="entry-row">{body}</div>}</li>;
});
export const Activity = memo(function Activity({ state, onlyPlayer }: { state: SessionState; onlyPlayer?: string }) {
  const { banker, open } = useClientActions();
  const deleting = useClientPendingVoids(state.session.id);
  const { rows, names, seatedIds } = useMemo(() => {
    const mark = entryMarks(state.entries);
    const names = new Map<string, string>();
    const seatedIds = new Set<string>();
    for (const player of state.players) {
      names.set(player.id, player.display_name);
      seatedIds.add(player.id);
    }
    for (const player of state.removed_players ?? []) names.set(player.id, player.display_name);
    const rows: { entry: LedgerEntry; status: EntryMark }[] = [];
    for (let i = 0; i < state.entries.length; i++) {
      const entry = state.entries[i]!;
      if (onlyPlayer && entry.player_id !== onlyPlayer) continue;
      const status = mark(entry);
      if (status !== 'hidden') rows.push({ entry, status });
    }
    return { rows, names, seatedIds };
  }, [state.entries, state.players, state.removed_players, onlyPlayer]);
  if (!rows.length) return null;
  const writable = !!banker && state.session.status === 'open';
  const currency = state.session.currency;
  const isFiltered = Boolean(onlyPlayer);
  return <section className="activity" data-testid="activity"><header className="activity-heading"><h2>{onlyPlayer ? 'Timeline' : 'Activity'}</h2><p className="activity-order" data-testid="activity-order">Newest recorded first</p></header><ul className="entry-list">{rows.map(({ entry, status }) => (
    <ActivityRow
      key={entry.id}
      id={entry.id}
      playerId={entry.player_id}
      kind={entry.kind}
      amountMinor={entry.amount_minor}
      method={entry.method}
      occurredAt={entry.occurred_at}
      note={entry.note}
      status={status}
      name={names.get(entry.player_id)}
      currency={currency}
      onlyPlayer={isFiltered}
      writable={writable}
      deleting={deleting.has(entry.id)}
      seated={seatedIds.has(entry.player_id)}
      onOpen={open}
    />
  ))}</ul></section>;
});
export function PlayerSheet({ playerId }: { playerId: string }) {
  const { state, open } = useClient();
  const player = state!.players.find(player => player.id === playerId);
  const currency = state!.session.currency;
  const balance = BigInt(player?.balance_minor ?? '0');
  const computedLead = !player ? '' : player.state === 'playing' ? 'cash' : player.state === 'cashed_out' ? balance !== 0n ? 'pay' : '' : 'buy';
  // Keep the opened primary action fixed while the sheet stays open so a background poll cannot swap Buy-in and Cash out under a tap.
  const openedLead = useRef({ playerId, lead: computedLead });
  if (openedLead.current.playerId !== playerId) openedLead.current = { playerId, lead: computedLead };
  const hasCashOut = useMemo(() => {
    const mark = entryMarks(state!.entries);
    return state!.entries.some(entry => entry.player_id === playerId && entry.kind === 'cash_out' && mark(entry) === 'live');
  }, [state!.entries, playerId]);
  if (!player) {
    const removed = state!.removed_players?.find(item => item.id === playerId);
    return <DestructiveBlocked
      initialFocus
      title={removed ? 'Player removed from this game' : 'Player unavailable'}
      message={removed ? `${removed.display_name} was removed from this game. Restore them from Removed to make changes.` : 'This player is no longer in this game.'}
    />;
  }
  const cashedOut = player.state === 'cashed_out';
  const writable = state!.session.status === 'open';
  const absBalance = balance === 0n ? '' : money(String(balance > 0n ? balance : -balance), currency);
  const paymentWord = balance > 0n ? 'Collect' : balance < 0n ? 'Pay' : 'Record payment';
  const paymentAccessible = balance > 0n ? `Collect ${absBalance} from ${player.display_name}` : balance < 0n ? `Pay ${absBalance} to ${player.display_name}` : 'Record payment';
  const choices = [
    { key: 'buy', label: cashedOut ? 'Re-enter' : 'Buy-in', go: () => open({ kind: 'money', player: playerId }) },
    ...(cashedOut ? [] : [{ key: 'cash', label: 'Cash out', go: () => open({ kind: 'cash_out', player: playerId }) }]),
    { key: 'pay', label: paymentWord, amount: absBalance, accessibleName: paymentAccessible, go: () => open({ kind: balance < 0n ? 'payment_out' : 'payment_in', player: playerId, amount: balance === 0n ? undefined : String(balance < 0n ? -balance : balance) }) },
    { key: 'expense', label: 'Tips and meals', go: () => open({ kind: 'expense', player: playerId }) },
  ];
  const pinnedLead = openedLead.current.lead;
  const lead = pinnedLead === '' || choices.some(choice => choice.key === pinnedLead) ? pinnedLead : computedLead;
  const primary = choices.find(choice => choice.key === lead);
  const secondary = choices.filter(choice => choice !== primary);
  const stateWord = player.state === 'seated' ? 'Not bought in' : player.state === 'playing' ? 'Playing' : 'Cashed out';
  const played = player.duration_ms !== null && BigInt(player.duration_ms) > 0n && BigInt(player.duration_ms) < 60000n ? '< 1 min' : duration(player.duration_ms);
  return <div className="player-sheet">
    <div className="player-detail-head">
      <PlayerAvatar name={player.display_name} />
      <div className="player-detail-status">
        {balance !== 0n ? <div className="player-detail-balance">
          <p className={`player-balance-verb ${balance > 0n ? 'owe' : 'owed'}`}>{balance > 0n ? 'Owes bank' : 'Bank owes'}</p>
          <Amount text={absBalance} balance tone={balance > 0n ? 'collect' : 'pay'} />
        </div> : <p className="player-detail-settled">{player.state === 'seated' ? 'Not bought in' : 'Paid up'}</p>}
        {player.state !== 'seated' && <StatusText>{stateWord}</StatusText>}
      </div>
    </div>
    <div className="player-facts"><FlatList>
      <FlatRow label="Bought in" value={<Amount text={money(player.bought_in_minor, currency)} />} />
      <FlatRow label="Cashed out" value={cashedOut || hasCashOut ? <Amount text={money(player.cashed_out_minor, currency)} /> : <StatusText><span className="sr-only">Not cashed out </span>—</StatusText>} />
      <FlatRow label="Net" value={cashedOut ? <Amount text={resultMoney(player.result_minor, currency)} /> : <StatusText>Not final</StatusText>} />
      <FlatRow label="Time played" value={<span className={`player-fact-value tabular${player.duration_ms === null ? ' muted' : ''}`}>{played}</span>} />
    </FlatList></div>
    {writable && secondary.length > 0 && <div className="player-detail-actions"><FlatList>{secondary.map(choice => <FlatRow
      key={choice.key}
      label={choice.label}
      accessibleName={choice.accessibleName}
      testId={choice.key === 'pay' ? 'player-payment-action' : undefined}
      value={<>{choice.amount && <Amount text={choice.amount} tone={balance > 0n ? 'collect' : 'pay'} />}<ChevronRightIcon /></>}
      onOpen={choice.go}
    />)}</FlatList></div>}
    <Activity state={state!} onlyPlayer={playerId} />
    {writable && <RemovePlayer playerId={playerId} />}
    {writable && primary && <div className="sticky-action"><button key={primary.key} type="button" className="primary wide" data-testid={primary.key === 'pay' ? 'player-payment-action' : undefined} aria-label={primary.accessibleName} onClick={primary.go}>{primary.amount ? (primary.amount.length > 12 ? <><span>{primary.label} </span><FitText as="span" className="money-value" text={primary.amount} /></> : <>{primary.label} <span className="money-value">{primary.amount}</span></>) : primary.label}</button></div>}
  </div>;
}
function RemovePlayer({ playerId }: { playerId: string }) {
  const { banker, state, pending, open, notify, online } = useClient();
  const player = state!.players.find(player => player.id === playerId);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useFormBusy(busy);
  useEffect(() => {
    if (wasConfirming.current && !confirming) trigger.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  if (!player) return null;
  const who = playerLabels(state!.players)(player);
  const currency = state!.session.currency;
  const path = `/api/sessions/${state!.session.id}/players/${playerId}/remove`;
  const voided = new Set(state!.entries.flatMap(entry => entry.voids_entry_id ? [entry.voids_entry_id] : []));
  const count = state!.entries.filter(entry => entry.player_id === playerId && !entry.voids_entry_id && !voided.has(entry.id)).length;
  const pendingRemove = pending.some(item => item.path === path);
  if (pendingRemove && !confirming) return <p className="hint remove-pending">Removal not saved yet</p>;
  const balance = BigInt(player.balance_minor);
  const unsettled = balance !== 0n ? <>Not settled yet: <span className="money-value">{money(String(balance > 0n ? balance : -balance), currency)}</span> {balance > 0n ? 'owed to you' : 'you owe'}. This balance leaves totals until you restore {who}.</> : undefined;
  const disabledReason = pendingRemove ? 'Removal not saved yet.' : state!.session.status !== 'open' ? 'Reopen this session to remove players.' : '';
  async function remove() {
    if (busy || disabledReason) return;
    setBusy(true); setError('');
    try {
      await enqueue({ banker_id: banker!.id, session_id: state!.session.id, path, body: { op_id: crypto.randomUUID() }, label: `Remove ${who}` });
      if (!online || !navigator.onLine) notify('Not saved yet');
      open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not remove player'); setBusy(false); }
  }
  return confirming ? <DestructiveConfirm
    label="Remove player"
    question={`Remove ${who} from this game?`}
    consequence={`${count ? `Their ${count} ${count === 1 ? 'entry' : 'entries'} will be deleted.` : 'They have no entries.'} Totals update right away. You can restore them from Removed.`}
    unsettled={unsettled}
    keepLabel="Keep player"
    confirmLabel="Confirm remove"
    busyLabel="Removing…"
    busy={busy}
    disabledReason={disabledReason}
    error={error}
    onKeep={() => setConfirming(false)}
    onConfirm={() => { void remove(); }}
  /> : <button ref={trigger} type="button" className="quiet-danger" onClick={() => setConfirming(true)}>Remove from game</button>;
}
export const RemovedPlayers = memo(function RemovedPlayers({ state }: { state: SessionState }) {
  const { banker, mutate, notify, recoverFocus } = useClientActions();
  const online = useClientOnline();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  useFormBusy(busy !== null);
  const removed = state.removed_players ?? [];
  if (!removed.length) return null;
  const label = playerLabels([...state.players, ...removed]);
  const closed = state.session.status !== 'open';
  const disabledReason = closed ? 'Reopen this session to restore removed players.' : !online ? 'Reconnect to restore.' : '';
  async function restore(id: string, name: string, removedAt?: string) {
    if (busy || closed || !online) return;
    const removalId = state.entries.find(entry => entry.player_id === id && entry.removal_id)?.removal_id ?? '';
    const scope = `${banker?.id ?? ''}:restore-seat:${state.session.id}:${id}:${removedAt ?? ''}:${removalId}`;
    const opId = directOpId(scope);
    setBusy(id); setError('');
    const y = window.scrollY;
    try {
      await mutate(`/api/sessions/${state.session.id}/players/${id}/restore`, { op_id: opId });
      clearDirectOpId(scope);
      notify(`Restored ${name}`, { playerId: id }, y);
      recoverFocus?.({
        selectors: [`[data-testid="player-${id}"]`, '[data-testid="removed-players"] summary', 'main'],
        waitFor: `[data-testid="player-${id}"]`,
        fromSelector: '[data-testid="removed-players"]',
      });
    } catch (problem) {
      clearDirectOpId(scope, problem);
      setError(directFailureMessage(problem, 'Could not confirm restore. Check the table or retry.'));
    } finally { setBusy(null); }
  }
  return <RecoveryDisclosure
    testId="removed-players"
    summary={`Removed (${removed.length})`}
    items={removed.map(player => { const shown = label(player); return { id: player.id, label: shown, title: shown, restoreLabel: `Restore ${shown}` }; })}
    restoringId={busy}
    onRestore={id => { const match = removed.find(player => player.id === id); if (match) void restore(match.id, label(match), match.removed_at); }}
    restoreDisabled={!online}
    hideRestore={closed}
    disabledReason={disabledReason}
    error={error}
  />;
});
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
  const { banker, state, notify, open, online } = useClient();
  const currency = state!.session.currency;
  const player = state!.players.find(player => player.id === playerId)!;
  const who = useMemo(() => playerLabels(state!.players)(player), [state!.players, player]);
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
    else {
      if (editedInSession.current) draft.discardOnClose();
      open(null);
    }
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
      if (!online || !navigator.onLine) notify('Not saved yet');
      open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not save entry'); submitting.current = false; setSaving(false); }
  }
  const sheetTitle = `${title} · ${who}`;
  const sheetHeading = <>{title} · <span data-testid="money-player">{who}</span></>;
  const rememberedDisclosure = remembered && draft.value.kind === 'buy_in' && draft.value.paid_now && draft.value.method === lastBuyMethod
    ? `${methodLabel(lastBuyMethod)}, same as their last buy-in`
    : undefined;
  return <Sheet title={sheetTitle} heading={sheetHeading} leadingClose closeLabel="Cancel" className="money-sheet" hideClose={canceling} close={canceling ? () => setCanceling(false) : cancel}>{canceling ? <section className="cancel-draft" role="alertdialog" aria-label="Keep or discard this draft" tabIndex={-1} ref={cancelPanel}><div className="cancel-draft-card"><div className="cancel-draft-who"><PlayerAvatar name={player.display_name} size="sm" /><p className="cancel-draft-player" data-testid="cancel-draft-player">{who}</p></div><h3>Discard unsaved changes?</h3><p>Nothing from this form has been saved to the ledger yet.</p></div><div className="cancel-draft-actions"><button type="button" className="primary wide" onClick={() => { setDiscardError(''); setCanceling(false); }}>Keep editing</button><button type="button" className="wide" disabled={saving || !draft.ready} onClick={() => { setDiscardError(''); void keep(); }}>Keep draft and close</button><button type="button" className="danger wide" onClick={() => { void discard(); }}>Discard draft</button></div>{discardError && <p className="error cancel-draft-error" role="alert" data-testid="cancel-draft-error"><strong>Draft not discarded.</strong> {discardError}</p>}<ErrorText text={draft.error && draft.error !== discardError ? draft.error : discardError ? '' : error} /></section> : <form className="money-form" noValidate onSubmit={submit}><div className="money-fields" ref={setFields}><div className="amount-field"><label htmlFor={amountId}>Amount <span className="field-currency">· {currency}</span></label><div className="amount-input-wrap"><input id={amountId} aria-label="Amount" aria-invalid={!!amountError} aria-describedby={amountError ? 'money-amount-error' : amountFeedback ? 'money-amount-preview' : undefined} ref={amountInput} data-testid="money-amount" inputMode="decimal" enterKeyHint="done" autoComplete="off" placeholder={amountPlaceholder(currency)} value={draft.value.amount} onClick={prefilled.tap} onChange={event => { prefilled.touch(); updateDraft({ ...draft.value, amount: event.target.value }); setAmountError(''); setError(''); }} disabled={!draft.ready} required />{draft.ready && draft.value.amount !== '' && <ClearAmount clear={clearAmount} disabled={saving} />}</div>{amountError && <p id="money-amount-error" className="error field-error money-amount-error" role="alert">{amountError}</p>}{amountFeedback && !amountError && <p id="money-amount-preview" className="hint amount-preview" role="status">{amountFeedback}</p>}</div>
    {(initialKind === 'buy_in' && (lastBuy || typicalBuy || doubleAmount || presets.length > 0) || initialKind === 'cash_out') && <div className="quick-amounts" aria-label="Quick amounts"><div className="quick-row">{initialKind === 'buy_in' && lastBuy && <button type="button" disabled={!draft.ready} onClick={() => quick(lastBuy)}>Last <span className="money-value">{money(lastBuy, currency)}</span></button>}{initialKind === 'buy_in' && typicalBuy && typicalBuy !== lastBuy && <button type="button" disabled={!draft.ready} onClick={() => quick(typicalBuy)}>Typical <span className="money-value">{money(typicalBuy, currency)}</span></button>}{initialKind === 'buy_in' && doubleAmount && <button type="button" disabled={!draft.ready} onClick={() => quick(doubleAmount!)}>×2 <span className="money-value">{money(doubleAmount, currency)}</span></button>}{!presetRow && presetButtons}{initialKind === 'cash_out' && <button type="button" disabled={!draft.ready} onClick={() => quick('0')}>No chips left · <span className="money-value">{money('0', currency)}</span></button>}</div>{presetRow && <div className="quick-row quick-presets">{presetButtons}</div>}</div>}
    {chip && <PaymentChoice label={draft.value.kind === 'buy_in' ? 'Received from player' : 'Paid to player'} paidNow={draft.value.paid_now} method={draft.value.method} onChange={({ paidNow, method }) => updateDraft({ ...draft.value, paid_now: paidNow, method: method ?? draft.value.method })} disclosure={rememberedDisclosure} />}
    {payment && <><PaymentDirection value={draft.value.kind as 'payment_in' | 'payment_out'} change={kind => updateDraft({ ...draft.value, kind })} /><PaymentMethods value={draft.value.method} change={method => updateDraft({ ...draft.value, method })} /></>}
    {initialKind === 'cash_out' && <><p className="hint amount-guidance">Enter the actual chips returned. Unpaid means you will pay later.</p><button type="button" className="wide photo-entry" data-testid="photo-cashout-open" disabled={!draft.ready} onClick={() => open({ kind: 'photo_cash_out', player: playerId })}><CameraIcon />Count chips from photo</button></>}
    {initialKind === 'expense' && <ReadingField label="Expense detail"><input placeholder="Tip or meal" value={draft.value.note} onChange={event => updateDraft({ ...draft.value, note: event.target.value })} /></ReadingField>}
    <details className="money-extra" ref={timeDetails} onToggle={event => { if (event.currentTarget.open) setTimeBoundsRevision(value => value + 1); }}><summary>Record an earlier time or note</summary><FieldGroup><div className="money-time-field"><ReadingField label="Entry time"><input ref={timeInput} type="datetime-local" step="1" data-testid="money-time" {...timeBounds} aria-invalid={!!timeError} aria-describedby={timeError ? 'money-time-error' : undefined} value={entryTime.value} onChange={event => { entryTime.onChange(event); setTimeError(validateEntryTime(event.target.value, timeWindow)); }} /></ReadingField>{timeError && <p id="money-time-error" className="error field-error" data-testid="money-time-error" role="alert">{timeError}</p>}{draft.value.__recovered_occurred_at !== undefined && <p className="hint">{draft.value.__recovered_occurred_at === null ? 'The original entry time is unknown. It stays unknown unless you enter a time.' : 'The original entry time is kept unless you enter another time.'}</p>}</div>{initialKind !== 'expense' && <ReadingField label="Note"><input value={draft.value.note} onChange={event => updateDraft({ ...draft.value, note: event.target.value })} /></ReadingField>}</FieldGroup></details></div><footer className={`money-actions${below ? ' content-below' : ''}`}><ErrorText text={draft.error || error} /><button className={`primary wide money-submit${committed === null && !saving ? ' is-empty' : ''}${timeError ? ' is-blocked' : ''}`} data-testid="money-submit" aria-describedby={timeError ? 'money-time-error' : undefined} disabled={saving || !draft.ready}>{saving ? 'Saving…' : <><span className="submit-part">{labelStart}</span><span className="submit-name">{labelEnd ? `${shortWho} ` : shortWho}</span>{labelEnd && <span className="submit-part">{labelEnd.trimStart()}</span>}</>}</button></footer></form>}</Sheet>;
}
export function CorrectionSheet({ entryId }: { entryId: string }) {
  const { banker, state, pending, open, notify, online } = useClient();
  const entry = state!.entries.find(row => row.id === entryId);
  const allPlayers = useMemo(() => [...state!.players, ...(state!.removed_players ?? [])], [state!.players, state!.removed_players]);
  const player = entry ? allPlayers.find(row => row.id === entry.player_id) : undefined;
  const seatedPlayer = entry ? state!.players.find(row => row.id === entry.player_id) : undefined;
  const currency = state!.session.currency;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirmingDelete) deleteTrigger.current?.focus();
    wasConfirming.current = confirmingDelete;
  }, [confirmingDelete]);
  const key = draftKey(banker!.id, state!.session.id, 'correction', entryId);
  const originalTime = localInputTime(entry?.occurred_at ?? null);
  const draft = useDraft(key, { op_id: crypto.randomUUID(), amount: entry ? decimal(entry.amount_minor, currency) : '', method: entry?.method ?? 'cash', time: originalTime, original_time: originalTime });
  const { amount, method, time } = draft.value;
  const setAmount = (amount: string) => draft.update({ ...draft.value, amount });
  const setMethod = (method: PaymentMethod) => draft.update({ ...draft.value, method });
  const setTime = (time: string) => draft.update({ ...draft.value, time });
  const [error, setError] = useState('');
  const [amountError, setAmountError] = useState('');
  const amountInput = useRef<HTMLInputElement>(null);
  const amountId = useId();
  const prefilled = usePrefilledTap(amountInput, entry ? decimal(entry.amount_minor, currency) : '', value => { setAmount(value); setAmountError(''); });
  const [busy, setBusy] = useState(false);
  useFormBusy(busy);
  const payment = entry ? entry.kind === 'payment_in' || entry.kind === 'payment_out' : false;
  const timeWindow = { started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now, chip: entry ? entry.kind === 'buy_in' || entry.kind === 'cash_out' : false };
  const timeBounds = useMemo(() => entryTimeBounds(timeWindow), [timeWindow.chip, state!.session.started_at, state!.session.ended_at, draft.ready]);
  const [timeError, setTimeError] = useState('');
  const timeInput = useRef<HTMLInputElement>(null);
  useRevealError('correction-time-error', timeError);
  const checkTime = (value: string) => value && value !== (draft.value.original_time ?? originalTime) ? validateEntryTime(value, timeWindow) : '';
  if (!entry) return <DestructiveBlocked initialFocus title="Entry unavailable" message="This entry is no longer available." />;
  const name = player ? playerLabels(allPlayers)(player) : 'Player';
  const shown = money(entry.amount_minor, currency);
  const entryStatus = entryMarks(state!.entries)(entry);
  const voidPath = `/api/sessions/${state!.session.id}/entries/${entryId}/void`;
  const pendingDelete = pending.some(item => item.path === voidPath);
  const deleteDisabledReason = state!.session.status !== 'open' ? 'Reopen this session to delete entries.'
    : pendingDelete ? 'Delete not saved yet.'
    : entryStatus !== 'live' ? 'This entry is no longer active.'
    : !seatedPlayer ? 'Restore this player before changing their entries.' : '';
  const balanceAfter = entryStatus === 'live' ? entryDeleteBalanceAfter(entry, seatedPlayer) : null;
  const unsettledAfter = balanceAfter !== null && balanceAfter !== 0n ? <>Not settled after delete: <span className="money-value">{money(String(balanceAfter > 0n ? balanceAfter : -balanceAfter), currency)}</span> {balanceAfter > 0n ? 'owed to you' : 'you owe'}.</> : undefined;
  async function save() {
    if (busy || !entry) return;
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
      await draft.submit(voidPath, body, 'POST'); open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not correct entry'); setBusy(false); }
  }
  async function remove() {
    if (busy || !entry || deleteDisabledReason) return;
    setBusy(true); setError('');
    try {
      await draft.queue({ banker_id: banker!.id, session_id: state!.session.id, path: voidPath, body: { op_id: draft.value.op_id }, label: `Delete ${entryNouns[entry.kind]} · ${name} · ${shown}`, draft_key: key });
      if (!online || !navigator.onLine) notify('Not saved yet');
      open(null);
    } catch (problem) { setError(problem instanceof Error ? problem.message : 'Could not delete entry'); setBusy(false); }
  }
  if (!draft.ready) return draft.error ? <ErrorText text={draft.error} /> : <p>Restoring draft…</p>;
  if (draft.submitted) return <DraftRecovery pending={busy} notice={draft.error} recover={() => draft.reconcile()} recovered={() => open(null)} />;
  const summaryTone = entry.kind === 'payment_in' ? 'positive' : entry.kind === 'payment_out' ? 'pay' : 'result';
  if (confirmingDelete) return <DestructiveConfirm
    pinned
    label="Delete entry"
    context={<EntrySummary kind={entryLabels[entry.kind]} name={name} shown={shown} method={entry.method ? methodLabel(entry.method) : null} tone={summaryTone} />}
    question={<>Delete {name}&apos;s <span className="money-value">{shown}</span> {entryNouns[entry.kind]}?</>}
    consequence="Totals update right away. You can restore it from Activity."
    unsettled={unsettledAfter}
    keepLabel="Keep entry"
    confirmLabel="Confirm delete"
    busyLabel="Deleting…"
    busy={busy}
    disabledReason={deleteDisabledReason}
    error={draft.error || error}
    onKeep={() => setConfirmingDelete(false)}
    onConfirm={() => { void remove(); }}
  />;
  return <form className="sheet-form" noValidate onSubmit={event => { event.preventDefault(); void save(); }}><div className="form-body"><EntrySummary kind={entryLabels[entry.kind]} name={name} shown={shown} method={entry.method ? methodLabel(entry.method) : null} tone={summaryTone} /><FieldGroup><div className="amount-field"><label htmlFor={amountId}>Replacement amount</label><div className="amount-input-wrap"><input id={amountId} ref={amountInput} className="amount-input" inputMode="decimal" aria-invalid={!!amountError} aria-describedby={amountError ? 'replacement-amount-error' : undefined} value={amount} onClick={prefilled.tap} onChange={event => { prefilled.touch(); setAmount(event.target.value); setAmountError(''); }} required />{amount !== '' && <ClearAmount clear={() => { prefilled.touch(); setAmount(''); setAmountError(''); setError(''); amountInput.current?.focus(); }} disabled={busy} />}</div></div>{amountError && <p id="replacement-amount-error" className="error field-error" role="alert">{amountError}</p>}{payment && <PaymentMethods label="Replacement method" value={method} change={setMethod} />}<label>Entry time<input ref={timeInput} type="datetime-local" step="1" data-testid="correction-time" {...timeBounds} aria-invalid={!!timeError} aria-describedby={timeError ? 'correction-time-error' : undefined} value={time} onChange={event => { setTime(event.target.value); setTimeError(checkTime(event.target.value)); }} /></label>{timeError && <p id="correction-time-error" className="error field-error" data-testid="correction-time-error" role="alert">{timeError}</p>}<p className="hint">The original stays in the ledger, marked Voided, with a replacement alongside it.</p><button ref={deleteTrigger} key="request-delete" className="quiet-danger" type="button" disabled={busy} onClick={event => { event.preventDefault(); setConfirmingDelete(true); }}>Delete entry</button></FieldGroup></div><footer className="form-actions"><ErrorText text={draft.error || error} /><button key="save-correction" type="submit" className={`primary wide${timeError ? ' is-blocked' : ''}`} aria-describedby={timeError ? 'correction-time-error' : undefined} disabled={busy}>Save correction</button></footer></form>;
}
export function RestoreEntrySheet({ entryId }: { entryId: string }) {
  const { banker, state, mutate, open, notify, online, recoverFocus } = useClient();
  const entry = state!.entries.find(row => row.id === entryId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reasonId = useId();
  useFormBusy(busy);
  if (!entry) return <DestructiveBlocked initialFocus title="Entry unavailable" message="This entry is no longer available." />;
  const allPlayers = [...state!.players, ...(state!.removed_players ?? [])];
  const player = allPlayers.find(row => row.id === entry.player_id);
  const seated = state!.players.some(row => row.id === entry.player_id);
  const name = player ? playerLabels(allPlayers)(player) : 'Player';
  const shown = money(entry.amount_minor, state!.session.currency);
  const deletion = state!.entries.find(row => row.voids_entry_id === entry.id);
  const status = entryMarks(state!.entries)(entry);
  const alreadyRestored = state!.entries.some(row => row.restores_entry_id === entry.id);
  const disabledReason = state!.session.status !== 'open' ? 'Reopen this session to restore entries.'
    : alreadyRestored ? 'This entry has already been restored.'
    : status === 'voided' ? 'This entry was replaced. Correct the replacement instead.'
    : status === 'removed' || !seated ? 'Restore the player to bring back their entries.'
    : status !== 'deleted' ? 'This entry is no longer deleted.'
    : !online ? 'Reconnect to restore.' : '';
  async function restore() {
    if (busy || disabledReason) return;
    const scope = `${banker?.id ?? ''}:restore-entry:${state!.session.id}:${entryId}:${deletion?.id ?? ''}`;
    const opId = directOpId(scope);
    setBusy(true); setError('');
    const y = window.scrollY;
    try {
      const next = await mutate(`/api/sessions/${state!.session.id}/entries/${entryId}/restore`, { op_id: opId });
      clearDirectOpId(scope);
      const restored = next.entries.find(row => row.restores_entry_id === entryId);
      const rowSelector = restored ? `[data-testid="entry-${restored.id}"] button` : undefined;
      notify(`Restored ${entryNouns[entry!.kind]} · ${name} · ${shown}`, { playerId: entry!.player_id, entryId: restored?.id ?? entryId }, y);
      open(null);
      recoverFocus?.({
        selectors: [...(rowSelector ? [rowSelector] : []), `[data-testid="player-${entry!.player_id}"]`, 'main'],
        waitFor: rowSelector,
        cancelSheet: true,
      });
    } catch (problem) {
      clearDirectOpId(scope, problem);
      setError(directFailureMessage(problem, 'Could not confirm restore. Check Activity or retry.'));
      setBusy(false);
    }
  }
  return <div className="restore-entry-sheet"><EntrySummary kind={entryLabels[entry.kind]} name={name} shown={shown} method={entry.method ? methodLabel(entry.method) : null} tag="Deleted" tone="muted" /><p className="hint">Deleted{deletion ? ` at ${new Date(deletion.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}. Not in totals. Restore to put it back in its original order.</p><ErrorText text={error} /><div className="sticky-action">{disabledReason && <p id={reasonId} className="hint confirm-reason">{disabledReason}</p>}<button type="button" className="primary wide" aria-describedby={disabledReason ? reasonId : undefined} disabled={busy || !!disabledReason} onClick={() => { void restore(); }}>{busy ? 'Restoring…' : 'Restore entry'}</button></div></div>;
}
function EntrySummary({ kind, name, shown, method, tag, tone = 'result' }: { kind: string; name: string; shown: string; method: string | null; tag?: string; tone?: 'result' | 'positive' | 'pay' | 'muted' }) {
  return <div className="correction-summary"><PlayerAvatar name={name} size="sm" /><div className="correction-summary-text"><span className="correction-title">{kind} · {name}</span>{(method || tag) && <span className="correction-meta">{method}{method && tag ? ' · ' : ''}{tag && <span className="entry-tag tag-deleted">{tag}</span>}</span>}</div><Amount text={shown} tone={tone} /></div>;
}
