import { describe, expect, it } from 'vitest';
import { initialStageSize, planTagRail, type RailPlan } from '../src/client/photo-cashout/badges';
import type { DetectedStack } from '../src/domain/photo-cashout';

function stack(index: number, x: number, y: number, width = 40): DetectedStack {
  return { id: `stack-${index}`, label: `Stack ${index}`, colorFamily: 'red', swatchHex: '#c0392b', bbox: { x, y, width, height: 90 }, seamYs: [], rawCount: 12, confidence: 'high', flags: [] };
}

const sideView: DetectedStack[] = [
  { id: 'stack-1', label: 'Stack 1', colorFamily: 'green', swatchHex: '#1e8449', bbox: { x: 57, y: 146, width: 50, height: 45 }, seamYs: [], rawCount: 4, confidence: 'high', flags: [] },
  { id: 'stack-2', label: 'Stack 2', colorFamily: 'red', swatchHex: '#c0392b', bbox: { x: 107, y: 64, width: 87, height: 133 }, seamYs: [], rawCount: 15, confidence: 'high', flags: [] },
  { id: 'stack-3', label: 'Stack 3', colorFamily: 'white', swatchHex: '#f1efe9', bbox: { x: 194, y: 39, width: 92, height: 163 }, seamYs: [], rawCount: 20, confidence: 'high', flags: [] },
];

function expectNoOverlap(plan: RailPlan) {
  const sorted = [...plan.placements].sort((a, b) => a.x - b.x);
  for (let index = 1; index < sorted.length; index++) expect(sorted[index]!.x).toBeGreaterThanOrEqual(sorted[index - 1]!.x + plan.size - 0.01);
}

describe('photo tag rail layout', () => {
  it('aligns each tag above its stack center when the stage has room', () => {
    const stage = { width: 336, height: 240 };
    const photo = { width: 319, height: 228 };
    const plan = planTagRail(sideView, photo, stage);
    expect(plan.size).toBe(22);
    expect(plan.flow).toBe(false);
    expect(plan.placements).toHaveLength(3);
    expectNoOverlap(plan);
    sideView.forEach((entry, index) => {
      const placement = plan.placements[index]!;
      expect(placement.x).toBeGreaterThanOrEqual(2);
      expect(placement.x + plan.size).toBeLessThanOrEqual(stage.width - 2 + 0.01);
      expect(placement.anchorX).toBeCloseTo((entry.bbox.x + entry.bbox.width / 2) / photo.width * stage.width, 5);
      if (!placement.nudged) expect(placement.x + plan.size / 2).toBeCloseTo(placement.anchorX, 1);
    });
  });

  it('keeps tags ordered left to right with zero tag-to-tag overlap on a wide stage', () => {
    const stacks = [stack(1, 20, 90), stack(2, 160, 90), stack(3, 300, 90)];
    const plan = planTagRail(stacks, { width: 360, height: 300 }, { width: 640, height: 240 });
    expect(plan.flow).toBe(false);
    expect(plan.placements.map(placement => placement.anchorX)).toEqual([...plan.placements.map(placement => placement.anchorX)].sort((a, b) => a - b));
    expectNoOverlap(plan);
  });

  it('falls back to a flowing rail when the stage is too narrow for every tag', () => {
    const plan = planTagRail(sideView, { width: 319, height: 228 }, { width: 48, height: 200 });
    expect(plan.flow).toBe(true);
    expect(plan.placements).toHaveLength(3);
    expect(plan.placements.every(placement => placement.x >= 2)).toBe(true);
  });

  it('falls back to a flowing rail for dense stacks on a narrow phone stage', () => {
    const stacks = Array.from({ length: 6 }, (_, index) => stack(index + 1, index * 50, 40, 40));
    const plan = planTagRail(stacks, { width: 360, height: 300 }, { width: 130, height: 180 });
    expect(plan.flow).toBe(true);
    expect(plan.placements).toHaveLength(6);
  });

  it('never plans tags outside the stage when they fit', () => {
    for (const width of [40, 80, 130, 218, 336, 640]) {
      const plan = planTagRail(sideView, { width: 319, height: 228 }, { width, height: 240 });
      for (const placement of plan.placements) {
        expect(placement.x).toBeGreaterThanOrEqual(1.99);
        if (!plan.flow) expect(placement.x + plan.size).toBeLessThanOrEqual(width - 2 + 0.01);
      }
    }
  });

  it('returns an empty rail for no stacks', () => {
    const plan = planTagRail([], { width: 319, height: 228 }, { width: 336, height: 240 });
    expect(plan.flow).toBe(false);
    expect(plan.placements).toEqual([]);
  });

  it('derives deterministic initial dimensions from the photo ratio and viewport', () => {
    const size = initialStageSize({ width: 300, height: 900 }, { width: 393, height: 852 });
    expect(size.width / size.height).toBeCloseTo(1 / 3, 5);
    expect(size.height).toBeLessThanOrEqual(240);
  });
});
