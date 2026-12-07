import type { DetectedStack } from '../../domain/photo-cashout';

export type StageSize = { width: number; height: number };
export type RailPlacement = { id: string; x: number; width: number; anchorX: number; nudged: boolean };
export type RailPlan = { size: number; flow: boolean; placements: RailPlacement[] };

function flagged(stack: DetectedStack | undefined): boolean {
  return Boolean(stack && (stack.flags.length > 0 || stack.confidence === 'low'));
}

export function estimatedTagWidth(index: number, stack: DetectedStack | undefined, size = 22): number {
  const digits = String(index + 1).length;
  if (flagged(stack)) return digits > 1 ? 44 : 38;
  return digits > 1 ? 28 : Math.max(22, size);
}

export function initialStageSize(photo?: { width: number; height: number }, viewport?: { width: number; height: number }): StageSize {
  const ratio = photo && photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 1;
  const view = viewport ?? (typeof window === 'undefined' ? null : { width: window.innerWidth, height: window.innerHeight });
  if (!view) return { width: 1, height: 1 };
  const available = Math.max(1, Math.min(view.width, 640) - 32);
  const cap = Math.min(view.height * 0.32, 240);
  const width = Math.max(1, Math.min(available, cap * ratio));
  return { width, height: width / ratio };
}

export function planTagRail(stacks: readonly DetectedStack[], photo: { width: number; height: number }, stage: StageSize, options?: { size?: number; gap?: number; widths?: readonly number[] }): RailPlan {
  const size = Math.max(1, options?.size ?? 22);
  const gap = Math.max(1, options?.gap ?? 3);
  const stageWidth = Math.max(stage.width, 1);
  const scaleX = stageWidth / Math.max(1, photo.width);
  const minX = 2;
  const widths = stacks.map((stack, index) => {
    const measured = options?.widths?.[index] ?? 0;
    return Math.max(1, Math.ceil(Math.max(measured, estimatedTagWidth(index, stack, size))));
  });
  const desired = stacks.map((stack, index) => {
    const center = (stack.bbox.x + stack.bbox.width / 2) * scaleX;
    const limit = Math.max(minX, stageWidth - widths[index]! - 2);
    return { id: stack.id, center, x: Math.max(minX, Math.min(limit, center - widths[index]! / 2)) };
  });
  const order = [...desired.keys()].sort((a, b) => desired[a]!.x - desired[b]!.x || a - b);
  const positions = desired.map(() => minX);
  const total = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, stacks.length - 1);
  let overflow = stacks.length > 0 && total > stageWidth - 4;
  let cursor = minX;
  for (const index of order) {
    const x = Math.max(desired[index]!.x, cursor);
    positions[index] = x;
    cursor = x + widths[index]! + gap;
  }
  for (let slot = order.length - 1; slot >= 0; slot--) {
    const index = order[slot]!;
    const limit = slot === order.length - 1
      ? Math.max(minX, stageWidth - widths[index]! - 2)
      : positions[order[slot + 1]!]! - widths[index]! - gap;
    if (positions[index]! > limit) positions[index] = limit;
    if (positions[index]! < minX) overflow = true;
  }
  const flow = overflow;
  if (flow) {
    let x = minX;
    for (const index of order) {
      positions[index] = x;
      x += widths[index]! + gap;
    }
  }
  const placements = desired.map((entry, index) => ({
    id: entry.id,
    x: positions[index]!,
    width: widths[index]!,
    anchorX: entry.center,
    nudged: Math.abs(positions[index]! + widths[index]! / 2 - entry.center) > 1,
  }));
  return { size, flow, placements };
}
