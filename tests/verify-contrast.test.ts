import { describe, expect, it } from 'vitest';
import { compositeRgba, contrastRatioRgba, effectiveContrastFromChain, parseRgba } from '../.claude/skills/verify-poker-banker/scripts/mobile';

// Intent: transparent player action buttons must composite against their actual opaque ancestor
// surface rather than dropping alpha to black (2.40:1).
describe('mobile audit live contrast helper', () => {
  it('measures transparent player actions against light and dark canvas surfaces without relaxing 4.5:1', () => {
    const lightFg = parseRgba('rgb(35, 84, 56)')!;
    const lightCanvas = parseRgba('rgb(246, 244, 239)')!;
    const transparent = parseRgba('rgba(0, 0, 0, 0)')!;
    const lightRatio = effectiveContrastFromChain(lightFg, [transparent, transparent, lightCanvas]);
    expect(Number(lightRatio.toFixed(2))).toBe(7.97);
    expect(lightRatio).toBeGreaterThanOrEqual(4.5);

    const darkFg = parseRgba('rgb(108, 192, 147)')!;
    const darkCanvas = parseRgba('rgb(11, 17, 14)')!;
    const darkRatio = effectiveContrastFromChain(darkFg, [transparent, darkCanvas]);
    expect(Number(darkRatio.toFixed(2))).toBe(8.72);
    expect(darkRatio).toBeGreaterThanOrEqual(4.5);
  });

  it('composites translucent layers over opaque ancestors and rejects genuinely low-contrast buttons', () => {
    const fg = parseRgba('rgb(150, 150, 150)')!;
    const overlay = parseRgba('rgba(255, 255, 255, 0.5)')!;
    const bg = parseRgba('rgb(200, 200, 200)')!;
    const blended = compositeRgba(overlay, bg);
    expect(blended.map(Math.round)).toEqual([228, 228, 228, 1]);
    const lowRatio = effectiveContrastFromChain(fg, [overlay, bg]);
    expect(lowRatio).toBeLessThan(4.5);
    expect(contrastRatioRgba(parseRgba('rgb(0, 0, 0)')!, parseRgba('rgb(255, 255, 255)')!)).toBeCloseTo(21, 1);
  });
});
