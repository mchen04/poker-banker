import type { DetectedStack } from '../../domain/photo-cashout';

export type StageSize = { width: number; height: number };
export type BadgePlacement = { id: string; x: number; y: number; anchorX: number; anchorY: number; nudged: boolean };
export type BadgePlan = { size: number; compact: boolean; placements: BadgePlacement[] };
type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

export function initialStageSize(photo?: { width: number; height: number }, viewport?: { width: number; height: number }): StageSize {
  const ratio = photo && photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 1;
  const view = viewport ?? (typeof window === 'undefined' ? null : { width: window.innerWidth, height: window.innerHeight });
  if (!view) return { width: 1, height: 1 };
  const available = Math.max(1, Math.min(view.width, 640) - 32);
  const cap = Math.min(view.height * 0.32, 240);
  const width = Math.max(1, Math.min(available, cap * ratio));
  return { width, height: width / ratio };
}

function overlapArea(point: Point, size: number, boxes: readonly Rect[]) {
  let total = 0;
  for (const box of boxes) {
    const width = Math.max(0, Math.min(point.x + size, box.x + box.width) - Math.max(point.x, box.x));
    const height = Math.max(0, Math.min(point.y + size, box.y + box.height) - Math.max(point.y, box.y));
    total += width * height;
  }
  return total;
}

function overlaps(a: Point, b: Point, size: number, gap: number) {
  return Math.abs(a.x - b.x) < size + gap - 0.01 && Math.abs(a.y - b.y) < size + gap - 0.01;
}

function gridSlots(stage: StageSize, size: number, gap: number) {
  const columns = Math.max(0, Math.floor((stage.width - 8 + gap) / (size + gap)));
  const rows = Math.max(0, Math.floor((stage.height - 8 + gap) / (size + gap)));
  const slots: Point[] = [];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) slots.push({ x: 4 + column * (size + gap), y: 4 + row * (size + gap) });
  return slots;
}

export function planBadges(stacks: readonly DetectedStack[], photo: { width: number; height: number }, stage: StageSize, options?: { maxSize?: number }): BadgePlan {
  const stageWidth = Math.max(stage.width, 1);
  const stageHeight = Math.max(stage.height, 1);
  const scaleX = stageWidth / Math.max(1, photo.width);
  const scaleY = stageHeight / Math.max(1, photo.height);
  const boxes: Rect[] = stacks.map(stack => ({
    x: stack.bbox.x * scaleX,
    y: stack.bbox.y * scaleY,
    width: stack.bbox.width * scaleX,
    height: stack.bbox.height * scaleY,
  }));
  const anchors = stacks.map((stack, index) => {
    const box = boxes[index]!;
    return {
      id: stack.id,
      anchorX: Math.max(4, Math.min(stageWidth - 4, box.x + box.width / 2)),
      anchorY: Math.max(4, Math.min(stageHeight - 4, box.y)),
      leftX: box.x,
      rightX: box.x + box.width,
      centerY: box.y + box.height / 2,
      bottomY: box.y + box.height,
    };
  });
  const minTop = boxes.length ? Math.min(...boxes.map(box => box.y)) : 0;
  const maxBottom = boxes.length ? Math.max(...boxes.map(box => box.y + box.height)) : stageHeight;

  const pack = (size: number, gap: number, allowOverlap: boolean): BadgePlacement[] | null => {
    if (anchors.length > 0 && (stageWidth < size + 8 || stageHeight < size + 8)) return null;
    const maxX = Math.max(4, stageWidth - size - 4);
    const maxY = Math.max(4, stageHeight - size - 4);
    const clamp = (point: Point): Point => ({ x: Math.max(4, Math.min(maxX, point.x)), y: Math.max(4, Math.min(maxY, point.y)) });
    const slots = gridSlots(stage, size, gap);
    const orders = [
      anchors.map((_, index) => index),
      anchors.map((_, index) => index).reverse(),
      [...anchors.keys()].sort((a, b) => anchors[a]!.anchorX - anchors[b]!.anchorX),
      [...anchors.keys()].sort((a, b) => anchors[b]!.anchorX - anchors[a]!.anchorX),
      [...anchors.keys()].sort((a, b) => anchors[a]!.anchorY - anchors[b]!.anchorY),
      [...anchors.keys()].sort((a, b) => anchors[b]!.anchorY - anchors[a]!.anchorY),
    ];
    let best: { placements: BadgePlacement[]; cost: number } | null = null;
    for (const order of orders) {
      const placements: (BadgePlacement | null)[] = anchors.map(() => null);
      const placed: Point[] = [];
      let cost = 0, failed = false;
      for (const index of order) {
        const anchor = anchors[index]!;
        const preferred = clamp({ x: anchor.anchorX - size / 2, y: anchor.anchorY - size - 4 });
        const candidates = size >= 44 ? [
          preferred,
          clamp({ x: anchor.anchorX - size / 2, y: anchor.bottomY + 4 }),
          clamp({ x: anchor.leftX, y: anchor.anchorY - size - 4 }),
          clamp({ x: anchor.rightX - size, y: anchor.anchorY - size - 4 }),
          clamp({ x: anchor.leftX, y: anchor.bottomY + 4 }),
          clamp({ x: anchor.rightX - size, y: anchor.bottomY + 4 }),
          ...slots.filter(slot => slot.y + size <= minTop + 0.5 || slot.y >= maxBottom - 0.5),
        ] : [
          preferred,
          clamp({ x: anchor.anchorX - size / 2, y: anchor.bottomY + 4 }),
          clamp({ x: anchor.leftX - size - 4, y: anchor.centerY - size / 2 }),
          clamp({ x: anchor.rightX + 4, y: anchor.centerY - size / 2 }),
          clamp({ x: anchor.leftX, y: anchor.anchorY - size - 4 }),
          clamp({ x: anchor.rightX - size, y: anchor.anchorY - size - 4 }),
          clamp({ x: anchor.leftX, y: anchor.bottomY + 4 }),
          clamp({ x: anchor.rightX - size, y: anchor.bottomY + 4 }),
          ...slots,
        ];
        let bestPoint: Point | null = null;
        let bestScore = Infinity;
        for (const candidate of candidates) {
          if (placed.some(point => overlaps(point, candidate, size, gap))) continue;
          const area = overlapArea(candidate, size, boxes);
          if (!allowOverlap && area > 0.5) continue;
          const distance = (candidate.x - preferred.x) ** 2 + (candidate.y - preferred.y) ** 2;
          const score = area * 100000 + distance;
          if (score < bestScore) { bestScore = score; bestPoint = candidate; }
        }
        if (!bestPoint) { failed = true; break; }
        placed.push(bestPoint);
        placements[index] = { id: anchor.id, x: bestPoint.x, y: bestPoint.y, anchorX: anchor.anchorX, anchorY: anchor.anchorY, nudged: Math.abs(bestPoint.x - preferred.x) > 2 || Math.abs(bestPoint.y - preferred.y) > 2 };
        cost += bestScore;
      }
      if (failed) continue;
      if (!best || cost < best.cost) best = { placements: placements as BadgePlacement[], cost };
    }
    return best?.placements ?? null;
  };

  const maxSize = Math.min(44, options?.maxSize ?? 44);
  if (maxSize >= 44) {
    const full = pack(44, 4, false);
    if (full) return { size: 44, compact: false, placements: full };
  }
  const tagSize = Math.min(22, maxSize);
  const tags = pack(tagSize, 3, false) ?? pack(tagSize, 3, true);
  return { size: tagSize, compact: true, placements: tags ?? [] };
}
