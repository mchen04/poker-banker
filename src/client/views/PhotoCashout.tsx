import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ChangeEvent, type KeyboardEvent, type RefObject } from 'react';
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
import { submittedAt } from '../clock';
import { initialStageSize, planTagRail, type StageSize } from '../photo-cashout/badges';
import { analyzeChipPixels } from '../photo-cashout/vision';
import { draftKey } from '../data';
import { effectiveEntries } from '../../domain/timing';
import { MAX_MINOR } from '../../domain/money';
import { decimal, entryLabels, ErrorText, methodLabel, money, Sheet, useClient, useDraft } from './common';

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

const MARKER_COLORS = ['#2563eb', '#dc2626', '#047857', '#b45309', '#7c3aed', '#0e7490'];

function markerColor(index: number) {
  return MARKER_COLORS[Math.max(0, index) % MARKER_COLORS.length]!;
}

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

function orderedStacks(stacks: DetectedStack[], selectedId: string | null) {
  return stacks.map((stack, index) => ({ stack, index })).sort((left, right) => (left.stack.id === selectedId ? 1 : 0) - (right.stack.id === selectedId ? 1 : 0));
}

function InspectMarkers({ stacks, photo, colors, selectedId, boxRefs }: { stacks: DetectedStack[]; photo: { width: number; height: number }; colors: string[]; selectedId: string | null; boxRefs?: RefObject<Record<string, SVGRectElement | null>> }) {
  return <svg className={`stack-boxes${selectedId ? ' has-selection' : ''}`} viewBox={`0 0 ${photo.width} ${photo.height}`} preserveAspectRatio="none" aria-hidden="true">
    {orderedStacks(stacks, selectedId).map(({ stack, index }) => {
      const selected = selectedId === stack.id;
      const casingClass = `stack-box-casing${selected ? ' is-selected' : selectedId ? ' is-dimmed' : ''}`;
      const boxClass = `stack-box${flaggedStack(stack) ? ' is-uncertain' : ''}${selected ? ' is-selected' : selectedId ? ' is-dimmed' : ''}`;
      return <g key={stack.id}>
        <rect className={casingClass} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />
        <rect ref={boxRefs ? element => { boxRefs.current[stack.id] = element; } : undefined} className={boxClass} style={{ stroke: colors[index] }} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />
      </g>;
    })}
  </svg>;
}

function StackTagRail({ stacks, photo, stage, active, prefix, colors, selectedId }: { stacks: DetectedStack[]; photo: { width: number; height: number }; stage: StageSize; active?: Set<string>; prefix: string; colors: string[]; selectedId: string | null }) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<number[]>([]);
  const plan = useMemo(() => planTagRail(stacks, photo, stage, { widths: measured }), [stacks, photo, stage, measured]);
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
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
  }, [stacks, stage.width, prefix]);
  return <div ref={railRef} className={`stack-tag-rail${plan.flow ? ' is-flow' : ''}`} aria-hidden="true" data-testid={`${prefix}-rail`}>
    {plan.placements.map((placement, index) => {
      const stack = stacks[index];
      const uncertain = flaggedStack(stack);
      const removed = active ? !active.has(stack?.id ?? '') : false;
      const selected = Boolean(stack && selectedId === stack.id);
      return <span key={placement.id} className={`stack-tag${uncertain ? ' is-uncertain' : ''}${removed ? ' is-removed' : ''}${selected ? ' is-selected' : ''}`} aria-hidden="true" style={{ ...(plan.flow ? {} : { left: `${placement.x}px` }), backgroundColor: colors[index], color: '#ffffff', borderColor: uncertain ? 'var(--warning)' : colors[index], borderStyle: uncertain ? 'dashed' : 'solid' }} data-testid={`${prefix}-tag-${index + 1}`}>{`#${index + 1}${uncertain ? ' !' : ''}`}</span>;
    })}
  </div>;
}

function PhotoInspector({ imageUrl, photo, stacks, lines, markers, zoomed, colors, selectedId, onSelect, onToggleMarkers, onToggleZoom, onClose }: { imageUrl: string; photo: { width: number; height: number }; stacks: DetectedStack[]; lines: PhotoCashoutLine[]; markers: boolean; zoomed: boolean; colors: string[]; selectedId: string | null; onSelect: (stackId: string) => void; onToggleMarkers: () => void; onToggleZoom: () => void; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [stage, setStage] = useState<StageSize>({ width: 1, height: 1 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const boxRefs = useRef<Record<string, SVGRectElement | null>>({});
  const selection = stacks.find(stack => stack.id === selectedId) ?? null;
  const showMarkers = markers && stacks.length > 0;

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewport(current => current.width === element.clientWidth && current.height === element.clientHeight ? current : { width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const railSpace = showMarkers ? 26 : 0;
  const fitWidth = viewport.width > 0 && viewport.height > 0 && photo.height > 0
    ? Math.max(1, Math.min(viewport.width, Math.floor((viewport.height - railSpace) * (photo.width / photo.height))))
    : 0;
  const frameStyle = zoomed ? undefined : fitWidth > 0 ? { width: `${fitWidth}px` } : undefined;

  useLayoutEffect(() => {
    const element = frameRef.current;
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
  }, [zoomed]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!zoomed || !selectedId) return;
    const container = scrollRef.current;
    const box = boxRefs.current[selectedId];
    if (!container || !box) return;
    const containerRect = container.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    const left = boxRect.left - containerRect.left + container.scrollLeft - (container.clientWidth - boxRect.width) / 2;
    const top = boxRect.top - containerRect.top + container.scrollTop - (container.clientHeight - boxRect.height) / 2;
    container.scrollLeft = Math.max(0, left);
    container.scrollTop = Math.max(0, top);
  }, [zoomed, selectedId]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); onClose(); return; }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>('button,[tabindex]')].filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.matches(':disabled,[aria-disabled="true"]') && !element.closest('[inert]'));
      if (!focusable.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const index = focusable.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey
        ? index <= 0 ? focusable[focusable.length - 1]! : focusable[index - 1]!
        : index < 0 || index === focusable.length - 1 ? focusable[0]! : focusable[index + 1]!;
      next.focus();
    };
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [onClose]);

  return <div className="photo-inspect" role="dialog" aria-modal="true" aria-labelledby="photo-inspect-title" data-testid="photo-inspect" ref={dialogRef}>
    <header className="photo-inspect-header">
      <h3 id="photo-inspect-title">Inspect photo</h3>
      <button type="button" className="photo-inspect-close" data-testid="photo-inspect-close" ref={closeRef} onClick={onClose}>Close</button>
    </header>
    <div className="photo-inspect-toolbar">
      {stacks.length > 0 && <button type="button" aria-pressed={markers} data-testid="photo-inspect-markers" onClick={onToggleMarkers}>{markers ? 'Hide markers' : 'Show markers'}</button>}
      <button type="button" aria-pressed={zoomed} data-testid="photo-inspect-zoom" onClick={onToggleZoom}>{zoomed ? 'Fit to screen' : 'Zoom 2×'}</button>
    </div>
    {markers && stacks.length > 0 && <div className="photo-inspect-select" role="group" aria-label="Select stack" data-testid="inspect-select-bar">
      {stacks.map((stack, index) => {
        const uncertain = flaggedStack(stack);
        const selected = selectedId === stack.id;
        return <button key={stack.id} type="button" className={`stack-badge stack-badge-pill${uncertain ? ' is-uncertain' : ''}${selected ? ' is-selected' : ''}`} style={{ backgroundColor: colors[index], color: '#ffffff', borderColor: uncertain ? 'var(--warning)' : colors[index], borderStyle: uncertain ? 'dashed' : 'solid' }} aria-pressed={selected} aria-label={`Select ${stack.label ?? `Stack ${index + 1}`}${uncertain ? ', needs review' : ''}`} data-testid={`inspect-badge-${index + 1}`} onClick={() => onSelect(stack.id)} onFocus={() => onSelect(stack.id)}>#{index + 1}{uncertain ? ' !' : ''}</button>;
      })}
    </div>}
    {selection && <p className="photo-inspect-selection" role="status" aria-live="polite" data-testid="photo-inspect-selection"><strong>{selection.label}</strong> · {COLOR_LABELS[selection.colorFamily]} · {(() => {
      if (stackCountUnsupported(selection)) {
        const line = lines.find(item => item.stackId === selection.id);
        const reason = selection.flags.includes('unseparated') ? 'undecidable stack boundary' : countUnsupportedReason(selection) ?? 'unsupported chip count';
        if (line && !lineCountInvalid(line)) return `entered ${line.count} chips · ${selection.flags.includes('unseparated') ? 'check the photo for a missed second stack' : reason}`;
        return `${reason} · enter the chip count`;
      }
      const line = lines.find(item => item.stackId === selection.id);
      if (line && line.countConfirmed && !lineCountInvalid(line)) return `entered ${line.count} chips · photo suggestion ${selection.rawCount} chips`;
      return `photo suggestion ${selection.rawCount} chips · enter the chip count${selection.confidence !== 'high' ? ' · needs review' : ''}`;
    })()}</p>}
    <div className="photo-inspect-scroll" tabIndex={0} ref={scrollRef}>
      <div className={`photo-inspect-frame${zoomed ? ' is-zoomed' : ''}`} style={frameStyle}>
        {markers && stacks.length > 0 && <StackTagRail stacks={stacks} photo={photo} stage={stage} prefix="inspect" colors={colors} selectedId={selectedId} />}
        <div className="photo-inspect-stage" ref={frameRef} style={{ aspectRatio: `${photo.width} / ${photo.height}` }}>
          <img className="photo-frame" src={imageUrl} alt={markers && stacks.length > 0 ? 'Chip stacks with numbered detections' : 'Chip stack photo'} decoding="sync" />
          {markers && stacks.length > 0 && <InspectMarkers stacks={stacks} photo={photo} colors={colors} selectedId={selectedId} boxRefs={boxRefs} />}
        </div>
      </div>
    </div>
  </div>;
}

function StackOverlay({ stacks, photo, active, colors, selectedId }: { stacks: DetectedStack[]; photo: { width: number; height: number }; active: Set<string>; colors: string[]; selectedId: string | null }) {
  return <div className="stack-overlay" aria-hidden="true">
    <svg className={`stack-boxes${selectedId ? ' has-selection' : ''}`} viewBox={`0 0 ${photo.width} ${photo.height}`} preserveAspectRatio="none" aria-hidden="true">
      {orderedStacks(stacks, selectedId).map(({ stack, index }) => {
        const selected = selectedId === stack.id;
        const removed = !active.has(stack.id);
        const casingClass = `stack-box-casing${removed ? ' is-removed' : ''}${selected ? ' is-selected' : selectedId ? ' is-dimmed' : ''}`;
        const boxClass = `stack-box${flaggedStack(stack) ? ' is-uncertain' : ''}${removed ? ' is-removed' : ''}${selected ? ' is-selected' : selectedId ? ' is-dimmed' : ''}`;
        return <g key={stack.id}>
          <rect className={casingClass} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />
          <rect className={boxClass} style={{ stroke: colors[index] }} x={stack.bbox.x} y={stack.bbox.y} width={stack.bbox.width} height={stack.bbox.height} rx={6} />
        </g>;
      })}
    </svg>
  </div>;
}

function StackJumpBar({ stacks, active, linesByStackId, colors, selectedId, onSelect, onFocus, badgeRef }: { stacks: DetectedStack[]; active: Set<string>; linesByStackId: Map<string, PhotoCashoutLine>; colors: string[]; selectedId: string | null; onSelect: (stackId: string) => void; onFocus: (stackId: string) => void; badgeRef: RefObject<HTMLButtonElement | null> }) {
  return <div className="stack-jump">
    <span className="stack-jump-label" id="photo-jump-label">Jump to stack</span>
    <div className="stack-jump-bar" role="group" aria-labelledby="photo-jump-label">
      {stacks.map((stack, index) => {
        const uncertain = flaggedStack(stack);
        const available = active.has(stack.id);
        const selected = selectedId === stack.id;
        return <button key={stack.id} type="button" ref={index === 0 ? badgeRef : undefined} className={`stack-badge stack-badge-pill${uncertain ? ' is-uncertain' : ''}${available ? '' : ' is-removed'}${selected ? ' is-selected' : ''}`} style={{ backgroundColor: colors[index], color: '#ffffff', borderColor: uncertain ? 'var(--warning)' : colors[index], borderStyle: uncertain ? 'dashed' : 'solid' }} tabIndex={available ? 0 : -1} aria-disabled={!available} aria-pressed={selected} aria-label={badgeLabel(stack, linesByStackId.get(stack.id))} data-testid={`stack-badge-${index + 1}`} onFocus={() => onSelect(stack.id)} onClick={available ? () => { onSelect(stack.id); onFocus(stack.id); } : undefined}>#{index + 1}{uncertain ? ' !' : ''}</button>;
      })}
    </div>
  </div>;
}

function LineRow({ line, index, currency, colorMode, rawCount, unsupportedReason, marker, selected, onSelect, onChangeDenomination, onCount, onRemove, onQuick, quick, onFocusRef }: {
  line: PhotoCashoutLine;
  index: number;
  currency: string;
  colorMode: boolean;
  rawCount: number;
  unsupportedReason: string | null;
  marker: string;
  selected: boolean;
  onSelect: () => void;
  onChangeDenomination: (value: string) => void;
  onCount: (count: string) => void;
  onRemove: () => void;
  onQuick: (value: string) => void;
  quick: string[];
  onFocusRef: (element: HTMLInputElement | null) => void;
}) {
  const total = lineTotal(line);
  const tooLarge = total > MAX_MINOR;
  const countErrorId = `photo-line-count-error-${index + 1}`;
  const valueErrorId = `photo-line-value-error-${index + 1}`;
  const provenance = lineProvenance(line);
  const countInvalid = lineCountInvalid(line);
  const valueInvalid = lineValueInvalid(line);
  const incomplete = countInvalid || valueInvalid;
  const flagLabels = [...new Set(line.flags)].map(flag => FLAG_LABELS[flag] ?? flag).join(' · ');
  const ambiguousBoundary = line.flags.includes('unseparated');
  const unsupported = Boolean(unsupportedReason) && Boolean(line.stackId);
  const status = ambiguousBoundary
    ? countInvalid
      ? 'Undecidable stack boundary · inspect the photo and enter the chip count, or add separate stacks by hand'
      : `Undecidable boundary reconciled · ${line.count} chips entered; check the photo for a missed second stack`
    : unsupported
      ? countInvalid
        ? `${unsupportedReason} · inspect the photo and enter the chip count, or add separate stacks by hand`
        : `Unsupported photo count reconciled · ${line.source === 'verified' ? `verified ${line.count} chips` : `edited to ${line.count} chips`}`
      : (() => {
        const detail = line.source === 'manual'
          ? 'Added by hand'
          : line.source === 'verified'
            ? `Count entered: ${line.count} chips (photo suggestion: ${rawCount})`
            : line.source === 'edited'
              ? countInvalid ? `Check chip count (photo suggestion: ${rawCount})` : `Edited to ${line.count} chips (photo suggestion: ${rawCount})`
              : `Photo suggestion: ${rawCount} chips · check the photo and enter the count`;
        return line.flags.length ? `${flagLabels} · ${detail}` : detail;
      })();
  return <li className={`chip-line${lineNeedsAction(line) || lineValueInvalid(line) || countInvalid ? ' needs-verification' : ''}${selected ? ' is-selected' : ''}`} data-testid={`photo-line-${index + 1}`} onFocusCapture={onSelect}>
    <div className="chip-line-head">
      <span className="line-swatches" aria-hidden="true">
        {line.stackId && <span className="line-marker" style={{ background: marker }} />}
        <span className={`stack-swatch color-${line.colorFamily}`} />
      </span>
      <strong id={`photo-line-label-${index + 1}`}>{line.label}</strong>
      <span className="hint">{COLOR_LABELS[line.colorFamily]} · <span className="line-source" data-testid={`photo-line-source-${index + 1}`}>{provenance}</span>{colorMode && lineFollowsColor(line) ? ' · by color' : ''}</span>
      <button type="button" className="text-button chip-remove" aria-label={`Remove ${line.label}`} data-testid={`photo-line-remove-${index + 1}`} onClick={onRemove}>Remove</button>
    </div>
    <div className={line.needsVerification ? 'line-verification' : 'line-confirmation'} data-testid={`photo-line-verification-${index + 1}`}>
      <p className="line-flags">{status}</p>
      <div className="verify-actions">
        <span className={`verification-state${line.countConfirmed && !countInvalid ? ' is-verified' : ''}`} data-testid={`photo-line-count-state-${index + 1}`}>{line.countConfirmed && !countInvalid ? 'Count entered' : 'Count required'}</span>
        <span className={`verification-state${line.denominationConfirmed ? ' is-verified' : ''}`} data-testid={`photo-line-value-state-${index + 1}`}>{line.denominationConfirmed ? 'Value verified' : 'Value not verified'}</span>
      </div>
    </div>
    <div className="chip-line-controls">
      <div className="count-field">
        <label className="count-label" htmlFor={`photo-line-input-${index + 1}`} data-testid={`photo-line-count-label-${index + 1}`}>Count</label>
        <div className="count-stepper" role="group" aria-label={`${line.label} chip count`}>
          <button type="button" aria-label={`Remove one chip from ${line.label}`} disabled={countInvalid || line.count <= 1} onClick={() => onCount(String(line.count - 1))}>−</button>
          <input ref={onFocusRef} id={`photo-line-input-${index + 1}`} data-testid={`photo-line-count-${index + 1}`} aria-label={`${line.label} chip count`} aria-invalid={countInvalid} aria-describedby={line.countError ? countErrorId : undefined} inputMode="numeric" pattern="[0-9]*" autoComplete="off" value={line.countText} onChange={event => onCount(event.target.value)} />
          <button type="button" aria-label={`Add one chip to ${line.label}`} disabled={countInvalid || line.count >= MAX_STACK_COUNT} onClick={() => onCount(String(line.count + 1))}>+</button>
        </div>
        {line.countError && <p className="line-value-error" id={countErrorId} role="status" data-testid={countErrorId}>{line.countError}</p>}
      </div>
      <div className="value-field">
        <label className="denomination-field"><span>Each</span><input data-testid={`photo-line-denomination-${index + 1}`} aria-label={`${line.label} denomination in ${currency}`} aria-invalid={lineValueInvalid(line)} aria-describedby={line.denominationError ? valueErrorId : undefined} inputMode="decimal" autoComplete="off" value={line.denominationText} onChange={event => onChangeDenomination(event.target.value)} /></label>
        {line.denominationError && <p className="line-value-error" id={valueErrorId} role="status" data-testid={valueErrorId}>{line.denominationError}</p>}
      </div>
      <output className={`line-total${tooLarge ? ' is-too-large' : incomplete ? ' is-incomplete' : ''}`} data-testid={`photo-line-total-${index + 1}`} aria-label={tooLarge ? `${line.label} total too large` : incomplete ? `${line.label} total incomplete` : `${line.label} total ${money(String(total), currency)}`}>{tooLarge ? 'Too large' : incomplete ? '—' : money(String(total), currency)}</output>
    </div>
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
  const [saving, setSaving] = useState(false);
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
  const firstBadgeRef = useRef<HTMLButtonElement | null>(null);
  const [stage, setStage] = useState<StageSize>(() => initialStageSize(photo.photo ?? undefined));
  const [inspecting, setInspecting] = useState(false);
  const [selectedStackId, setSelectedStackId] = useState<string | null>(null);
  const [inspectMarkers, setInspectMarkers] = useState(true);
  const [inspectZoom, setInspectZoom] = useState(false);
  const inspectOpenRef = useRef<HTMLButtonElement | null>(null);
  const key = draftKey(banker!.id, state!.session.id, 'photo_cash_out', playerId);
  const initialDraft = useMemo<PhotoDraft>(() => ({ op_id: starting.binding.opId, amount_minor: '0', paid_now: false, method: null, note: '', occurred_at: '', lines_sig: '', completeness: false }), []);
  const draft = useDraft<PhotoDraft>(key, initialDraft, { requireConflictReview: true });
  const overflow = hugeTotal(photo.lines);
  const linesSignature = photo.lines.map(line => [line.id, line.count, line.denomination, line.countConfirmed, line.denominationConfirmed, line.source, line.label].join(':')).join('|');
  const draftSnapshot = { amount_minor: overflow ? '0' : confirmableTotalText(photo.lines), paid_now: photo.paidNow, method: photo.method ?? null, note: photo.note, occurred_at: photo.occurredAt, lines_sig: linesSignature, completeness: photo.completenessConfirmed };
  const draftSignature = JSON.stringify(draftSnapshot);
  const placeholders = quickDenominations(currency, state!.session.big_blind_minor);

  useEffect(() => () => { if (imageUrl) URL.revokeObjectURL(imageUrl); }, [imageUrl]);
  useEffect(() => { setInspecting(false); setInspectMarkers(true); setInspectZoom(false); }, [photo.phase, imageUrl]);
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
      const target = firstBadgeRef.current ?? modeRefs.current[photo.mode] ?? (photo.lines.length ? lineRefs.current[photo.lines[0]!.id] : addMissedRef.current);
      target?.focus({ preventScroll: true });
      return;
    }
    if (photo.phase === 'review' && previous === 'confirm') {
      const target = reviewRef.current && !reviewRef.current.disabled ? reviewRef.current : addMissedRef.current;
      target?.focus({ preventScroll: true });
    }
  }, [photo.phase]);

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

  function close() {
    if (saving) return;
    photoRequestRef.current += 1;
    dispatch({ type: 'thaw' });
    open(null);
  }

  function openInspector() {
    setInspectMarkers(true);
    setInspectZoom(false);
    setInspecting(true);
  }

  function closeInspector() {
    setInspecting(false);
    requestAnimationFrame(() => inspectOpenRef.current?.focus({ preventScroll: true }));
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
    input?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    input?.focus({ preventScroll: true });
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
  const readyToReview = photo.lines.length > 0 && !overflow && draft.ready && !draft.reviewRequired && unverifiedCount === 0 && countIssues === 0 && invalidCount === 0 && photo.completenessConfirmed;
  const countPending = unconfirmedCountCount(photo.lines);
  const valuePending = unconfirmedValueCount(photo.lines);
  const error = photo.error || localError;
  const conflict = draft.reviewRequired || draftConflict;
  const invalidCountLine = photo.lines.find(line => lineCountInvalid(line));
  const blocker = photo.lines.length === 0
    ? { testId: 'photo-no-stacks', text: 'Add at least one stack.' }
    : overflow
    ? { testId: 'photo-total-overflow', text: 'The cash-out total is too large.' }
    : countIssues > 0
    ? { testId: 'photo-count-error', text: countIssues === 1 ? `${invalidCountLine?.label ?? 'Stack 1'}: ${invalidCountLine?.countError ?? `Enter a whole number of chips from 1 to ${MAX_STACK_COUNT}.`}` : `Fix chip counts on ${countIssues} stacks (1–${MAX_STACK_COUNT}).` }
    : invalidCount > 0
      ? { testId: 'photo-invalid-count', text: invalidCount === 1 ? 'Enter a chip value for 1 stack.' : `Enter chip values for ${invalidCount} stacks.` }
      : countPending > 0
        ? { testId: 'photo-unverified-count', text: countPending === 1 ? 'Confirm the count on 1 stack.' : `Confirm counts on ${countPending} stacks.` }
        : valuePending > 0
          ? { testId: 'photo-unverified-count', text: valuePending === 1 ? 'Confirm the value on 1 stack.' : `Confirm values on ${valuePending} stacks.` }
          : !photo.completenessConfirmed
            ? { testId: 'photo-completeness-hint', text: 'Check “Every stack is accounted for”.' }
            : null;
  const markerColors = photo.detections.map((_, index) => markerColor(index));
  const selectedId = photo.detections.some(stack => stack.id === selectedStackId) ? selectedStackId : null;
  const linesByStackId = useMemo(() => new Map(photo.lines.filter(line => line.stackId).map(line => [line.stackId!, line])), [photo.lines]);
  const captureLabel = photo.loadingPhoto ? 'Reading photo…' : 'Take photo';
  const captureInput = <input data-testid="photo-input-camera" className="sr-only" type="file" accept="image/*" capture="environment" aria-label={photo.phase === 'capture' ? 'Take photo of the chip stacks' : 'Retake photo of the chip stacks'} disabled={!draft.ready || saving} onChange={event => { void choose(event); }} />;
  const uploadInput = <input data-testid="photo-input-upload" className="sr-only" type="file" accept="image/*" aria-label={photo.phase === 'capture' ? 'Attach existing chip stack photo' : 'Choose another chip stack photo'} disabled={!draft.ready || saving} onChange={event => { void choose(event); }} />;

  useLayoutEffect(() => {
    const controls = inspectOpenRef.current?.closest('.sheet')?.querySelector('.sheet-controls');
    if (!controls) return;
    for (const element of [...controls.children] as HTMLElement[]) {
      if (element.classList.contains('photo-inspect')) continue;
      element.inert = inspecting;
      if (inspecting) element.setAttribute('aria-hidden', 'true');
      else element.removeAttribute('aria-hidden');
    }
  }, [inspecting, photo.phase]);

  if (!player) return <Sheet title={title} close={close} leadingClose><p>The selected player is no longer at this table.</p></Sheet>;

  if (photo.phase === 'capture') {
    return <Sheet title={title} close={close} leadingClose className="photo-cashout">
      <div className="photo-form money-form">
        <div className="photo-fields money-fields">
          <p className="money-player" data-testid="photo-player">{player.display_name}</p>
          <p className="hint">Photos stay on this device and are never uploaded. Nothing is saved until you confirm.</p>
          <div className="photo-actions">
            <label className={`button-like primary${photo.loadingPhoto ? ' is-busy' : ''}`} aria-busy={photo.loadingPhoto}>{captureLabel}{captureInput}</label>
            <label className="button-like">Attach existing photo{uploadInput}</label>
          </div>
          {photo.loadingPhoto && <p className="hint" role="status" data-testid="photo-loading">Reading the photo. Stacks stay cleared until it finishes.</p>}
          {(draft.error || error) && <ErrorText text={draft.error || error} />}
          {photo.photo && <>
            {photo.detections.length === 0 && <p className="hint" data-testid="photo-no-detection-hint">No clear stacks were found. Inspect the photo, add stacks by hand, or go back to manual cash-out.</p>}
            {imageUrl && photo.detections.length === 0 && <div className="photo-stage-tools"><button type="button" className="photo-inspect-open" data-testid="photo-inspect-open" ref={inspectOpenRef} aria-haspopup="dialog" aria-expanded={inspecting} onClick={openInspector}>Inspect photo</button></div>}
            <button type="button" className="wide" data-testid="photo-add-by-hand" onClick={() => dispatch({ type: 'hand' })}>Add stacks by hand</button>
          </>}
          <button type="button" className="wide" data-testid="photo-manual-back" onClick={() => open({ kind: 'cash_out', player: playerId })}>Back to manual cash-out</button>
          <p className="hint">Line the camera up level with the stacks for an exact count. Unclear or hidden stacks always need a check.</p>
          {imageUrl && photo.detections.length === 0 && <img className="photo-preview" src={imageUrl} alt="Selected chip stacks" onClick={openInspector} />}
        </div>
      </div>
      {inspecting && imageUrl && <PhotoInspector imageUrl={imageUrl} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} stacks={photo.detections} lines={photo.lines} markers={inspectMarkers} zoomed={inspectZoom} colors={markerColors} selectedId={selectedId} onSelect={setSelectedStackId} onToggleMarkers={() => setInspectMarkers(value => !value)} onToggleZoom={() => setInspectZoom(value => !value)} onClose={closeInspector} />}
    </Sheet>;
  }

  if (photo.phase === 'review') {
    return <Sheet title={title} close={close} leadingClose className="photo-cashout">
      <form className="photo-form money-form" noValidate onSubmit={event => { event.preventDefault(); dispatch({ type: 'review' }); }}>
        <div className="photo-fields money-fields" ref={fieldsRef}>
          <p className="money-player" data-testid="photo-player">{player.display_name}</p>
          <div className="photo-review-top">
            <div className="photo-stage-figure" style={{ width: `min(100%, calc(var(--photo-stage-height) * ${(photo.photo?.width ?? 1) / (photo.photo?.height ?? 1)}))` }}>
              {photo.detections.length > 0 && <StackTagRail stacks={photo.detections} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} stage={stage} active={activeStackIds} prefix="stack" colors={markerColors} selectedId={selectedId} />}
              <div className="photo-stage" ref={stageRef} style={{ aspectRatio: `${photo.photo?.width ?? 1} / ${photo.photo?.height ?? 1}`, width: '100%' }}>
                <img className="photo-frame" src={imageUrl} alt="Chip stacks with numbered detections" decoding="sync" onClick={openInspector} />
                <StackOverlay stacks={photo.detections} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} active={activeStackIds} colors={markerColors} selectedId={selectedId} />
              </div>
            </div>
            <div className="photo-review-controls">
              <div className="photo-stage-tools"><button type="button" className="photo-inspect-open" data-testid="photo-inspect-open" ref={inspectOpenRef} aria-haspopup="dialog" aria-expanded={inspecting} onClick={openInspector}>Inspect photo</button></div>
              {photo.detections.length > 0 && <StackJumpBar stacks={photo.detections} active={activeStackIds} linesByStackId={linesByStackId} colors={markerColors} selectedId={selectedId} onSelect={setSelectedStackId} onFocus={focusLine} badgeRef={firstBadgeRef} />}
              {photo.detections.length > 0 && <p className="hint photo-badge-hint">Numbered tags above the photo match the outlines. Use Jump to stack to open a row.</p>}
              <p className="photo-estimate-note" data-testid="photo-estimate-note">Photo counts are estimates. Check every count and look for missed or hidden stacks.</p>
            </div>
          </div>
          {photo.lines.some(line => line.flags.length > 0 || line.source === 'manual') && <div className="uncertain-note warning" role="status" data-testid="photo-uncertain"><strong>Check the flagged stacks</strong><span>{photo.lines.filter(line => line.flags.length > 0 || line.source === 'manual').map(line => `${line.label}: ${[...new Set(line.flags)].map(flag => FLAG_LABELS[flag] ?? flag).join(', ') || 'added by hand'}`).join(' · ')}</span></div>}
          <div className="photo-mode segmented" role="radiogroup" aria-label="Denomination assignment">
            <button type="button" role="radio" aria-checked={photo.mode === 'stack'} tabIndex={photo.mode === 'stack' ? 0 : -1} ref={element => { modeRefs.current.stack = element; }} data-testid="photo-mode-stack" onClick={() => dispatch({ type: 'mode', mode: 'stack' })} onKeyDown={event => moveMode(event, 'stack')}>By stack</button>
            <button type="button" role="radio" aria-checked={photo.mode === 'color'} tabIndex={photo.mode === 'color' ? 0 : -1} ref={element => { modeRefs.current.color = element; }} data-testid="photo-mode-color" onClick={() => dispatch({ type: 'mode', mode: 'color' })} onKeyDown={event => moveMode(event, 'color')}>By color</button>
          </div>
          <p className="hint">{photo.mode === 'stack' ? 'Each stack keeps its own chip value.' : 'Changing one stack sets the same value for every stack of its color. Hand-added and unclear-color stacks keep their own value.'}</p>
          <ul className="chip-lines" aria-label="Detected chip stacks">
            {photo.lines.map((line, index) => <LineRow key={line.id} line={line} index={index} currency={currency} colorMode={photo.mode === 'color'} rawCount={photo.detections.find(stack => stack.id === line.stackId)?.rawCount ?? line.count} unsupportedReason={(() => { const stack = photo.detections.find(item => item.id === line.stackId); return stack && stackCountUnsupported(stack) ? countUnsupportedReason(stack) : null; })()} marker={markerColor(photo.detections.findIndex(stack => stack.id === line.stackId) >= 0 ? photo.detections.findIndex(stack => stack.id === line.stackId) : index)} selected={Boolean(line.stackId && selectedId === line.stackId)} onSelect={() => { if (line.stackId) setSelectedStackId(line.stackId); }} quick={placeholders} onChangeDenomination={value => setText(line, value)} onQuick={value => applyQuick(line, value)} onCount={count => dispatch({ type: 'count', id: line.id, count })} onRemove={() => { pendingRowFocus.current = index; dispatch({ type: 'remove', id: line.id }); }} onFocusRef={element => { if (element) lineRefs.current[line.id] = element; else delete lineRefs.current[line.id]; }} />)}
          </ul>
          <button type="button" className="wide" data-testid="photo-add-missed" ref={addMissedRef} onClick={() => dispatch({ type: 'add' })}>Add missed stack</button>
          <label className="photo-completeness"><input type="checkbox" data-testid="photo-completeness" checked={photo.completenessConfirmed} onChange={event => dispatch({ type: 'completeness', confirmed: event.target.checked })} /><span><strong>Every stack is accounted for</strong><span className="hint">Check the photo for hidden or missed stacks. Detection alone cannot prove the stacks are complete.</span></span></label>
          <div className="photo-actions">
            <label className="button-like" aria-disabled={!draft.ready || saving || undefined}>Retake photo{captureInput}</label>
            <label className="button-like" aria-disabled={!draft.ready || saving || undefined}>Choose another photo{uploadInput}</label>
            <button type="button" className="wide photo-manual" data-testid="photo-manual-back" onClick={() => open({ kind: 'cash_out', player: playerId })}>Manual cash-out</button>
          </div>
          {!conflict && (draft.error || error) && <ErrorText text={draft.error || error} />}
        </div>
        <footer className="photo-actions-footer money-actions">
          <p className="photo-running-total" data-testid="photo-total">{photo.lines.length === 0 ? 'No stacks' : overflow ? 'Total too large' : allLinesComplete ? readyToReview ? 'Confirmed total' : 'Unconfirmed total' : `Subtotal (${completeCount} of ${photo.lines.length} ${photo.lines.length === 1 ? 'stack' : 'stacks'})`} <strong>{photo.lines.length === 0 || overflow || (!allLinesComplete && completeCount === 0) ? '—' : totalText}</strong></p>
          {blocker && <p className="photo-blocker warning" role="status" data-testid={blocker.testId}>{blocker.text}</p>}
          {conflict && <div className="uncertain-note warning photo-conflict" role="alert" data-testid="photo-draft-conflict"><strong>This cash-out changed in another tab</strong><span>Check the saved ledger before confirming. If you intend a later payout, review the latest draft and continue as a fresh cash-out.</span><button type="button" className="wide" onClick={continueDraft}>Continue with this draft</button></div>}
          <button className="primary wide" data-testid="photo-review" ref={reviewRef} disabled={!readyToReview}>Review cash-out</button>
        </footer>
      </form>
      {inspecting && imageUrl && <PhotoInspector imageUrl={imageUrl} photo={{ width: photo.photo?.width ?? 1, height: photo.photo?.height ?? 1 }} stacks={photo.detections} lines={photo.lines} markers={inspectMarkers} zoomed={inspectZoom} colors={markerColors} selectedId={selectedId} onSelect={setSelectedStackId} onToggleMarkers={() => setInspectMarkers(value => !value)} onToggleZoom={() => setInspectZoom(value => !value)} onClose={closeInspector} />}
    </Sheet>;
  }

  return <Sheet title={title} close={close} leadingClose className="photo-cashout">
    <div className="photo-form money-form">
      <div className="photo-fields money-fields photo-confirm" data-testid="photo-confirm-step" ref={fieldsRef}>
        <p className="money-player" data-testid="photo-player">{player.display_name}</p>
        <p className="hint">Review the chips counted for {player.display_name} and confirm the {confirmedTotalText} cash-out payout. Nothing has been saved yet.</p>
        <p className="confirm-total" data-testid="photo-total">Cash-out total <strong>{confirmedTotalText}</strong></p>
        {unverifiedCount > 0 && <div className="uncertain-note warning" role="alert" data-testid="photo-confirm-unverified"><strong>{unverifiedCount === 1 ? '1 stack is' : `${unverifiedCount} stacks are`} still unconfirmed</strong><span>Go back and explicitly confirm each count and value, or remove the stack, before confirming.</span></div>}
        <fieldset className="payment-methods payment-choice" aria-label="Payment method"><legend>Paid to player</legend><div><button type="button" aria-pressed={!photo.paidNow} onClick={() => dispatch({ type: 'payment', paidNow: false })}>Unpaid</button>{(['cash', 'venmo', 'zelle'] as const).map(method => <button key={method} type="button" aria-pressed={photo.paidNow && photo.method === method} onClick={() => dispatch({ type: 'payment', paidNow: true, method })}>{methodLabel(method)}</button>)}</div></fieldset>
        <ul className="confirm-lines">
          {photo.lines.map(line => <li key={line.id}><span>{line.label} <em className="confirm-source" data-testid={`confirm-source-${line.id}`}>{lineProvenance(line)}{line.needsVerification && line.countConfirmed && line.denominationConfirmed ? ' · flagged stack checked' : ''}</em></span><span data-testid={`confirm-line-${line.id}`}>{line.count} × {money(line.denomination, currency)}</span><strong>= {money(String(lineTotal(line)), currency)}</strong></li>)}
        </ul>
        <label className="photo-note">Note<input data-testid="photo-note" value={photo.note} maxLength={500} onChange={event => dispatch({ type: 'note', note: event.target.value })} /></label>
        <label className="photo-note">Entry time<input type="datetime-local" step="1" data-testid="photo-time" value={photo.occurredAt} onChange={event => dispatch({ type: 'occurredAt', occurredAt: event.target.value })} /></label>
        {!conflict && (draft.error || error) && <ErrorText text={draft.error || error} />}
      </div>
      <footer className="photo-confirm-actions money-actions">
        {conflict && <div className="uncertain-note warning photo-conflict" role="alert" data-testid="photo-draft-conflict"><strong>This cash-out changed in another tab</strong><span>Check the saved ledger before confirming. If you intend a later payout, review the latest draft and continue as a fresh cash-out.</span><button type="button" className="wide" onClick={continueDraft}>Continue with this draft</button></div>}
        <button type="button" className="wide" data-testid="photo-back" ref={backRef} disabled={saving} onClick={() => dispatch({ type: 'back' })}>Back to stacks</button>
        <button type="button" className="primary wide" data-testid="photo-confirm" disabled={saving || !draft.ready || overflow || draft.reviewRequired || draftConflict || unverifiedCount > 0 || countIssues > 0 || invalidCount > 0 || !photo.completenessConfirmed} onClick={() => { void submit(); }}>{saving ? 'Confirming…' : 'Confirm cash-out'}</button>
      </footer>
    </div>
  </Sheet>;
}
