import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import {
  bindingMessage,
  cashoutTotalText,
  checkBinding,
  completeLineCount,
  countUnsupportedReason,
  stackCountUnsupported,
  confirmableTotalText,
  hugeTotal,
  initialPhotoCashout,
  MAX_STACK_COUNT,
  invalidCountCount,
  invalidValueCount,
  lineCountInvalid,
  lineFollowsColor,
  lineNeedsAction,
  lineValueInvalid,
  lineProvenance,
  lineTotal,
  photoCashoutReducer,
  planCashout,
  quickDenominations,
  unconfirmedCountCount,
  unconfirmedValueCount,
  unconfirmedCount,
  type ColorFamily,
  type DetectedStack,
  type PhotoCashoutLine,
} from '../../domain/photo-cashout';
import { defaultEntryInput, entryTimeBounds, submittedAt, validateEntryTime } from '../clock';
import { initialStageSize, planTagRail, type StageSize } from '../photo-cashout/badges';
import { analyzeChipPixels, MAX_DIMENSION } from '../photo-cashout/vision';
import { draftKey } from '../data';
import { effectiveEntries } from '../../domain/timing';
import { MAX_MINOR } from '../../domain/money';
import { amountPlaceholder, decimal, entryLabels, ErrorText, methodLabel, money, revealField, Sheet, useClient, useDraft, useEntryTime, useRevealError } from './common';
import { PlayerAvatar, SearchIcon, TrashIcon } from './ui';

type PhotoDraft = { op_id: string; amount_minor: string; paid_now: boolean; method: string | null; note: string; occurred_at: string; lines_sig: string; completeness: boolean };
const COLOR_LABELS: Record<ColorFamily, string> = { white: 'White', red: 'Red', green: 'Green', blue: 'Blue', black: 'Black', yellow: 'Yellow', mixed: 'Mixed colors', unknown: 'Unclear color' };
const FLAG_LABELS: Record<string, string> = {
  occluded: 'partly hidden',
  mixed_colors: 'mixed colors',
  low_contrast: 'low contrast',
  tilted: 'tilted view',
  reflection: 'glare or reflection',
  pitch_mismatch: 'uneven layer spacing',
  edge_cut: 'cut off by the frame',
  top_down: 'top-down view',
  unseparated: 'touching another stack',
  dark_stripes: 'dark body with light stripes',
  sparse_fill: 'fills only part of its outline',
  no_layers: 'no repeated chip layers',
  invalid_count: 'invalid photo count',
};

function flaggedStack(stack: DetectedStack | undefined): boolean {
  return Boolean(stack && (stack.flags.length > 0 || stack.confidence === 'low'));
}

function readFile(file: File): Promise<{ data: ImageData; width: number; height: number; url: string }> {
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (message: string) => { if (!settled) { settled = true; URL.revokeObjectURL(url); reject(new Error(message)); } };
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) { fail('This device cannot read photos in the browser'); return; }
    const draw = (width: number, height: number, drawable: CanvasImageSource) => {
      const limit = MAX_DIMENSION;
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

function stackChecked(stack: DetectedStack, line: PhotoCashoutLine | undefined) {
  return flaggedStack(stack) && Boolean(line?.countConfirmed && line.denominationConfirmed);
}

const COUNT_PROMPT = 'Enter the chip count for this stack.';
const VALUE_TOO_LARGE = 'Chip value is too large.';

function countAwaiting(line: PhotoCashoutLine) {
  return !line.countConfirmed && line.countText.trim() === '' && (!line.countError || line.countError === COUNT_PROMPT);
}

function countNeedsFix(line: PhotoCashoutLine) {
  return lineCountInvalid(line) && !countAwaiting(line) && (line.countText.trim() !== '' || (Boolean(line.countError) && line.source !== 'detected'));
}

function valueErrorText(line: PhotoCashoutLine) {
  return valueTooLarge(line) ? VALUE_TOO_LARGE : line.denominationError;
}

function lineBlocked(line: PhotoCashoutLine) {
  return countNeedsFix(line) || valueTooLarge(line) || lineTotal(line) > MAX_MINOR;
}

function stackTone(stack: DetectedStack, line: PhotoCashoutLine | undefined) {
  if (line && lineBlocked(line)) return ' is-danger';
  if (flaggedStack(stack) && !stackChecked(stack, line)) return ' is-uncertain';
  return flaggedStack(stack) ? ' is-checked' : '';
}

function tagMark(tone: string) {
  return tone === ' is-uncertain' || tone === ' is-danger' ? ' !' : '';
}

function flagReason(line: PhotoCashoutLine) {
  const text = [...new Set(line.flags)].map(flag => FLAG_LABELS[flag] ?? flag).join(', ');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function badgeLabel(stack: DetectedStack, line: PhotoCashoutLine | undefined): string {
  const color = COLOR_LABELS[stack.colorFamily].toLowerCase();
  if (stackCountUnsupported(stack)) {
    const reason = stack.flags.includes('unseparated') ? 'undecidable stack boundary' : countUnsupportedReason(stack) ?? 'unsupported chip count';
    if (!line) return `${stack.label}, ${reason}, removed from this cash-out`;
    if (lineCountInvalid(line)) return `Jump to ${stack.label}, ${reason}, enter the chip count`;
    return line.source === 'verified' ? `Jump to ${stack.label}, ${color}, verified ${line.count} chips` : `Jump to ${stack.label}, ${color}, edited to ${line.count} chips`;
  }
  const suffix = stack.confidence === 'high' ? '' : ', needs review';
  if (!line) return `${stack.label}, ${color}, photo suggestion ${stack.rawCount} chips${suffix}, removed from this cash-out`;
  const prefix = `Jump to ${stack.label}, ${color}`;
  if (lineCountInvalid(line)) return line.source === 'edited' ? `${prefix}, count needs fix (photo suggestion ${stack.rawCount} chips)${suffix}` : `${prefix}, photo suggestion ${stack.rawCount} chips, enter the chip count${suffix}`;
  if (line.source === 'verified') return `${prefix}, entered ${line.count} chips (photo suggestion ${stack.rawCount})${suffix}`;
  if (line.source === 'edited') return `${prefix}, edited to ${line.count} chips (photo suggestion ${stack.rawCount})${suffix}`;
  return `${prefix}, photo suggestion ${stack.rawCount} chips, enter the chip count${suffix}`;
}

function lineStatus(line: PhotoCashoutLine, rawCount: number, unsupportedReason: string | null) {
  const countInvalid = lineCountInvalid(line);
  if (line.flags.includes('unseparated')) return countInvalid
    ? 'Undecidable stack boundary · inspect the photo and enter the chip count, or add separate stacks by hand'
    : `Undecidable boundary reconciled · ${line.count} chips entered; check the photo for a missed second stack`;
  if (unsupportedReason && line.stackId) return countInvalid
    ? `${unsupportedReason} · inspect the photo and enter the chip count, or add separate stacks by hand`
    : `Unsupported photo count reconciled · ${line.source === 'verified' ? `verified ${line.count} chips` : `edited to ${line.count} chips`}`;
  if (line.source === 'manual') return 'Added by hand';
  if (line.source === 'verified') return `Count entered: ${line.count} chips (photo suggestion: ${rawCount})`;
  if (line.source === 'edited') return countInvalid ? `Check chip count (photo suggestion: ${rawCount})` : `Edited to ${line.count} chips (photo suggestion: ${rawCount})`;
  return `Photo suggestion: ${rawCount} chips · check the photo and enter the count`;
}

function valueTooLarge(line: PhotoCashoutLine) {
  return Boolean(line.denominationError?.endsWith(' or less.'));
}

function orderedStacks(stacks: DetectedStack[], selectedId: string | null) {
  return stacks.map((stack, index) => ({ stack, index })).sort((left, right) => (left.stack.id === selectedId ? 1 : 0) - (right.stack.id === selectedId ? 1 : 0));
}

function StackBoxes({ stacks, photo, active, linesByStackId, selectedId, boxRefs }: { stacks: DetectedStack[]; photo: { width: number; height: number }; active: Set<string>; linesByStackId: Map<string, PhotoCashoutLine>; selectedId: string | null; boxRefs?: RefObject<Record<string, SVGRectElement | null>> }) {
  return <svg className={`stack-boxes${selectedId ? ' has-selection' : ''}`} viewBox={`0 0 ${photo.width} ${photo.height}`} preserveAspectRatio="none" aria-hidden="true">
    {orderedStacks(stacks, selectedId).map(({ stack }) => {
      const state = `${active.has(stack.id) ? '' : ' is-removed'}${selectedId === stack.id ? ' is-selected' : selectedId ? ' is-dimmed' : ''}`;
      return <g key={stack.id}>
        <rect className={`stack-box-casing${state}`} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />
        <rect ref={boxRefs ? element => { boxRefs.current[stack.id] = element; } : undefined} className={`stack-box${stackTone(stack, linesByStackId.get(stack.id))}${state}`} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />
      </g>;
    })}
  </svg>;
}

function StackTagRail({ stacks, photo, stage, active, linesByStackId, prefix, selectedId, hidden }: { stacks: DetectedStack[]; photo: { width: number; height: number }; stage: StageSize; active: Set<string>; linesByStackId: Map<string, PhotoCashoutLine>; prefix: string; selectedId: string | null; hidden?: boolean }) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<number[]>([]);
  const plan = useMemo(() => planTagRail(stacks, photo, stage, { widths: measured }), [stacks, photo.width, photo.height, stage, measured]);
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail || hidden) return;
    const measure = () => {
      const widths = [...rail.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}-tag-"]`)].map(element => Math.ceil(element.getBoundingClientRect().width));
      if (widths.length !== stacks.length) return;
      setMeasured(current => current.length === widths.length && current.every((value, index) => value === widths[index]) ? current : widths);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    void document.fonts?.ready.then(measure).catch(() => {});
    return () => observer.disconnect();
  }, [stacks, stage.width, prefix, hidden]);
  return <div ref={railRef} className={`stack-tag-rail${plan.flow ? ' is-flow' : ''}`} aria-hidden="true" data-testid={`${prefix}-rail`}>
    {!hidden && plan.placements.map((placement, index) => {
      const stack = stacks[index];
      if (!stack) return null;
      const tone = stackTone(stack, linesByStackId.get(stack.id));
      const removed = !active.has(stack.id);
      const selected = selectedId === stack.id;
      return <span key={placement.id} className={`stack-tag${prefix === 'inspect' ? ' photo-inspect-tag' : ''}${tone}${removed ? ' is-removed' : ''}${selected ? ' is-selected' : ''}`} style={plan.flow ? undefined : { left: `${placement.x}px` }} aria-hidden="true" data-testid={`${prefix}-tag-${index + 1}`}>{`#${index + 1}${tagMark(tone)}`}</span>;
    })}
  </div>;
}

function inspectDetail(stack: DetectedStack, line: PhotoCashoutLine | undefined) {
  if (stackCountUnsupported(stack)) {
    const unseparated = stack.flags.includes('unseparated');
    const reason = unseparated ? 'undecidable stack boundary' : countUnsupportedReason(stack) ?? 'unsupported chip count';
    if (line && !lineCountInvalid(line)) return `entered ${line.count} chips · ${unseparated ? 'check the photo for a missed second stack' : reason}`;
    return `${reason} · enter the chip count`;
  }
  if (line && line.countConfirmed && !lineCountInvalid(line)) return `entered ${line.count} chips · photo suggestion ${stack.rawCount} chips`;
  const tone = stackTone(stack, line);
  return `photo suggestion ${stack.rawCount} chips · enter the chip count${tone === ' is-uncertain' ? ' · needs review' : tone === ' is-danger' ? ' · needs a fix' : ''}`;
}

function zoomFocus(stacks: DetectedStack[], photo: { width: number; height: number }): { x: number; y: number } {
  if (!stacks.length) return { x: 0.5, y: 0.5 };
  const left = Math.min(...stacks.map(stack => stack.bbox.x));
  const top = Math.min(...stacks.map(stack => stack.bbox.y));
  const right = Math.max(...stacks.map(stack => stack.bbox.x + stack.bbox.width));
  const bottom = Math.max(...stacks.map(stack => stack.bbox.y + stack.bbox.height));
  return { x: (left + right) / 2 / Math.max(1, photo.width), y: (top + bottom) / 2 / Math.max(1, photo.height) };
}

function PhotoInspector({ src, stacks, photo, active, linesByStackId, selectedId, onSelect, onClose }: { src: string; stacks: DetectedStack[]; photo: { width: number; height: number }; active: Set<string>; linesByStackId: Map<string, PhotoCashoutLine>; selectedId: string | null; onSelect: (stackId: string) => void; onClose: () => void }) {
  const [markers, setMarkers] = useState(true);
  const [slotHeight, setSlotHeight] = useState(0);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [figure, setFigure] = useState<StageSize>({ width: 1, height: 1 });
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const figureRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const showMarkers = markers && stacks.length > 0;
  const selection = stacks.find(stack => stack.id === selectedId) ?? null;
  const selectionIndex = selection ? stacks.indexOf(selection) : -1;

  useLayoutEffect(() => {
    const element = figureRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      setFigure(current => Math.abs(current.width - rect.width) < 0.5 && Math.abs(current.height - rect.height) < 0.5 ? current : { width: rect.width, height: rect.height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const frame = figureRef.current;
    if (!scroller || !frame) return;
    if (!zoomed) { scroller.scrollTo(0, 0); return; }
    const kept = stacks.filter(stack => active.has(stack.id));
    const focus = zoomFocus(selection ? [selection] : kept.length ? kept : stacks, photo);
    const view = scroller.getBoundingClientRect();
    const box = frame.getBoundingClientRect();
    const x = box.left - view.left + scroller.scrollLeft + focus.x * box.width;
    const y = box.top - view.top + scroller.scrollTop + focus.y * box.height;
    const maxLeft = scroller.scrollWidth - scroller.clientWidth;
    const maxTop = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollTo(Math.max(0, Math.min(maxLeft, x - scroller.clientWidth / 2)), Math.max(0, Math.min(maxTop, y - scroller.clientHeight / 2)));
  }, [zoomed, selectedId]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    function keyboard(event: globalThis.KeyboardEvent) {
      const panel = panelRef.current;
      if (!panel) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const fields = [...panel.querySelectorAll<HTMLElement>('button,[tabindex]')].filter(element => element.tabIndex >= 0 && !element.matches(':disabled,[aria-disabled="true"]') && !element.closest('[inert]') && element.getClientRects().length > 0);
      const first = fields[0], last = fields.at(-1);
      if (!first || !last) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const index = fields.indexOf(document.activeElement as HTMLElement);
      (event.shiftKey ? index <= 0 ? last : fields[index - 1] : index < 0 || index === fields.length - 1 ? first : fields[index + 1])?.focus();
    }
    window.addEventListener('keydown', keyboard, true);
    return () => window.removeEventListener('keydown', keyboard, true);
  }, []);

  return <div className="photo-inspect" role="dialog" aria-modal="true" aria-labelledby="photo-inspect-title" data-testid="photo-inspect" ref={panelRef}>
    <div className="photo-inspect-head">
      <h3 id="photo-inspect-title">Inspect photo</h3>
      <button type="button" className="photo-inspect-close" data-testid="photo-inspect-close" ref={closeRef} onClick={onClose}>Close</button>
    </div>
    <div className="photo-inspect-tools">
      {stacks.length > 0 && <button type="button" className="inspect-action" aria-pressed={markers} data-testid="photo-inspect-markers" onClick={() => { setSlotHeight(slotRef.current?.offsetHeight ?? 0); setMarkers(value => !value); }}>{markers ? 'Hide markers' : 'Show markers'}</button>}
      <button type="button" className="inspect-action" data-testid="photo-inspect-zoom" onClick={() => setZoomed(value => !value)}>{zoomed ? 'Fit to screen' : 'Zoom 2×'}</button>
    </div>
    {stacks.length > 0 && <div className="inspect-stack-slot" ref={slotRef} style={showMarkers ? undefined : { minHeight: `${slotHeight}px` }}>{showMarkers && <StackJumpBar stacks={stacks} active={active} linesByStackId={linesByStackId} selectedId={selectedId} onSelect={onSelect} prefix="inspect" label="Select stack" />}</div>}
    <div className="photo-inspect-pane" style={{ '--photo-ratio': String(photo.width / Math.max(1, photo.height)), '--inspect-rail': stacks.length > 0 ? '28px' : '0px' } as CSSProperties}>
      <div className={`photo-inspect-scroll${zoomed ? ' is-zoomed' : ''}`} ref={scrollRef} tabIndex={0} aria-label="Enlarged chip stack photo, scrollable" data-testid="photo-inspect-scroll">
        <div className="photo-inspect-frame">
          {stacks.length > 0 && <StackTagRail stacks={stacks} photo={photo} stage={figure} active={active} linesByStackId={linesByStackId} prefix="inspect" selectedId={selectedId} hidden={!showMarkers} />}
          <div className="photo-inspect-figure photo-inspect-stage" ref={figureRef} style={{ aspectRatio: `${photo.width} / ${photo.height}` }}>
            <img className="photo-frame" src={src} decoding="async" alt={showMarkers ? 'Chip stacks with numbered detections, enlarged for inspection' : 'Chip stacks, enlarged for inspection'} />
            {showMarkers && <div className="stack-overlay photo-inspect-markers" aria-hidden="true"><StackBoxes stacks={stacks} photo={photo} active={active} linesByStackId={linesByStackId} selectedId={selectedId} /></div>}
          </div>
        </div>
      </div>
    </div>
    <p className="photo-inspect-selection" role="status" aria-live="polite" data-testid="photo-inspect-selection">{selection ? <><strong>#{selectionIndex + 1} {selection.label}</strong> · {COLOR_LABELS[selection.colorFamily]} · {inspectDetail(selection, linesByStackId.get(selection.id))}</> : stacks.length ? 'Tap a numbered tag to highlight its stack.' : ''}</p>
    <p className="hint photo-inspect-note" data-testid="photo-inspect-note">{stacks.length === 0 ? 'Zoom in to count the chips before adding stacks by hand.' : markers ? 'Hide markers to check chip edges unobstructed.' : 'Markers hidden. Chip edges are unobstructed.'}</p>
  </div>;
}

function StackJumpBar({ stacks, active, linesByStackId, selectedId, onSelect, onFocus, badgeRef, prefix = 'stack', label = 'Jump to stack' }: { stacks: DetectedStack[]; active: Set<string>; linesByStackId: Map<string, PhotoCashoutLine>; selectedId: string | null; onSelect: (stackId: string) => void; onFocus?: (stackId: string) => void; badgeRef?: RefObject<HTMLButtonElement | null>; prefix?: string; label?: string }) {
  return <div className={`stack-jump${prefix === 'inspect' ? ' inspect-stack-bar' : ''}`}>
    <span className="stack-jump-label" id={`${prefix}-jump-label`}>{label}</span>
    <div className="stack-jump-bar" role="group" aria-labelledby={`${prefix}-jump-label`}>
      {stacks.map((stack, index) => {
        const line = linesByStackId.get(stack.id);
        const available = active.has(stack.id);
        const tone = stackTone(stack, line);
        const selected = selectedId === stack.id;
        return <button key={stack.id} type="button" ref={index === 0 ? badgeRef : undefined} className={`stack-badge stack-badge-pill${tone}${available ? '' : ' is-removed'}${selected ? ' is-selected' : ''}`} tabIndex={available ? 0 : -1} aria-disabled={!available} aria-pressed={selected} aria-label={badgeLabel(stack, line)} data-testid={`${prefix}-badge-${index + 1}`} onFocus={() => { if (available) onSelect(stack.id); }} onClick={available ? () => { onSelect(stack.id); onFocus?.(stack.id); } : undefined}>#{index + 1}{tagMark(tone)}</button>;
      })}
    </div>
  </div>;
}

function LineRow({ line, index, badge, currency, colorMode, flagged, marker, rawCount, unsupportedReason, selected, showQuick, showValueError, onActivate, onTouch, onChangeDenomination, onCount, onRemove, onQuick, quick, onFocusRef }: {
  line: PhotoCashoutLine;
  index: number;
  badge: number | null;
  currency: string;
  colorMode: boolean;
  flagged: boolean;
  marker: boolean;
  rawCount: number;
  unsupportedReason: string | null;
  selected: boolean;
  showQuick: boolean;
  showValueError: boolean;
  onActivate: () => void;
  onTouch: () => void;
  onChangeDenomination: (value: string) => void;
  onCount: (count: string) => void;
  onRemove: () => void;
  onQuick: (value: string) => void;
  quick: string[];
  onFocusRef: (element: HTMLInputElement | null) => void;
}) {
  const total = lineTotal(line);
  const tooLarge = total > MAX_MINOR || valueTooLarge(line);
  const totalText = money(String(total), currency);
  const countErrorId = `photo-line-count-error-${index + 1}`;
  const valueErrorId = `photo-line-value-error-${index + 1}`;
  const unsupported = Boolean(unsupportedReason && line.stackId) && !line.flags.includes('unseparated');
  const countInvalid = lineCountInvalid(line);
  const status = unsupported && countInvalid ? 'inspect the photo and enter the chip count, or add separate stacks by hand' : lineStatus(line, rawCount, unsupportedReason);
  const colorLabel = line.source === 'manual' ? '' : COLOR_LABELS[line.colorFamily];
  const awaiting = countAwaiting(line);
  const valueInvalid = lineValueInvalid(line);
  const incomplete = countInvalid || valueInvalid;
  const countUnclear = line.source === 'detected' && flagged && !line.countConfirmed;
  const danger = tooLarge || countNeedsFix(line);
  const attention = !danger && (awaiting || (flagged && lineNeedsAction(line)));
  const reason = line.flags.length > 0 && lineNeedsAction(line) ? unsupported ? unsupportedReason! : [...new Set(line.flags)].map(flag => FLAG_LABELS[flag] ?? flag).join(', ') : '';
  const showValueState = !tooLarge && line.denominationText.trim() !== '';
  const countEntered = line.countConfirmed && !countInvalid;
  const valueError = valueErrorText(line);
  return <li className={`chip-line${danger ? ' is-danger' : attention ? ' needs-verification' : ''}${selected ? ' is-selected' : ''}`} data-testid={`photo-line-${index + 1}`} onFocus={event => { if (event.target instanceof HTMLInputElement) onActivate(); }}>
    <div className="chip-line-main">
      <span className={`stack-index color-${line.colorFamily}${marker ? ' has-marker' : ''}${danger ? ' is-danger' : attention ? ' is-uncertain' : ''}`} aria-hidden="true">{badge ?? '+'}</span>
      <div className="value-field"><label className="denomination-field"><span className="sr-only">Value of one chip</span><input style={{ '--value-chars': Math.max(6, line.denominationText.length) } as CSSProperties} data-testid={`photo-line-denomination-${index + 1}`} aria-label={`${line.label} denomination in ${currency}`} aria-invalid={valueInvalid} aria-describedby={line.denominationError && showValueError ? valueErrorId : undefined} inputMode="decimal" autoComplete="off" placeholder={amountPlaceholder(currency)} value={line.denominationText} onChange={event => { onTouch(); onChangeDenomination(event.target.value); }} onBlur={onTouch} /></label></div>
      <span className="chip-line-op" aria-hidden="true">×</span>
      <div className="count-field">
        <div className={`count-stepper${countUnclear ? ' is-unclear' : ''}${awaiting ? ' is-awaiting' : ''}`} role="group" aria-label={`${line.label} chip count`}>
          <button type="button" aria-label={`Remove one chip from ${line.label}`} disabled={countInvalid || line.count <= 1} onClick={() => onCount(String(line.count - 1))}>−</button>
          <input ref={onFocusRef} id={`photo-line-input-${index + 1}`} data-testid={`photo-line-count-${index + 1}`} aria-label={`${line.label} chip count`} aria-invalid={countInvalid} aria-describedby={line.countError ? countErrorId : undefined} inputMode="numeric" pattern="[0-9]*" autoComplete="off" value={line.countText} onChange={event => onCount(event.target.value)} />
          <button type="button" aria-label={`Add one chip to ${line.label}`} disabled={countInvalid || line.count >= MAX_STACK_COUNT} onClick={() => onCount(String(line.count + 1))}>+</button>
        </div>
      </div>
      <div className={`count-caption${line.countError ? ' has-error' : ''}${awaiting ? ' is-prompt' : ''}`}>
        <span className={`count-state verification-state${countEntered ? ' is-verified' : ''}`} data-testid={`photo-line-count-state-${index + 1}`}><label className="count-label" htmlFor={`photo-line-input-${index + 1}`} data-testid={`photo-line-count-label-${index + 1}`}>Count</label> <span className={line.countError ? 'sr-only' : undefined}>{countEntered ? 'entered' : 'required'}</span></span>
        {line.countError && <p className="line-value-error count-error" id={countErrorId} role="status" data-testid={countErrorId}>{line.countError}</p>}
      </div>
      <span className="chip-line-op chip-line-equals" aria-hidden="true">=</span>
      <output className={`line-total${tooLarge ? ' is-too-large' : incomplete ? ' is-incomplete' : totalText.length > 8 ? ' is-long' : ''}`} data-testid={`photo-line-total-${index + 1}`} aria-label={tooLarge ? `${line.label} total too large` : incomplete ? `${line.label} total incomplete` : `${line.label} total ${totalText}`}>{tooLarge ? 'Too large' : incomplete ? '—' : totalText}</output>
    </div>
    {valueError && showValueError && <p className="line-value-error" id={valueErrorId} role="status" data-testid={valueErrorId}>{valueError}</p>}
    {showQuick && <div className="quick-amounts" aria-label={`${line.label} quick denominations`}>{quick.map(value => <button key={value} type="button" className={line.denomination === value ? 'is-active' : undefined} onClick={() => onQuick(value)}>{money(value, currency)}</button>)}</div>}
    <div className={line.needsVerification ? 'line-verification' : 'line-confirmation'} data-testid={`photo-line-verification-${index + 1}`}>
      <p className="line-flags"><strong id={`photo-line-label-${index + 1}`} className="sr-only">{line.label}</strong>{colorLabel ? `${colorLabel} · ` : ''}<span className="line-source" data-testid={`photo-line-source-${index + 1}`}>{lineProvenance(line)}</span>{colorMode && lineFollowsColor(line) ? ' · by color' : ''}{reason && <> · <span className="line-reason" data-testid={`photo-line-reason-${index + 1}`}>{reason}</span></>} · <span className="line-status">{status}</span>{showValueState && <> · <span className={`verification-state${line.denominationConfirmed ? ' is-verified' : ''}`} data-testid={`photo-line-value-state-${index + 1}`}>{line.denominationConfirmed ? 'Value verified' : 'Value not verified'}</span></>}</p>
      <button type="button" className="icon-button chip-remove" aria-label={`Remove ${line.label}`} title="Remove" data-testid={`photo-line-remove-${index + 1}`} onClick={onRemove}><TrashIcon /></button>
    </div>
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
  const [saving, setSaving] = useState(false);
  const [activeLineId, setActiveLineId] = useState<string | null>(null);
  const [touchedDenominations, setTouchedDenominations] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewAttempted, setReviewAttempted] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const inspectOpenRef = useRef<HTMLButtonElement | null>(null);
  const restoreInspectFocus = useRef(false);
  const [draftConflict, setDraftConflict] = useState(false);
  const cashoutIds = useRef<Set<string> | null>(null);
  const submitting = useRef(false);
  const mountedRef = useRef(true);
  const photoRequestRef = useRef(0);
  const lineRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const modeRefs = useRef<Record<'stack' | 'color', HTMLButtonElement | null>>({ stack: null, color: null });
  const reviewRef = useRef<HTMLButtonElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const addMissedRef = useRef<HTMLButtonElement | null>(null);
  const pendingRowFocus = useRef<number | null>(null);
  const lastPhase = useRef(photo.phase);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fieldsRef = useRef<HTMLDivElement | null>(null);
  const linesRef = useRef<HTMLDivElement | null>(null);
  const firstBadgeRef = useRef<HTMLButtonElement | null>(null);
  const [stage, setStage] = useState<StageSize>(() => initialStageSize(photo.photo ?? undefined));
  const [selectedStackId, setSelectedStackId] = useState<string | null>(null);
  const [timeError, setTimeError] = useState('');
  const timeRef = useRef<HTMLInputElement | null>(null);
  const extraRef = useRef<HTMLDetailsElement | null>(null);
  useRevealError('photo-time-error', timeError);
  const key = draftKey(banker!.id, state!.session.id, 'photo_cash_out', playerId);
  const initialDraft = useMemo<PhotoDraft>(() => ({ op_id: starting.binding.opId, amount_minor: '0', paid_now: false, method: null, note: '', occurred_at: '', lines_sig: '', completeness: false }), []);
  const draft = useDraft<PhotoDraft>(key, initialDraft, { requireConflictReview: true });
  const overflow = hugeTotal(photo.lines);
  const linesSignature = photo.lines.map(line => [line.id, line.count, line.denomination, line.countConfirmed, line.denominationConfirmed, line.source, line.label].join(':')).join('|');
  const draftSnapshot = { amount_minor: overflow ? '0' : confirmableTotalText(photo.lines), paid_now: photo.paidNow, method: photo.method ?? null, note: photo.note, occurred_at: photo.occurredAt, lines_sig: linesSignature, completeness: photo.completenessConfirmed };
  const draftSignature = JSON.stringify(draftSnapshot);
  const placeholders = quickDenominations(currency, state!.session.big_blind_minor);

  useEffect(() => () => { if (imageUrl) URL.revokeObjectURL(imageUrl); }, [imageUrl]);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; photoRequestRef.current += 1; };
  }, []);

  useEffect(() => {
    const previous = lastPhase.current;
    lastPhase.current = photo.phase;
    if (photo.phase === 'confirm' && previous !== 'confirm') {
      if (fieldsRef.current) fieldsRef.current.scrollTop = 0;
      backRef.current?.focus({ preventScroll: true });
      return;
    }
    if (photo.phase === 'review' && previous === 'capture') {
      if (fieldsRef.current) fieldsRef.current.scrollTop = 0;
      if (linesRef.current) linesRef.current.scrollTop = 0;
      const target = firstBadgeRef.current ?? modeRefs.current[photo.mode] ?? (photo.lines.length ? lineRefs.current[photo.lines[0]!.id] : addMissedRef.current);
      target?.focus({ preventScroll: true });
      return;
    }
    if (photo.phase === 'review' && previous === 'confirm') {
      const target = reviewRef.current && !reviewRef.current.disabled ? reviewRef.current : addMissedRef.current;
      target?.focus({ preventScroll: true });
    }
  }, [photo.phase]);

  useLayoutEffect(() => {
    if (photo.phase !== 'review' || !imageUrl) return;
    if (fieldsRef.current) fieldsRef.current.scrollTop = 0;
    if (linesRef.current) linesRef.current.scrollTop = 0;
  }, [imageUrl, photo.phase === 'review']);

  useEffect(() => {
    if (photo.phase === 'capture') return;
    if (!draft.ready || draft.reviewRequired || saving) return;
    const saved = JSON.stringify({ amount_minor: draft.value.amount_minor, paid_now: draft.value.paid_now, method: draft.value.method, note: draft.value.note, occurred_at: draft.value.occurred_at, lines_sig: draft.value.lines_sig, completeness: draft.value.completeness });
    if (saved === draftSignature) return;
    draft.update({ ...draft.value, ...draftSnapshot });
  }, [draftSignature, draft.ready, draft.reviewRequired, saving, photo.phase]);

  const playerCashouts = useMemo(() => new Set(effectiveEntries(state!.entries).filter(entry => entry.kind === 'cash_out' && entry.player_id === playerId).map(entry => entry.id)), [state!.entries, playerId]);

  useEffect(() => {
    if (!cashoutIds.current) { cashoutIds.current = playerCashouts; return; }
    if (saving) return;
    for (const id of playerCashouts) if (!cashoutIds.current.has(id)) { setDraftConflict(true); return; }
  }, [playerCashouts, saving]);

  useEffect(() => {
    const removed = pendingRowFocus.current;
    if (removed === null) return;
    pendingRowFocus.current = null;
    if (photo.phase !== 'review') return;
    if (!photo.lines.length) { addMissedRef.current?.focus({ preventScroll: true }); return; }
    const target = photo.lines[Math.min(removed, photo.lines.length - 1)]!;
    lineRefs.current[target.id]?.focus({ preventScroll: true });
  }, [photo.lines, photo.phase]);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      setStage(current => Math.abs(current.width - rect.width) < 0.5 && Math.abs(current.height - rect.height) < 0.5 ? current : { width: rect.width, height: rect.height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [photo.phase, photo.photo?.width, photo.photo?.height]);

  useEffect(() => { setInspecting(false); }, [photo.phase, imageUrl]);

  function closeInspector() {
    restoreInspectFocus.current = true;
    setInspecting(false);
  }

  function close() {
    if (saving) return;
    photoRequestRef.current += 1;
    dispatch({ type: 'thaw' });
    open(null);
  }

  function continueDraft() {
    draft.acknowledgeReview();
    cashoutIds.current = playerCashouts;
    setDraftConflict(false);
    setLocalError('');
    dispatch({ type: 'fail', message: '' });
  }

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const requestId = ++photoRequestRef.current;
    setLocalError('');
    setTouchedDenominations(new Set());
    setReviewAttempted(false);
    setImageUrl(previous => { if (previous) URL.revokeObjectURL(previous); return ''; });
    if (!file.type.startsWith('image/')) {
      dispatch({ type: 'unsupported', message: 'That file is not an image. Choose a photo taken at the table.', requestId });
      return;
    }
    dispatch({ type: 'beginPhoto', requestId });
    let image: Awaited<ReturnType<typeof readFile>> | null = null;
    try {
      image = await readFile(file);
      if (!mountedRef.current || requestId !== photoRequestRef.current) { URL.revokeObjectURL(image.url); return; }
      const stacks = analyzeChipPixels(image.data.data, image.width, image.height);
      setImageUrl(image.url);
      if (!stacks.length) {
        dispatch({ type: 'noDetections', message: 'Could not read clear stacks from this photo. Hold the camera level with the side of separated stacks, avoid glossy table glare, or add stacks by hand.', photo: { width: image.width, height: image.height }, requestId });
      } else {
        dispatch({ type: 'detections', detections: stacks, currency, photo: { width: image.width, height: image.height }, requestId });
      }
    } catch (problem) {
      if (image) URL.revokeObjectURL(image.url);
      if (mountedRef.current && requestId === photoRequestRef.current) dispatch({ type: 'unsupported', message: problem instanceof Error ? problem.message : 'This photo could not be read', requestId });
    }
  }

  function setText(line: PhotoCashoutLine, value: string) {
    if (photo.mode === 'color' && lineFollowsColor(line)) dispatch({ type: 'colorDenomination', color: line.colorFamily, denomination: value });
    else dispatch({ type: 'denomination', id: line.id, denomination: value });
  }
  function applyQuick(line: PhotoCashoutLine, value: string) {
    const text = decimal(value, currency);
    if (photo.mode === 'color' && lineFollowsColor(line)) dispatch({ type: 'colorDenomination', color: line.colorFamily, denomination: text });
    else dispatch({ type: 'denomination', id: line.id, denomination: text });
  }
  const activeStackIds = useMemo(() => new Set(photo.lines.map(line => line.stackId).filter((id): id is string => Boolean(id))), [photo.lines]);

  function focusLine(stackId: string) {
    const line = photo.lines.find(item => item.stackId === stackId);
    if (!line) return;
    const input = lineRefs.current[line.id];
    if (!input) return;
    input.focus({ preventScroll: true });
    requestAnimationFrame(() => (input.closest('li') ?? input).scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }

  function touchDenomination(id: string) {
    setTouchedDenominations(current => current.has(id) ? current : new Set(current).add(id));
  }

  function moveMode(event: KeyboardEvent<HTMLButtonElement>, mode: 'stack' | 'color') {
    const order = ['stack', 'color'] as const;
    const index = order.indexOf(mode);
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown'
      ? order[(index + 1) % order.length]
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? order[(index + order.length - 1) % order.length]
        : event.key === 'Home'
          ? order[0]
          : event.key === 'End'
            ? order[order.length - 1]
            : undefined;
    if (!next) return;
    event.preventDefault();
    dispatch({ type: 'mode', mode: next });
    modeRefs.current[next]?.focus();
  }

  async function submit() {
    if (submitting.current || saving || !draft.ready || draft.reviewRequired || draftConflict || overflow) return;
    const problem = checkBinding(photo.binding, state!);
    if (problem) { dispatch({ type: 'fail', message: bindingMessage(problem, state!) }); return; }
    const plan = planCashout(photo, state!);
    if (!plan.ok) { dispatch({ type: 'fail', message: plan.error }); return; }
    const timeProblem = validateEntryTime(photo.occurredAt, timeWindow);
    if (timeProblem) { setTimeError(timeProblem); if (extraRef.current) extraRef.current.open = true; timeRef.current?.focus({ preventScroll: true }); revealField('photo-time-error'); return; }
    submitting.current = true;
    setSaving(true);
    setLocalError('');
    dispatch({ type: 'freeze', currency });
    try {
      const occurred = photo.occurredAt ? new Date(photo.occurredAt).toISOString() : submittedAt({ started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now });
      const body: Record<string, unknown> = { op_id: draft.value.op_id, player_id: playerId, kind: 'cash_out', amount_minor: plan.entry.amount_minor, paid_now: plan.entry.paid_now, occurred_at: occurred };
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

  const totalText = overflow ? '' : money(cashoutTotalText(photo.lines), currency);
  const confirmedTotalText = overflow ? '' : money(confirmableTotalText(photo.lines), currency);
  const completeCount = completeLineCount(photo.lines);
  const allLinesComplete = photo.lines.length > 0 && completeCount === photo.lines.length;
  const unverifiedCount = unconfirmedCount(photo.lines);
  const countIssues = invalidCountCount(photo.lines);
  const invalidCount = invalidValueCount(photo.lines);
  const verifiedReady = photo.lines.length > 0 && !overflow && draft.ready && unverifiedCount === 0 && countIssues === 0 && invalidCount === 0 && photo.completenessConfirmed;
  const countPending = unconfirmedCountCount(photo.lines);
  const readyToReview = verifiedReady && !draft.reviewRequired && !draftConflict;
  const valuePending = unconfirmedValueCount(photo.lines);
  const error = photo.error || localError;
  const conflict = draft.reviewRequired || draftConflict;
  const invalidCountLine = photo.lines.find(line => lineCountInvalid(line));
  const tooLargeLine = photo.lines.find(valueTooLarge);
  const stackById = new Map(photo.detections.map(stack => [stack.id, stack]));
  const paneError = draft.error || (overflow && error === 'The cash-out total is too large' ? '' : error);
  const lineFlagged = (line: PhotoCashoutLine) => line.source === 'manual' || line.flags.length > 0 || flaggedStack(line.stackId ? stackById.get(line.stackId) : undefined);
  const quickLineId = activeLineId && photo.lines.some(line => line.id === activeLineId) ? activeLineId : photo.lines[0]?.id;
  const totalLabel = photo.lines.length === 0 ? 'No stacks' : overflow ? 'Total too large' : !allLinesComplete ? `Subtotal (${completeCount} of ${photo.lines.length} ${photo.lines.length === 1 ? 'stack' : 'stacks'})` : conflict && verifiedReady ? 'Cash-out total' : readyToReview ? 'Confirmed total' : 'Unconfirmed total';
  const blocker = photo.lines.length === 0
    ? { testId: 'photo-no-stacks', text: 'Add at least one stack.' }
    : overflow
    ? { testId: 'photo-total-overflow', text: 'The cash-out total is too large.' }
    : countIssues > 0
    ? { testId: 'photo-count-error', text: countIssues === 1 ? `${invalidCountLine?.label ?? 'Stack 1'}: ${invalidCountLine?.countError ?? `Enter a whole number of chips from 1 to ${MAX_STACK_COUNT}.`}` : `Fix chip counts on ${countIssues} stacks (1–${MAX_STACK_COUNT}).` }
    : tooLargeLine
    ? { testId: 'photo-invalid-count', text: `${tooLargeLine.label}: chip value is too large.` }
    : invalidCount > 0
      ? { testId: 'photo-invalid-count', text: invalidCount === 1 ? 'Enter a chip value for 1 stack.' : `Enter chip values for ${invalidCount} stacks.` }
      : countPending > 0
        ? { testId: 'photo-unverified-count', text: countPending === 1 ? 'Confirm the count on 1 stack.' : `Confirm counts on ${countPending} stacks.` }
        : valuePending > 0
          ? { testId: 'photo-unverified-count', text: valuePending === 1 ? 'Confirm the value on 1 stack.' : `Confirm values on ${valuePending} stacks.` }
          : !photo.completenessConfirmed
            ? { testId: 'photo-completeness-hint', text: 'Check “Every stack is accounted for”.' }
            : null;
  const selectedId = photo.detections.some(stack => stack.id === selectedStackId) ? selectedStackId : null;
  const linesByStackId = useMemo(() => new Map(photo.lines.filter(line => line.stackId).map(line => [line.stackId!, line])), [photo.lines]);
  const flaggedStacks = photo.detections.flatMap((stack, index) => {
    const line = linesByStackId.get(stack.id);
    return line && lineFlagged(line) && !line.countConfirmed ? [{ stack, line, badge: index + 1 }] : [];
  });
  const firstFlag = flaggedStacks[0];
  const firstFlagBlocked = Boolean(firstFlag && lineBlocked(firstFlag.line));
  const jumpReason = !firstFlag ? '' : lineCountInvalid(firstFlag.line) ? 'Enter count' : firstFlagBlocked ? 'Too large' : firstFlag.line.source === 'detected' ? 'Count unclear' : 'Confirm count';
  const reconciledLine = photo.lines.find(line => line.flags.includes('unseparated') && !lineCountInvalid(line));
  const defaultTime = useMemo(() => photo.phase === 'confirm' ? defaultEntryInput({ started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now }) : '', [photo.phase]);
  const entryTime = useEntryTime(photo.occurredAt, defaultTime, occurredAt => dispatch({ type: 'occurredAt', occurredAt }));
  const timeWindow = { started_at: state!.session.started_at, ended_at: state!.session.ended_at, server_now: state!.server_now, chip: true };
  // Keep min/max attributes stable while editing so Chromium does not reset native datetime-local segments when the clock crosses a second boundary.
  const timeBounds = useMemo(() => entryTimeBounds(timeWindow), [state!.session.started_at, state!.session.ended_at, photo.phase]);
  const paymentText = photo.paidNow ? methodLabel(photo.method ?? 'cash') : 'Unpaid';
  const noDetections = Boolean(photo.photo) && photo.detections.length === 0 && !photo.loadingPhoto;
  const captureLabel = photo.loadingPhoto ? 'Reading photo…' : 'Take photo';
  const captureInput = <input data-testid="photo-input-camera" className="sr-only" type="file" accept="image/*" capture="environment" aria-label={photo.phase === 'capture' ? 'Take photo of the chip stacks' : 'Retake photo of the chip stacks'} disabled={!draft.ready || saving} onChange={event => { void choose(event); }} />;
  const uploadInput = <input data-testid="photo-input-upload" className="sr-only" type="file" accept="image/*" aria-label={photo.phase === 'capture' ? 'Attach existing chip stack photo' : 'Choose another chip stack photo'} disabled={!draft.ready || saving} onChange={event => { void choose(event); }} />;

  useLayoutEffect(() => {
    const controls = inspectOpenRef.current?.closest('.sheet')?.querySelector('.sheet-controls');
    for (const element of [...(controls?.children ?? [])] as HTMLElement[]) {
      if (element.classList.contains('photo-inspect')) continue;
      element.inert = inspecting;
      if (inspecting) element.setAttribute('aria-hidden', 'true');
      else element.removeAttribute('aria-hidden');
    }
    if (!inspecting && restoreInspectFocus.current) {
      restoreInspectFocus.current = false;
      inspectOpenRef.current?.focus({ preventScroll: true });
    }
  }, [inspecting, photo.phase]);

  if (!player) return <Sheet title={title} close={close} leadingClose><p>The selected player is no longer at this table.</p></Sheet>;

  if (photo.phase === 'capture') {
    return <Sheet title={title} close={close} leadingClose className="photo-cashout">
      <div className="photo-form money-form">
        <div className="photo-fields money-fields">
          <div className="money-who"><PlayerAvatar name={player.display_name} /><p className="money-player" data-testid="photo-player">{player.display_name}</p></div>
          <p className="hint">Photos stay on this device and are never uploaded. Nothing is saved until you confirm.</p>
          <div className="photo-actions">
            <label className={`button-like primary${photo.loadingPhoto ? ' is-busy' : ''}`} aria-busy={photo.loadingPhoto}>{captureLabel}{captureInput}</label>
            <label className="button-like">Attach existing photo{uploadInput}</label>
          </div>
          {photo.loadingPhoto && <p className="hint" role="status" data-testid="photo-loading">Reading the photo. Stacks stay cleared until it finishes.</p>}
          {draft.error ? <ErrorText text={draft.error} /> : error && (noDetections ? <p className="warning photo-retake" role="alert">{error}</p> : <ErrorText text={error} />)}
          {photo.photo && <>
            {photo.detections.length === 0 && <p className="hint photo-no-detection-hint" data-testid="photo-no-detection-hint">Inspect the photo to count chips, add stacks by hand, or go back to manual cash-out.</p>}
            {imageUrl && photo.detections.length === 0 && <div className="photo-preview-row"><button type="button" className="photo-inspect-open" data-testid="photo-inspect-open" ref={inspectOpenRef} aria-haspopup="dialog" aria-expanded={inspecting} onClick={() => setInspecting(true)}>Inspect photo</button><img className="photo-preview" src={imageUrl} alt="Selected chip stacks" onClick={() => setInspecting(true)} /></div>}
            <button type="button" className="wide" data-testid="photo-add-by-hand" onClick={() => dispatch({ type: 'hand' })}>Add stacks by hand</button>
          </>}
          <button type="button" className="wide" data-testid="photo-manual-back" onClick={() => open({ kind: 'cash_out', player: playerId })}>Back to manual cash-out</button>
          <p className="hint">Line the camera up level with the stacks for an exact count. Unclear or hidden stacks always need a check.</p>
        </div>
      </div>
      {inspecting && imageUrl && <PhotoInspector src={imageUrl} stacks={photo.detections} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} active={activeStackIds} linesByStackId={linesByStackId} selectedId={selectedId} onSelect={setSelectedStackId} onClose={closeInspector} />}
    </Sheet>;
  }

  if (photo.phase === 'review') {
    return <Sheet title={title} close={close} leadingClose className="photo-cashout">
      <form className="photo-form money-form" noValidate onSubmit={event => { event.preventDefault(); setReviewAttempted(true); if (conflict) return; dispatch({ type: 'review' }); }} onKeyDown={event => { if (event.key === 'Enter' && event.target instanceof HTMLInputElement) setReviewAttempted(true); }}>
        <div className="photo-fields money-fields photo-review" ref={fieldsRef}>
          <div className="photo-review-bar">
            <div className="money-who"><PlayerAvatar name={player.display_name} size="sm" /><p className="money-player" data-testid="photo-player" title={player.display_name}>{player.display_name}</p></div>
            <div className="photo-mode segmented" role="radiogroup" aria-label="Denomination assignment">
              <button type="button" role="radio" aria-checked={photo.mode === 'stack'} tabIndex={photo.mode === 'stack' ? 0 : -1} ref={element => { modeRefs.current.stack = element; }} data-testid="photo-mode-stack" onClick={() => dispatch({ type: 'mode', mode: 'stack' })} onKeyDown={event => moveMode(event, 'stack')}>By stack</button>
              <button type="button" role="radio" aria-checked={photo.mode === 'color'} tabIndex={photo.mode === 'color' ? 0 : -1} ref={element => { modeRefs.current.color = element; }} data-testid="photo-mode-color" onClick={() => dispatch({ type: 'mode', mode: 'color' })} onKeyDown={event => moveMode(event, 'color')}>By color</button>
            </div>
          </div>
          <div className="photo-review-media">
            <div className="photo-stage-figure" style={{ '--photo-ratio': String((photo.photo?.width ?? 1) / (photo.photo?.height ?? 1)) } as CSSProperties}>
              {photo.detections.length > 0 && <StackTagRail stacks={photo.detections} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} stage={stage} active={activeStackIds} linesByStackId={linesByStackId} prefix="stack" selectedId={selectedId} />}
              <div className="photo-stage">
                <div className="photo-stage-image" ref={stageRef} style={{ aspectRatio: `${photo.photo?.width ?? 1} / ${photo.photo?.height ?? 1}` }}>
                  <img className="photo-frame" src={imageUrl} alt="Chip stacks with numbered detections" decoding="async" onClick={() => setInspecting(true)} />
                  <div className="stack-overlay" role="group" aria-label={`${photo.detections.length} detected chip stacks`}><StackBoxes stacks={photo.detections} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} active={activeStackIds} linesByStackId={linesByStackId} selectedId={selectedId} /></div>
                </div>
              </div>
            </div>
            <div className={`photo-review-caption${firstFlag ? ' has-flag' : ''}`}>
              {firstFlag && <button type="button" className={`flag-jump${firstFlagBlocked ? ' is-danger' : ''}`} data-testid="photo-flag-jump" aria-label={`Jump to ${firstFlag.line.label}, ${jumpReason.toLowerCase()}${flaggedStacks.length > 1 ? `, ${flaggedStacks.length - 1} more flagged` : ''}`} onClick={() => { setSelectedStackId(firstFlag.stack.id); focusLine(firstFlag.stack.id); }}><span className="flag-jump-mark" aria-hidden="true">!</span>Check #{firstFlag.badge}{flaggedStacks.length > 1 && <span className="flag-jump-more"> +{flaggedStacks.length - 1}</span>}<span className="flag-jump-reason"> · {jumpReason}</span></button>}
              {photo.detections.length > 0 && <StackJumpBar stacks={photo.detections} active={activeStackIds} linesByStackId={linesByStackId} selectedId={selectedId} onSelect={setSelectedStackId} onFocus={focusLine} badgeRef={firstBadgeRef} />}
              <button type="button" className="photo-inspect-open" data-testid="photo-inspect-open" ref={inspectOpenRef} aria-label="Inspect photo" aria-haspopup="dialog" aria-expanded={inspecting} onClick={() => setInspecting(true)}><SearchIcon /><span className="inspect-word">Inspect</span><span className="inspect-word-long"> photo</span></button>
              <p className="hint photo-review-hints">{photo.detections.length > 0 && <span className="photo-badge-hint">Tags match the outlines. Tap a number to open its row.</span>} <span className="photo-mode-hint">{photo.mode === 'stack' ? 'Each stack keeps its own chip value.' : 'Same value for each chip color.'}</span></p>
            </div>
            <p className="photo-estimate-note" data-testid="photo-estimate-note">Photo counts are estimates. Check each one.</p>
          </div>
          <div className="photo-review-lines" ref={linesRef}>
            {photo.lines.length > 0 && <div className="chip-lines-head" aria-hidden="true"><span className="chip-lines-head-value">Denomination</span><span className="chip-lines-head-count">Count</span><span className="chip-lines-head-total">Subtotal</span></div>}
            <ul className="chip-lines" aria-label="Detected chip stacks">
              {photo.lines.map((line, index) => {
                const stackIndex = line.stackId ? photo.detections.findIndex(stack => stack.id === line.stackId) : -1;
                const stack = stackIndex >= 0 ? photo.detections[stackIndex] : undefined;
                return <LineRow key={line.id} line={line} index={index} badge={stackIndex >= 0 ? stackIndex + 1 : null} flagged={lineFlagged(line)} marker={stackIndex >= 0} rawCount={stack?.rawCount ?? line.count} unsupportedReason={stack && stackCountUnsupported(stack) ? countUnsupportedReason(stack) : null} selected={Boolean(line.stackId && selectedId === line.stackId)} showQuick={line.id === quickLineId} showValueError={touchedDenominations.has(line.id) || line.denominationText.trim() !== '' || line.source === 'manual' || reviewAttempted} onActivate={() => { setActiveLineId(line.id); if (line.stackId) setSelectedStackId(line.stackId); }} onTouch={() => touchDenomination(line.id)} currency={currency} colorMode={photo.mode === 'color'} quick={placeholders} onChangeDenomination={value => setText(line, value)} onQuick={value => { setActiveLineId(line.id); applyQuick(line, value); }} onCount={count => dispatch({ type: 'count', id: line.id, count })} onRemove={() => { pendingRowFocus.current = index; dispatch({ type: 'remove', id: line.id }); }} onFocusRef={element => { if (element) lineRefs.current[line.id] = element; else delete lineRefs.current[line.id]; }} />;
              })}
            </ul>
            <button type="button" className="wide" data-testid="photo-add-missed" ref={addMissedRef} onClick={() => dispatch({ type: 'add' })}>Add missed stack</button>
            <label className="photo-completeness"><input type="checkbox" data-testid="photo-completeness" checked={photo.completenessConfirmed} onChange={event => dispatch({ type: 'completeness', confirmed: event.target.checked })} /><span><strong>Every stack is accounted for</strong><span className="hint" data-testid="photo-completeness-help">{reconciledLine ? `${reconciledLine.count} chips entered for ${reconciledLine.label}. Check the photo for a missed second stack.` : <>Check the photo for hidden or missed stacks.<span className="completeness-extra"> Detection alone cannot prove the stacks are complete.</span></>}</span></span></label>
            {!conflict && paneError && <ErrorText text={paneError} />}
          </div>
          <div className="photo-actions photo-secondary-actions">
            <label className="button-like" aria-disabled={!draft.ready || saving || undefined}>Retake photo{captureInput}</label>
            <label className="button-like" aria-disabled={!draft.ready || saving || undefined}>Choose another photo{uploadInput}</label>
            <button type="button" className="photo-manual" data-testid="photo-manual-back" onClick={() => open({ kind: 'cash_out', player: playerId })}>Manual cash-out</button>
          </div>
        </div>
        <footer className="photo-actions-footer money-actions">
          <p className="photo-running-total" data-testid="photo-total">{totalLabel} <strong>{photo.lines.length === 0 || overflow || (!allLinesComplete && completeCount === 0) ? '—' : totalText}</strong></p>
          {blocker && <p className={`photo-blocker ${blocker.testId === 'photo-total-overflow' || blocker.testId === 'photo-count-error' ? 'error' : 'warning'}`} role="status" data-testid={blocker.testId}>{blocker.text}</p>}
          {conflict && <div className="uncertain-note warning photo-conflict" role="alert" data-testid="photo-draft-conflict"><strong>This cash-out changed in another tab</strong><span>Another tab changed this cash-out. Check the ledger, then continue with this draft or start over.</span><button type="button" className="wide" onClick={continueDraft}>Continue with this draft</button></div>}
          <button className="primary wide" data-testid="photo-review" ref={reviewRef} disabled={!readyToReview}>Review cash-out</button>
        </footer>
      </form>
      {inspecting && imageUrl && <PhotoInspector src={imageUrl} stacks={photo.detections} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} active={activeStackIds} linesByStackId={linesByStackId} selectedId={selectedId} onSelect={setSelectedStackId} onClose={closeInspector} />}
    </Sheet>;
  }

  return <Sheet title={title} close={close} leadingClose className="photo-cashout">
    <div className="photo-form money-form">
      <div className="photo-fields money-fields photo-confirm" data-testid="photo-confirm-step" ref={fieldsRef}>
        <div className="money-who"><PlayerAvatar name={player.display_name} size="sm" /><p className="money-player" data-testid="photo-player">{player.display_name}</p></div>
        <p className="hint">Review the chips counted for {player.display_name} and confirm the {confirmedTotalText} cash-out payout. Nothing has been saved yet.</p>
        <p className="confirm-total" data-testid="photo-total">Cash-out total <strong>{confirmedTotalText}</strong></p>
        {unverifiedCount > 0 && <div className="uncertain-note warning" role="alert" data-testid="photo-confirm-unverified"><strong>{unverifiedCount === 1 ? '1 stack is' : `${unverifiedCount} stacks are`} still unconfirmed</strong><span>Go back and explicitly confirm each count and value, or remove the stack, before confirming.</span></div>}
        <fieldset className="payment-methods payment-choice" aria-label="Payment method"><legend>Paid to player</legend><div className="payment-choice-grid"><div className="paid-toggle"><button type="button" className="paid-on" aria-pressed={photo.paidNow} onClick={() => dispatch({ type: 'payment', paidNow: true, method: photo.method ?? 'cash' })}>Paid</button><button type="button" aria-pressed={!photo.paidNow} onClick={() => dispatch({ type: 'payment', paidNow: false })}>Unpaid</button></div><div className={`method-pills${photo.paidNow ? '' : ' is-unpaid'}`}>{(['cash', 'venmo', 'zelle'] as const).map(method => <button key={method} type="button" aria-pressed={photo.paidNow && photo.method === method} onClick={() => dispatch({ type: 'payment', paidNow: true, method })}>{methodLabel(method)}</button>)}</div></div></fieldset>
        <ul className="confirm-lines">
          {photo.lines.map(line => <li key={line.id}><span>{line.label} <em className="confirm-source" data-testid={`confirm-source-${line.id}`}>{lineProvenance(line)}{lineFlagged(line) && line.countConfirmed && line.denominationConfirmed && <span className="confirm-checked"> · flagged stack checked</span>}</em></span><span data-testid={`confirm-line-${line.id}`}>{line.count} × {money(line.denomination, currency)}</span><strong>= {money(String(lineTotal(line)), currency)}</strong></li>)}
        </ul>
        <details className="photo-extra" open ref={extraRef}><summary>Entry time and note</summary><div className="photo-extra-fields">
          <label className="photo-note">Entry time<input ref={timeRef} type="datetime-local" step="1" data-testid="photo-time" {...timeBounds} aria-invalid={timeError ? true : undefined} aria-describedby={timeError ? 'photo-time-error' : undefined} value={entryTime.value} onChange={event => { entryTime.onChange(event); setTimeError(validateEntryTime(event.target.value, timeWindow)); }} /></label>
          {timeError && <p id="photo-time-error" className="error field-error" data-testid="photo-time-error" role="alert">{timeError}</p>}
          <label className="photo-note">Note<input data-testid="photo-note" value={photo.note} maxLength={500} onChange={event => dispatch({ type: 'note', note: event.target.value })} /></label>
        </div></details>
        {!conflict && (draft.error || error) && <ErrorText text={draft.error || error} />}
      </div>
      <footer className="photo-confirm-actions money-actions">
        {conflict && <div className="uncertain-note warning photo-conflict" role="alert" data-testid="photo-draft-conflict"><strong>This cash-out changed in another tab</strong><span>Another tab changed this cash-out. Check the ledger, then continue with this draft or start over.</span><button type="button" className="wide" onClick={continueDraft}>Continue with this draft</button></div>}
        <button type="button" className="wide" data-testid="photo-back" ref={backRef} disabled={saving} onClick={() => dispatch({ type: 'back' })}>Back to stacks</button>
        <button type="button" className={`primary wide${timeError ? ' is-blocked' : ''}`} data-testid="photo-confirm" aria-describedby={timeError ? 'photo-time-error' : undefined} disabled={saving || !draft.ready || overflow || draft.reviewRequired || draftConflict || unverifiedCount > 0 || countIssues > 0 || invalidCount > 0 || !photo.completenessConfirmed} onClick={() => { void submit(); }}>{saving ? 'Confirming…' : `Confirm ${confirmedTotalText ? `${confirmedTotalText} ` : ''}cash-out · ${paymentText}`}</button>
      </footer>
    </div>
  </Sheet>;
}
