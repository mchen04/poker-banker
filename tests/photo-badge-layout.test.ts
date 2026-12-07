import { describe, expect, it } from 'vitest';
import { estimatedTagWidth, initialStageSize, planTagRail, type RailPlan } from '../src/client/photo-cashout/badges';
import type { DetectedStack } from '../src/domain/photo-cashout';

function stack(index: number, x: number, y: number, width = 40, flags: DetectedStack['flags'] = [], confidence: DetectedStack['confidence'] = 'medium'): DetectedStack {
  return { id: `stack-${index}`, label: `Stack ${index}`, colorFamily: 'red', swatchHex: '#c0392b', bbox: { x, y, width, height: 90 }, seamYs: [], rawCount: 12, confidence, flags };
}

const sideView: DetectedStack[] = [
  { id: 'stack-1', label: 'Stack 1', colorFamily: 'green', swatchHex: '#1e8449', bbox: { x: 57, y: 146, width: 50, height: 45 }, seamYs: [], rawCount: 4, confidence: 'medium', flags: [] },
  { id: 'stack-2', label: 'Stack 2', colorFamily: 'red', swatchHex: '#c0392b', bbox: { x: 107, y: 64, width: 87, height: 133 }, seamYs: [], rawCount: 15, confidence: 'medium', flags: [] },
  { id: 'stack-3', label: 'Stack 3', colorFamily: 'white', swatchHex: '#f1efe9', bbox: { x: 194, y: 39, width: 92, height: 163 }, seamYs: [], rawCount: 20, confidence: 'medium', flags: [] },
];

function expectNoOverlap(plan: RailPlan) {
  const sorted = [...plan.placements].sort((a, b) => a.x - b.x);
  for (let index = 1; index < sorted.length; index++) {
    expect(sorted[index]!.x).toBeGreaterThanOrEqual(sorted[index - 1]!.x + sorted[index - 1]!.width - 0.01);
  }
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
      expect(placement.x + placement.width).toBeLessThanOrEqual(stage.width - 2 + 0.01);
      expect(placement.anchorX).toBeCloseTo((entry.bbox.x + entry.bbox.width / 2) / photo.width * stage.width, 5);
      if (!placement.nudged) expect(placement.x + placement.width / 2).toBeCloseTo(placement.anchorX, 1);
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
        if (!plan.flow) expect(placement.x + placement.width).toBeLessThanOrEqual(width - 2 + 0.01);
      }
    }
  });

  it('budgets wider tags for flagged and double-digit stacks', () => {
    expect(estimatedTagWidth(0, stack(1, 0, 0))).toBe(22);
    expect(estimatedTagWidth(0, stack(1, 0, 0, 40, ['occluded']))).toBe(38);
    expect(estimatedTagWidth(9, stack(10, 0, 0))).toBe(28);
    expect(estimatedTagWidth(9, stack(10, 0, 0, 40, ['pitch_mismatch']))).toBe(44);
    const stacks = [stack(1, 10, 20, 40, ['occluded']), stack(2, 60, 20, 40, ['unseparated']), stack(3, 110, 20)];
    const plan = planTagRail(stacks, { width: 200, height: 200 }, { width: 150, height: 200 });
    expect(plan.placements.map(placement => placement.width)).toEqual([38, 38, 22]);
    expectNoOverlap(plan);
  });

  it('keeps twelve and double-digit tags from overlapping or clipping', () => {
    const stacks = Array.from({ length: 12 }, (_, index) => stack(index + 1, index * 22, 20, 20, index % 3 === 0 ? ['occluded'] : []));
    for (const width of [180, 240, 320, 640]) {
      const plan = planTagRail(stacks, { width: 360, height: 300 }, { width, height: 240 });
      expectNoOverlap(plan);
      for (const placement of plan.placements) {
        if (!plan.flow) expect(placement.x + placement.width).toBeLessThanOrEqual(width - 2 + 0.01);
      }
      expect(plan.placements[9]!.width).toBeGreaterThanOrEqual(44);
    }
  });

  it('honors measured widths wider than the estimate without overlapping', () => {
    const stacks = [stack(1, 20, 20), stack(2, 120, 20), stack(3, 220, 20)];
    const plan = planTagRail(stacks, { width: 300, height: 200 }, { width: 130, height: 200 }, { widths: [52, 46, 40] });
    expect(plan.placements.map(placement => placement.width)).toEqual([52, 46, 40]);
    expect(plan.flow).toBe(true);
    expectNoOverlap(plan);
  });

  it('flows a tightly packed stage without overlapping tags', () => {
    const stacks = [stack(1, 6, 20, 30, ['occluded']), stack(2, 60, 20, 30, ['unseparated']), stack(3, 120, 20, 30)];
    const plan = planTagRail(stacks, { width: 200, height: 200 }, { width: 100, height: 200 });
    expect(plan.flow).toBe(true);
    expectNoOverlap(plan);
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
