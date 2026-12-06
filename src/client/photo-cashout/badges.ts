import type { DetectedStack } from '../../domain/photo-cashout';

export type StageSize = { width: number; height: number };
export type BadgePlacement = { id: string; x: number; y: number; anchorX: number; anchorY: number; nudged: boolean };
export type BadgePlan = { size: number; compact: boolean; placements: BadgePlacement[] };

export function initialStageSize(photo?: { width: number; height: number }, viewport?: { width: number; height: number }): StageSize {
  const ratio = photo && photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 1;
  const view = viewport ?? (typeof window === 'undefined' ? null : { width: window.innerWidth, height: window.innerHeight });
  if (!view) return { width: 1, height: 1 };
  const available = Math.max(1, Math.min(view.width, 640) - 32);
  const cap = Math.min(view.height * 0.32, 240);
  const width = Math.max(1, Math.min(available, cap * ratio));
  return { width, height: width / ratio };
}

function gridSlots(stage: StageSize, size: number, gap: number) {
  const columns = Math.max(0, Math.floor((stage.width - 8 + gap) / (size + gap)));
  const rows = Math.max(0, Math.floor((stage.height - 8 + gap) / (size + gap)));
  const slots: { x: number; y: number }[] = [];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) slots.push({ x: 4 + column * (size + gap), y: 4 + row * (size + gap) });
  return slots;
}

export function planBadges(stacks: readonly DetectedStack[], photo: { width: number; height: number }, stage: StageSize): BadgePlan {
  const stageWidth = Math.max(stage.width, 1);
  const stageHeight = Math.max(stage.height, 1);
  const scaleX = stageWidth / Math.max(1, photo.width);
  const scaleY = stageHeight / Math.max(1, photo.height);
  const anchors = stacks.map(stack => ({
    id: stack.id,
    anchorX: Math.max(4, Math.min(stageWidth - 4, (stack.bbox.x + stack.bbox.width / 2) * scaleX)),
    anchorY: Math.max(4, Math.min(stageHeight - 4, stack.bbox.y * scaleY)),
  }));

  const pack = (size: number, gap: number): BadgePlan | null => {
    const maxX = Math.max(4, stageWidth - size - 4);
    const maxY = Math.max(4, stageHeight - size - 4);
    const slots = gridSlots(stage, size, gap);
    if (slots.length < anchors.length) return null;
    const used = new Set<number>();
    const placements: BadgePlacement[] = [];
    for (const anchor of anchors) {
      const desiredX = Math.max(4, Math.min(maxX, anchor.anchorX - size / 2));
      const desiredY = Math.max(4, Math.min(maxY, anchor.anchorY - size / 2));
      let bestIndex = -1;
      let bestDistance = Infinity;
      slots.forEach((slot, index) => {
        if (used.has(index)) return;
        const distance = (slot.x - desiredX) ** 2 + (slot.y - desiredY) ** 2;
        if (distance < bestDistance) { bestDistance = distance; bestIndex = index; }
      });
      if (bestIndex < 0) return null;
      used.add(bestIndex);
      const slot = slots[bestIndex]!;
      placements.push({ ...anchor, x: slot.x, y: slot.y, nudged: Math.abs(slot.x - desiredX) > 2 || Math.abs(slot.y - desiredY) > 2 });
    }
    return { size, compact: size < 44, placements };
  };

  return pack(44, 4) ?? pack(22, 3) ?? { size: 22, compact: true, placements: [] };
}
