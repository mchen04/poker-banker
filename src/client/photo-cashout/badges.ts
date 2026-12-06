import type { DetectedStack } from '../../domain/photo-cashout';

export type StageSize = { width: number; height: number };
export type RailPlacement = { id: string; x: number; anchorX: number; nudged: boolean };
export type RailPlan = { size: number; flow: boolean; placements: RailPlacement[] };

export function initialStageSize(photo?: { width: number; height: number }, viewport?: { width: number; height: number }): StageSize {
  const ratio = photo && photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 1;
  const view = viewport ?? (typeof window === 'undefined' ? null : { width: window.innerWidth, height: window.innerHeight });
  if (!view) return { width: 1, height: 1 };
  const available = Math.max(1, Math.min(view.width, 640) - 32);
  const cap = Math.min(view.height * 0.32, 240);
  const width = Math.max(1, Math.min(available, cap * ratio));
  return { width, height: width / ratio };
}

export function planTagRail(stacks: readonly DetectedStack[], photo: { width: number; height: number }, stage: StageSize, options?: { size?: number; gap?: number }): RailPlan {
  const size = Math.max(1, options?.size ?? 22);
  const gap = Math.max(1, options?.gap ?? 3);
  const stageWidth = Math.max(stage.width, 1);
  const scaleX = stageWidth / Math.max(1, photo.width);
  const minX = 2;
  const maxX = Math.max(minX, stageWidth - size - 2);
  const desired = stacks.map(stack => {
    const center = (stack.bbox.x + stack.bbox.width / 2) * scaleX;
    return { id: stack.id, center, x: Math.max(minX, Math.min(maxX, center - size / 2)) };
  });
  const order = [...desired.keys()].sort((a, b) => desired[a]!.x - desired[b]!.x || a - b);
  const positions = desired.map(() => minX);
  let cursor = minX;
  for (const index of order) {
    const x = Math.max(desired[index]!.x, cursor);
    positions[index] = x;
    cursor = x + size + gap;
  }
  let overflow = false;
  for (let slot = order.length - 1; slot >= 0; slot--) {
    const index = order[slot]!;
    const limit = slot === order.length - 1 ? maxX : positions[order[slot + 1]!]! - size - gap;
    if (positions[index]! > limit) positions[index] = limit;
    if (positions[index]! < minX) overflow = true;
  }
  if (order.length > 0 && positions[order[0]!]! < minX) overflow = true;
  const flow = overflow;
  if (flow) for (let slot = 0; slot < order.length; slot++) positions[order[slot]!] = minX + slot * (size + gap);
  const placements = desired.map((entry, index) => ({
    id: entry.id,
    x: positions[index]!,
    anchorX: entry.center,
    nudged: Math.abs(positions[index]! + size / 2 - entry.center) > 1,
  }));
  return { size, flow, placements };
}
