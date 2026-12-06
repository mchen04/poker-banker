import { describe, expect, it } from 'vitest';
import { initialStageSize, planBadges, type BadgePlan } from '../src/client/photo-cashout/badges';
import type { DetectedStack } from '../src/domain/photo-cashout';

function stack(index: number, x: number, y: number): DetectedStack {
  return { id: `stack-${index}`, label: `Stack ${index}`, colorFamily: 'red', swatchHex: '#c0392b', bbox: { x, y, width: 40, height: 90 }, seamYs: [], rawCount: 12, confidence: 'high', flags: [] };
}

function overlaps(a: { x: number; y: number }, b: { x: number; y: number }, size: number, gap: number) {
  return Math.abs(a.x - b.x) < size + gap - 0.01 && Math.abs(a.y - b.y) < size + gap - 0.01;
}

function boxOverlap(plan: BadgePlan, placement: { x: number; y: number }, stacks: DetectedStack[], photo: { width: number; height: number }, stage: { width: number; height: number }) {
  const scaleX = stage.width / photo.width;
  const scaleY = stage.height / photo.height;
  let total = 0;
  for (const stack of stacks) {
    const box = { x: stack.bbox.x * scaleX, y: stack.bbox.y * scaleY, width: stack.bbox.width * scaleX, height: stack.bbox.height * scaleY };
    const width = Math.max(0, Math.min(placement.x + plan.size, box.x + box.width) - Math.max(placement.x, box.x));
    const height = Math.max(0, Math.min(placement.y + plan.size, box.y + box.height) - Math.max(placement.y, box.y));
    total += width * height;
  }
  return total;
}

function expectPacked(stacks: DetectedStack[], photo: { width: number; height: number }, stage: { width: number; height: number }, expectedSize: number, expectClear: boolean) {
  const plan = planBadges(stacks, photo, stage);
  expect(plan.size).toBe(expectedSize);
  expect(plan.placements).toHaveLength(stacks.length);
  for (const placement of plan.placements) {
    expect(placement.x).toBeGreaterThanOrEqual(4);
    expect(placement.y).toBeGreaterThanOrEqual(4);
    expect(placement.x + plan.size).toBeLessThanOrEqual(stage.width - 4 + 0.01);
    expect(placement.y + plan.size).toBeLessThanOrEqual(stage.height - 4 + 0.01);
    if (expectClear) expect(boxOverlap(plan, placement, stacks, photo, stage)).toBe(0);
  }
  for (let left = 0; left < plan.placements.length; left++) {
    for (let right = left + 1; right < plan.placements.length; right++) {
      expect(overlaps(plan.placements[left]!, plan.placements[right]!, plan.size, plan.compact ? 3 : 4)).toBe(false);
    }
  }
  return plan;
}

const sideView: DetectedStack[] = [
  { id: 'stack-1', label: 'Stack 1', colorFamily: 'green', swatchHex: '#1e8449', bbox: { x: 57, y: 146, width: 50, height: 45 }, seamYs: [], rawCount: 4, confidence: 'high', flags: [] },
  { id: 'stack-2', label: 'Stack 2', colorFamily: 'red', swatchHex: '#c0392b', bbox: { x: 107, y: 64, width: 87, height: 133 }, seamYs: [], rawCount: 15, confidence: 'high', flags: [] },
  { id: 'stack-3', label: 'Stack 3', colorFamily: 'white', swatchHex: '#f1efe9', bbox: { x: 194, y: 39, width: 92, height: 163 }, seamYs: [], rawCount: 20, confidence: 'high', flags: [] },
];

describe('photo badge layout', () => {
  it('never plans 44px overlay badges even when the stage has headroom', () => {
    const stacks = Array.from({ length: 4 }, (_, index) => stack(index + 1, 20 + index * 70, 90));
    const plan = expectPacked(stacks, { width: 360, height: 300 }, { width: 218, height: 182 }, 22, true);
    expect(plan.compact).toBe(true);
    expect(plan.size).toBe(22);
  });

  it('keeps desktop photo markers clear of the stack boxes at 22px', () => {
    const stacks = [stack(1, 20, 90), stack(2, 160, 90), stack(3, 300, 90)];
    const plan = expectPacked(stacks, { width: 360, height: 300 }, { width: 640, height: 240 }, 22, true);
    expect(plan.compact).toBe(true);
  });

  it('falls back to compact tags when tightly cropped side-view stacks leave no 44px headroom', () => {
    for (const stage of [{ width: 254, height: 182 }, { width: 336, height: 240 }, { width: 640, height: 240 }]) {
      const plan = expectPacked(sideView, { width: 319, height: 228 }, stage, 22, true);
      expect(plan.compact).toBe(true);
    }
  });

  it('plans inspector tags at 22px when asked for a smaller maximum', () => {
    const plan = planBadges(sideView, { width: 319, height: 228 }, { width: 336, height: 240 }, { maxSize: 22 });
    expect(plan.size).toBe(22);
    expect(plan.compact).toBe(true);
    expect(plan.placements).toHaveLength(3);
    for (const placement of plan.placements) {
      expect(placement.x).toBeGreaterThanOrEqual(4);
      expect(placement.y).toBeGreaterThanOrEqual(4);
      expect(placement.x + plan.size).toBeLessThanOrEqual(336 - 4 + 0.01);
      expect(placement.y + plan.size).toBeLessThanOrEqual(240 - 4 + 0.01);
    }
  });

  it('falls back to compact in a stage shorter than a 44px badge', () => {
    const stacks = [stack(1, 100, 10)];
    const plan = planBadges(stacks, { width: 360, height: 300 }, { width: 200, height: 40 });
    expect(plan.compact).toBe(true);
    expect(plan.size).toBe(22);
    expect(plan.placements).toHaveLength(1);
    expect(plan.placements[0]!.x + plan.size).toBeLessThanOrEqual(200 - 4 + 0.01);
    expect(plan.placements[0]!.y + plan.size).toBeLessThanOrEqual(40 - 4 + 0.01);
    expect(planBadges(stacks, { width: 360, height: 300 }, { width: 1, height: 1 }).placements).toEqual([]);
  });

  it('falls back to compact off-chip tags when dense stacks cannot fit 44px badges', () => {
    const stacks = Array.from({ length: 6 }, (_, index) => stack(index + 1, 20 + index * 30, 40 + (index % 3) * 80));
    const plan = expectPacked(stacks, { width: 360, height: 300 }, { width: 218, height: 182 }, 22, true);
    expect(plan.compact).toBe(true);
  });

  it('falls back to compact tags for a short landscape stage', () => {
    const plan = expectPacked(sideView, { width: 319, height: 228 }, { width: 175, height: 125 }, 22, true);
    expect(plan.compact).toBe(true);
  });

  it('falls back to compact non-overlapping tags when many dense stacks cannot fit 44px badges', () => {
    const stacks = Array.from({ length: 14 }, (_, index) => stack(index + 1, 20 + index * 30, 40 + (index % 3) * 80));
    const plan = expectPacked(stacks, { width: 360, height: 300 }, { width: 200, height: 150 }, 22, false);
    expect(plan.compact).toBe(true);
  });

  it('links nudged badges back to their stack anchor', () => {
    const stacks = [stack(1, 100, 40), stack(2, 100, 40), stack(3, 100, 40)];
    const plan = planBadges(stacks, { width: 360, height: 300 }, { width: 218, height: 182 });
    expect(plan.placements.some(placement => placement.nudged)).toBe(true);
    for (const placement of plan.placements) expect(placement.anchorX).toBeCloseTo((100 + 20) / 360 * 218, 5);
  });

  it('never positions badges outside the stage when the stage cannot pack them', () => {
    const stacks = Array.from({ length: 10 }, (_, index) => stack(index + 1, index * 5, index * 5));
    const plan = planBadges(stacks, { width: 360, height: 300 }, { width: 100, height: 50 });
    expect(plan.placements).toEqual([]);
  });

  it('derives deterministic initial dimensions from the photo ratio and viewport', () => {
    const size = initialStageSize({ width: 300, height: 900 }, { width: 393, height: 852 });
    expect(size.width / size.height).toBeCloseTo(1 / 3, 5);
    expect(size.height).toBeLessThanOrEqual(240);
  });
});
