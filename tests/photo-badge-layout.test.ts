import { describe, expect, it } from 'vitest';
import { initialStageSize, planBadges } from '../src/client/photo-cashout/badges';
import type { DetectedStack } from '../src/domain/photo-cashout';

function stack(index: number, x: number, y: number): DetectedStack {
  return { id: `stack-${index}`, label: `Stack ${index}`, colorFamily: 'red', swatchHex: '#c0392b', bbox: { x, y, width: 40, height: 90 }, seamYs: [], rawCount: 12, confidence: 'high', flags: [] };
}

function overlaps(a: { x: number; y: number }, b: { x: number; y: number }, size: number, gap: number) {
  return Math.abs(a.x - b.x) < size + gap - 0.01 && Math.abs(a.y - b.y) < size + gap - 0.01;
}

function expectPacked(count: number, stage: { width: number; height: number }, expectedSize: number) {
  const stacks = Array.from({ length: count }, (_, index) => stack(index + 1, 20 + index * 30, 40 + (index % 3) * 80));
  const plan = planBadges(stacks, { width: 360, height: 300 }, stage);
  expect(plan.size).toBe(expectedSize);
  expect(plan.placements).toHaveLength(count);
  for (const placement of plan.placements) {
    expect(placement.x).toBeGreaterThanOrEqual(4);
    expect(placement.y).toBeGreaterThanOrEqual(4);
    expect(placement.x + plan.size).toBeLessThanOrEqual(stage.width - 4 + 0.01);
    expect(placement.y + plan.size).toBeLessThanOrEqual(stage.height - 4 + 0.01);
  }
  for (let left = 0; left < plan.placements.length; left++) {
    for (let right = left + 1; right < plan.placements.length; right++) {
      expect(overlaps(plan.placements[left]!, plan.placements[right]!, plan.size, plan.compact ? 3 : 4)).toBe(false);
    }
  }
  return plan;
}

describe('photo badge layout', () => {
  it('keeps 44px badges inside a phone stage without overlap', () => {
    const plan = expectPacked(6, { width: 218, height: 182 }, 44);
    expect(plan.compact).toBe(false);
  });

  it('keeps 44px badges inside a desktop stage without overlap', () => {
    const plan = expectPacked(6, { width: 640, height: 240 }, 44);
    expect(plan.compact).toBe(false);
  });

  it('falls back to compact non-overlapping tags when dense stacks cannot fit 44px badges', () => {
    const plan = expectPacked(14, { width: 200, height: 150 }, 22);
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
