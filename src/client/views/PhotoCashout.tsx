import { useEffect, useMemo, useReducer, useRef, useState, type ChangeEvent } from 'react';
import {
  bindingMessage,
  cashoutTotalText,
  checkBinding,
  confirmableTotalText,
  initialPhotoCashout,
  MAX_STACK_COUNT,
  invalidCountCount,
  invalidValueCount,
  lineCountInvalid,
  lineNeedsAction,
  lineValueInvalid,
  lineProvenance,
  lineTotal,
  photoCashoutReducer,
  planCashout,
  quickDenominations,
  unconfirmedCount,
  type ColorFamily,
  type DetectedStack,
  type PhotoCashoutLine,
} from '../../domain/photo-cashout';
import { submittedAt } from '../clock';
import { analyzeChipPixels } from '../photo-cashout/vision';
import { draftKey } from '../data';
import { decimal, entryLabels, ErrorText, methodLabel, money, Sheet, useClient, useDraft } from './common';

type PhotoDraft = { op_id: string; amount: string };
const COLOR_LABELS: Record<ColorFamily, string> = { white: 'White', red: 'Red', green: 'Green', blue: 'Blue', black: 'Black', yellow: 'Yellow', mixed: 'Mixed colors', unknown: 'Unclear color' };
const FLAG_LABELS: Record<string, string> = {
  occluded: 'partly hidden',
  mixed_colors: 'mixed colors',
  low_contrast: 'low contrast',
  tilted: 'tilted view',
  reflection: 'table reflection',
  pitch_mismatch: 'uneven layer spacing',
  edge_cut: 'cut off by the frame',
  top_down: 'top-down view',
  unseparated: 'touching another stack',
  dark_stripes: 'dark body with light stripes',
  sparse_fill: 'fills only part of its outline',
  no_layers: 'no repeated chip layers',
};

function readFile(file: File): Promise<{ data: ImageData; width: number; height: number; url: string }> {
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (message: string) => { if (!settled) { settled = true; URL.revokeObjectURL(url); reject(new Error(message)); } };
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) { fail('This device cannot read photos in the browser'); return; }
    const draw = (width: number, height: number, drawable: CanvasImageSource) => {
      const limit = 1100;
      const scale = Math.min(1, limit / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      try {
        context.drawImage(drawable, 0, 0, canvas.width, canvas.height);
        const data = context.getImageData(0, 0, canvas.width, canvas.height);
        if (!settled) { settled = true; resolve({ data, width: canvas.width, height: canvas.height, url }); }
      } catch {
        fail('This photo could not be read. Try a JPEG or PNG photo.');
      }
    };
    if (typeof createImageBitmap === 'function') {
      void createImageBitmap(file).then(bitmap => {
        draw(bitmap.width, bitmap.height, bitmap);
        bitmap.close();
      }).catch(() => loadElement(url, draw, fail));
    } else loadElement(url, draw, fail);
  });
}

function loadElement(url: string, draw: (width: number, height: number, image: HTMLImageElement) => void, fail: (message: string) => void) {
  const image = new Image();
  image.decoding = 'async';
  image.onload = () => draw(image.naturalWidth, image.naturalHeight, image);
  image.onerror = () => fail('This photo could not be read. Try a JPEG or PNG photo.');
  image.src = url;
}

function StackOverlay({ stacks, width, height, active, onFocus }: { stacks: DetectedStack[]; width: number; height: number; active: Set<string>; onFocus: (stackId: string) => void }) {
  return <div className="stack-overlay" role="group" aria-label={`${stacks.length} detected chip stacks`}>
    <svg className="stack-boxes" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      {stacks.map(stack => <rect key={stack.id} className={`stack-box${active.has(stack.id) ? '' : ' is-removed'}`} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />)}
    </svg>
    {stacks.map((stack, index) => {
      const uncertain = stack.confidence !== 'high';
      const available = active.has(stack.id);
      const label = `${stack.label}, ${COLOR_LABELS[stack.colorFamily].toLowerCase()}, ${stack.rawCount} chips${uncertain ? ', needs review' : ''}${available ? '' : ', removed from this cash-out'}`;
      const x = Math.max(0, Math.min(100, stack.bbox.x / Math.max(1, width) * 100));
      const y = Math.max(0, Math.min(100, stack.bbox.y / Math.max(1, height) * 100));
      const inside = y < 12;
      return <button key={stack.id} type="button" className={`stack-badge${uncertain ? ' is-uncertain' : ''}${available ? '' : ' is-removed'}`} style={{ left: `clamp(0px, ${x}%, calc(100% - 44px))`, top: inside ? `clamp(0px, ${y}%, calc(100% - 44px))` : `${y}%` }} data-inside={inside ? 'true' : 'false'} tabIndex={available ? 0 : -1} aria-disabled={!available} aria-label={label} data-testid={`stack-badge-${index + 1}`} onClick={available ? () => onFocus(stack.id) : undefined}>#{index + 1}{uncertain ? ' !' : ''}</button>;
    })}
  </div>;
}

function LineRow({ line, index, currency, colorMode, onChangeDenomination, onCount, onConfirmCount, onRemove, onQuick, quick, onFocusRef }: {
  line: PhotoCashoutLine;
  index: number;
  currency: string;
  colorMode: boolean;
  onChangeDenomination: (value: string) => void;
  onCount: (count: string) => void;
  onConfirmCount: () => void;
  onRemove: () => void;
  onQuick: (value: string) => void;
  quick: string[];
  onFocusRef: (element: HTMLInputElement | null) => void;
}) {
  const total = lineTotal(line);
  const provenance = lineProvenance(line);
  const countInvalid = lineCountInvalid(line);
  return <li className={`chip-line${lineNeedsAction(line) || lineValueInvalid(line) || countInvalid ? ' needs-verification' : ''}`} data-testid={`photo-line-${index + 1}`}>
    <div className="chip-line-head">
      <span className={`stack-swatch color-${line.colorFamily}`} aria-hidden="true" />
      <strong id={`photo-line-label-${index + 1}`}>{line.label}</strong>
      <span className="hint">{COLOR_LABELS[line.colorFamily]} · <span className="line-source" data-testid={`photo-line-source-${index + 1}`}>{provenance}</span>{colorMode ? ' · by color' : ''}</span>
      <button type="button" className="text-button chip-remove" aria-label={`Remove ${line.label}`} data-testid={`photo-line-remove-${index + 1}`} onClick={onRemove}>Remove</button>
    </div>
    <div className={line.needsVerification ? 'line-verification' : 'line-confirmation'} data-testid={`photo-line-verification-${index + 1}`}>
      <p className="line-flags">{line.flags.length ? [...new Set(line.flags)].map(flag => FLAG_LABELS[flag] ?? flag).join(' · ') : line.source === 'manual' ? 'added by hand' : 'Photo estimate · confirm the count'}</p>
      <div className="verify-actions">
        <button type="button" className={`text-button verify-count${line.countConfirmed ? ' is-verified' : ''}`} aria-pressed={line.countConfirmed} data-testid={`photo-line-confirm-count-${index + 1}`} onClick={onConfirmCount} disabled={line.countConfirmed || countInvalid}>{line.countConfirmed ? 'Count verified' : countInvalid ? 'Check chip count' : `Confirm count ${line.count}`}</button>
        <span className={`verification-state${line.denominationConfirmed ? ' is-verified' : ''}`} data-testid={`photo-line-value-state-${index + 1}`}>{line.denominationConfirmed ? 'Value verified' : 'Value not verified'}</span>
      </div>
    </div>
    <div className="chip-line-controls">
      <div className="count-stepper" role="group" aria-label={`${line.label} chip count`}>
        <button type="button" aria-label={`Remove one chip from ${line.label}`} disabled={countInvalid || line.count <= 1} onClick={() => onCount(String(line.count - 1))}>−</button>
        <input ref={onFocusRef} id={`photo-line-input-${index + 1}`} data-testid={`photo-line-count-${index + 1}`} aria-label={`${line.label} chip count`} aria-invalid={countInvalid} inputMode="numeric" autoComplete="off" value={line.countText} onChange={event => onCount(event.target.value)} />
        <button type="button" aria-label={`Add one chip to ${line.label}`} disabled={countInvalid || line.count >= MAX_STACK_COUNT} onClick={() => onCount(String(line.count + 1))}>+</button>
      </div>
      <label className="denomination-field"><span>Each</span><input data-testid={`photo-line-denomination-${index + 1}`} aria-label={`${line.label} denomination in ${currency}`} aria-invalid={lineValueInvalid(line)} inputMode="decimal" autoComplete="off" value={line.denominationText} onChange={event => onChangeDenomination(event.target.value)} /></label>
      <output className="line-total" data-testid={`photo-line-total-${index + 1}`} aria-label={`${line.label} total ${money(String(total), currency)}`}>{money(String(total), currency)}</output>
    </div>
    {line.countError && <p className="line-value-error" role="status" data-testid={`photo-line-count-error-${index + 1}`}>{line.countError}</p>}
    {line.denominationError && <p className="line-value-error" role="status" data-testid={`photo-line-value-error-${index + 1}`}>{line.denominationError}</p>}
    <div className="quick-amounts" aria-label={`${line.label} quick denominations`}>{quick.map(value => <button key={value} type="button" className={line.denomination === value ? 'is-active' : undefined} onClick={() => onQuick(value)}>{money(value, currency)}</button>)}</div>
  </li>;
}

export function PhotoCashout({ title, playerId }: { title: string; playerId: string }) {
  const { banker, state, notify, open } = useClient();
  const currency = state!.session.currency;
  const player = state!.players.find(candidate => candidate.id === playerId);
  const starting = useMemo(() => initialPhotoCashout({ sessionId: state!.session.id, playerId, playerName: player?.display_name ?? '', opId: crypto.randomUUID() }, currency), []);
  const [photo, dispatch] = useReducer(photoCashoutReducer, starting);
  const [imageUrl, setImageUrl] = useState('');
  const [localError, setLocalError] = useState('');
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const lineRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const key = draftKey(banker!.id, state!.session.id, 'photo_cash_out', playerId);
  const draft = useDraft<PhotoDraft>(key, { op_id: starting.binding.opId, amount: '0' });
  const placeholders = quickDenominations(currency, state!.session.big_blind_minor);

  useEffect(() => () => { if (imageUrl) URL.revokeObjectURL(imageUrl); }, [imageUrl]);

  function close() {
    if (saving) return;
    dispatch({ type: 'thaw' });
    open(null);
  }

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      dispatch({ type: 'unsupported', message: 'That file is not an image. Choose a photo taken at the table.' });
      return;
    }
    setLocalError('');
    setReading(true);
    try {
      const image = await readFile(file);
      const stacks = analyzeChipPixels(image.data.data, image.width, image.height);
      setImageUrl(previous => { if (previous) URL.revokeObjectURL(previous); return image.url; });
      if (!stacks.length) {
        dispatch({ type: 'noDetections', message: 'No chip stacks were found. Try a clearer photo from the side, or add stacks by hand.', photo: { width: image.width, height: image.height } });
      } else {
        dispatch({ type: 'detections', detections: stacks, currency, photo: { width: image.width, height: image.height } });
      }
    } catch (problem) {
      dispatch({ type: 'unsupported', message: problem instanceof Error ? problem.message : 'This photo could not be read' });
    } finally {
      setReading(false);
    }
  }

  function setText(line: PhotoCashoutLine, value: string) {
    if (photo.mode === 'color') dispatch({ type: 'colorDenomination', color: line.colorFamily, denomination: value });
    else dispatch({ type: 'denomination', id: line.id, denomination: value });
  }
  function applyQuick(line: PhotoCashoutLine, value: string) {
    const text = decimal(value, currency);
    if (photo.mode === 'color') dispatch({ type: 'colorDenomination', color: line.colorFamily, denomination: text });
    else dispatch({ type: 'denomination', id: line.id, denomination: text });
  }
  const activeStackIds = useMemo(() => new Set(photo.lines.map(line => line.stackId).filter((id): id is string => Boolean(id))), [photo.lines]);

  function focusLine(stackId: string) {
    const line = photo.lines.find(item => item.stackId === stackId);
    if (!line) return;
    const input = lineRefs.current[line.id];
    input?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    input?.focus({ preventScroll: true });
  }

  async function submit() {
    if (submitting.current || saving || !draft.ready) return;
    const problem = checkBinding(photo.binding, state!);
    if (problem) { dispatch({ type: 'fail', message: bindingMessage(problem, state!) }); return; }
    const plan = planCashout(photo, state!);
    if (!plan.ok) { dispatch({ type: 'fail', message: plan.error }); return; }
    submitting.current = true;
    setSaving(true);
    setLocalError('');
    dispatch({ type: 'freeze', currency });
    try {
      const occurred = photo.occurredAt ? new Date(photo.occurredAt).toISOString() : submittedAt({ started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now });
      const body: Record<string, unknown> = { op_id: photo.binding.opId, player_id: playerId, kind: 'cash_out', amount_minor: plan.entry.amount_minor, paid_now: plan.entry.paid_now, occurred_at: occurred };
      if (plan.entry.method) body.method = plan.entry.method;
      if (plan.entry.note) body.note = plan.entry.note;
      await draft.queue({ banker_id: banker!.id, session_id: state!.session.id, path: `/api/sessions/${state!.session.id}/entries`, body, label: `${entryLabels.cash_out} · ${money(plan.entry.amount_minor, currency)}`, draft_key: key });
      notify('Not saved yet');
      open(null);
    } catch (problem) {
      dispatch({ type: 'thaw' });
      submitting.current = false;
      setSaving(false);
      dispatch({ type: 'fail', message: problem instanceof Error ? problem.message : 'Could not save this cash-out' });
    }
  }

  const totalText = money(cashoutTotalText(photo.lines), currency);
  const confirmedTotalText = money(confirmableTotalText(photo.lines), currency);
  const unverifiedCount = unconfirmedCount(photo.lines);
  const countIssues = invalidCountCount(photo.lines);
  const invalidCount = invalidValueCount(photo.lines);
  const readyToReview = draft.ready && unverifiedCount === 0 && countIssues === 0 && invalidCount === 0 && photo.completenessConfirmed;
  const error = photo.error || localError;
  const captureLabel = reading ? 'Reading photo…' : 'Take photo';
  const captureInput = <input data-testid="photo-input-camera" className="sr-only" type="file" accept="image/*" capture="environment" aria-label="Take photo of the chip stacks" disabled={!draft.ready || reading} onChange={event => { void choose(event); }} />;
  const uploadInput = <input data-testid="photo-input-upload" className="sr-only" type="file" accept="image/*" aria-label="Attach an existing chip stack photo" disabled={!draft.ready || reading} onChange={event => { void choose(event); }} />;

  if (!player) return <Sheet title={title} close={close} leadingClose><p>The selected player is no longer at this table.</p></Sheet>;

  if (photo.phase === 'capture') {
    return <Sheet title={title} close={close} leadingClose className="photo-cashout">
      <div className="photo-fields money-fields">
        <p className="money-player" data-testid="photo-player">{player.display_name}</p>
        <p className="hint">Photos stay on this device and are never uploaded. Nothing is saved until you confirm.</p>
        <div className="photo-actions">
          <label className={`button-like primary${reading ? ' is-busy' : ''}`} aria-disabled={reading}>{captureLabel}{captureInput}</label>
          <label className="button-like">Attach existing photo{uploadInput}</label>
        </div>
        {error && <ErrorText text={error} />}
        {photo.photo && <button type="button" className="wide" data-testid="photo-add-by-hand" onClick={() => dispatch({ type: 'hand' })}>Add stacks by hand</button>}
        <button type="button" className="wide" data-testid="photo-manual-back" onClick={() => open({ kind: 'cash_out', player: playerId })}>Back to manual cash-out</button>
        <p className="hint">Line the camera up level with the stacks for an exact count. Unclear or hidden stacks always need a check.</p>
        {imageUrl && photo.detections.length === 0 && <img className="photo-preview" src={imageUrl} alt="Selected chip stacks" />}
      </div>
    </Sheet>;
  }

  if (photo.phase === 'review') {
    return <Sheet title={title} close={close} leadingClose className="photo-cashout">
      <form className="photo-form money-form" noValidate onSubmit={event => { event.preventDefault(); dispatch({ type: 'review' }); }}>
        <div className="photo-fields money-fields">
          <p className="money-player" data-testid="photo-player">{player.display_name}</p>
          <div className="photo-stage" style={{ aspectRatio: `${photo.photo?.width ?? 1} / ${photo.photo?.height ?? 1}` }}>
            <img className="photo-frame" src={imageUrl} alt="Chip stacks with numbered detections" />
            <StackOverlay stacks={photo.detections} width={photo.photo?.width ?? 1} height={photo.photo?.height ?? 1} active={activeStackIds} onFocus={focusLine} />
          </div>
          <div className="photo-mode segmented" role="radiogroup" aria-label="Denomination assignment">
            <button type="button" role="radio" aria-checked={photo.mode === 'stack'} aria-pressed={photo.mode === 'stack'} data-testid="photo-mode-stack" onClick={() => dispatch({ type: 'mode', mode: 'stack' })}>By stack</button>
            <button type="button" role="radio" aria-checked={photo.mode === 'color'} aria-pressed={photo.mode === 'color'} data-testid="photo-mode-color" onClick={() => dispatch({ type: 'mode', mode: 'color' })}>By color</button>
          </div>
          <p className="hint">{photo.mode === 'stack' ? 'Each stack keeps its own chip value.' : 'Changing one stack sets the same value for every stack of its color.'}</p>
          <ul className="chip-lines" aria-label="Detected chip stacks">
            {photo.lines.map((line, index) => <LineRow key={line.id} line={line} index={index} currency={currency} colorMode={photo.mode === 'color'} quick={placeholders} onChangeDenomination={value => setText(line, value)} onQuick={value => applyQuick(line, value)} onCount={count => dispatch({ type: 'count', id: line.id, count })} onConfirmCount={() => dispatch({ type: 'confirmCount', id: line.id })} onRemove={() => dispatch({ type: 'remove', id: line.id })} onFocusRef={element => { if (element) lineRefs.current[line.id] = element; else delete lineRefs.current[line.id]; }} />)}
          </ul>
          <button type="button" className="wide" data-testid="photo-add-missed" onClick={() => dispatch({ type: 'add' })}>Add missed stack</button>
          <label className="photo-completeness"><input type="checkbox" data-testid="photo-completeness" checked={photo.completenessConfirmed} onChange={event => dispatch({ type: 'completeness', confirmed: event.target.checked })} /><span><strong>Every stack is accounted for</strong><span className="hint">Check the photo for hidden or missed stacks. Detection alone cannot prove the stacks are complete.</span></span></label>
          <div className="photo-actions">
            <label className="button-like">Retake or choose another photo{uploadInput}</label>
            <button type="button" className="wide" data-testid="photo-manual-back" onClick={() => open({ kind: 'cash_out', player: playerId })}>Manual cash-out</button>
          </div>
          {photo.lines.some(line => line.needsVerification) && <div className="uncertain-note warning" role="status" data-testid="photo-uncertain"><strong>Check the flagged stacks</strong><span>{photo.lines.filter(line => line.needsVerification).map(line => `${line.label}: ${[...new Set(line.flags)].map(flag => FLAG_LABELS[flag] ?? flag).join(', ') || (line.source === 'manual' ? 'added by hand' : 'needs a check')}`).join(' · ')}</span></div>}
          {error && <ErrorText text={error} />}
        </div>
        <footer className="photo-actions-footer money-actions">
          <p className="photo-running-total" data-testid="photo-total">{readyToReview ? 'Confirmed total' : 'Photo estimate'} <strong>{totalText}</strong></p>
          {countIssues > 0 && <p className="photo-unverified warning" role="status" data-testid="photo-count-error">{countIssues === 1 ? '1 stack needs' : `${countIssues} stacks need`} a whole number of chips from 1 to {MAX_STACK_COUNT}. Fix the count or remove the stack.</p>}
          {invalidCount > 0 && <p className="photo-unverified warning" role="status" data-testid="photo-invalid-count">{invalidCount === 1 ? '1 stack needs' : `${invalidCount} stacks need`} a chip value above zero. Enter a value or remove the stack.</p>}
          {unverifiedCount > 0 && <p className="photo-unverified warning" role="status" data-testid="photo-unverified-count">{unverifiedCount === 1 ? '1 stack needs an explicit count and value confirmation and is not in the verified total.' : `${unverifiedCount} stacks need an explicit count and value confirmation and are not in the verified total.`} Confirm count and value, or remove.</p>}
          {unverifiedCount > 0 && confirmedTotalText !== totalText && <p className="hint" data-testid="photo-verified-total">Verified total {confirmedTotalText}</p>}
          {!photo.completenessConfirmed && <p className="hint" data-testid="photo-completeness-hint">Confirm that every stack is accounted for before reviewing.</p>}
          <button className="primary wide" data-testid="photo-review" disabled={!readyToReview}>Review cash-out</button>
        </footer>
      </form>
    </Sheet>;
  }

  return <Sheet title={title} close={close} leadingClose className="photo-cashout">
    <div className="photo-fields money-fields photo-confirm" data-testid="photo-confirm-step">
      <p className="money-player" data-testid="photo-player">{player.display_name}</p>
      <p className="hint">Confirm the exact chips returned to {player.display_name}. Nothing has been saved yet.</p>
      <ul className="confirm-lines">
        {photo.lines.map(line => <li key={line.id}><span>{line.label} <em className="confirm-source" data-testid={`confirm-source-${line.id}`}>{lineProvenance(line)}{line.needsVerification && line.countConfirmed && line.denominationConfirmed ? ' · flagged stack checked' : ''}</em></span><span data-testid={`confirm-line-${line.id}`}>{line.count} × {money(line.denomination, currency)}</span><strong>= {money(String(lineTotal(line)), currency)}</strong></li>)}
      </ul>
      <p className="confirm-total" data-testid="photo-total">Cash-out total <strong>{confirmedTotalText}</strong></p>
      {unverifiedCount > 0 && <div className="uncertain-note warning" role="alert" data-testid="photo-confirm-unverified"><strong>{unverifiedCount === 1 ? '1 stack is' : `${unverifiedCount} stacks are`} still unconfirmed</strong><span>Go back and explicitly confirm each count and value, or remove the stack, before confirming.</span></div>}
      <fieldset className="payment-methods payment-choice" aria-label="Payment method"><legend>Paid to player</legend><div><button type="button" aria-pressed={!photo.paidNow} onClick={() => dispatch({ type: 'payment', paidNow: false })}>Unpaid</button>{(['cash', 'venmo', 'zelle'] as const).map(method => <button key={method} type="button" aria-pressed={photo.paidNow && photo.method === method} onClick={() => dispatch({ type: 'payment', paidNow: true, method })}>{methodLabel(method)}</button>)}</div></fieldset>
      <label className="photo-note">Note<input data-testid="photo-note" value={photo.note} maxLength={500} onChange={event => dispatch({ type: 'note', note: event.target.value })} /></label>
      <label className="photo-note">Entry time<input type="datetime-local" step="1" data-testid="photo-time" value={photo.occurredAt} onChange={event => dispatch({ type: 'occurredAt', occurredAt: event.target.value })} /></label>
      {error && <ErrorText text={error} />}
      <div className="photo-confirm-actions">
        <button type="button" className="wide" data-testid="photo-back" disabled={saving} onClick={() => dispatch({ type: 'back' })}>Back to stacks</button>
        <button type="button" className="primary wide" data-testid="photo-confirm" disabled={saving || !draft.ready || unverifiedCount > 0 || countIssues > 0 || invalidCount > 0 || !photo.completenessConfirmed} onClick={() => { void submit(); }}>{saving ? 'Confirming…' : 'Confirm cash-out'}</button>
      </div>
    </div>
  </Sheet>;
}
