import { describe, expect, it } from 'vitest';
import { estimatedFitWidthEm, fitSlotCapacityEm, staticSlotCapacityEm } from '../src/client/views/ui';
import { duration, money, resultMoney } from '../src/client/views/common';
import { MAX_MINOR } from '../src/domain/money';

function stubElement(
  classes: string[],
  parent?: { tagName?: string; classes?: string[]; dlClasses?: string[] },
) {
  const list = (names: string[] = []) => ({ contains: (name: string) => names.includes(name) });
  return {
    classList: list(classes),
    parentElement: parent
      ? {
          tagName: parent.tagName,
          classList: list(parent.classes),
          parentElement: parent.dlClasses
            ? { parentElement: { classList: list(parent.dlClasses) } }
            : null,
        }
      : null,
  };
}

describe('FitText overflow fast-path', () => {
  // Skip layout measurement when a label cannot overflow at >= 320 px wide so long tables and monthly reports draw faster.
  it('estimates conservative em widths and forces measurement for unfamiliar or non-ASCII glyphs', () => {
    expect(estimatedFitWidthEm('')).toBe(0);
    expect(estimatedFitWidthEm(money('5000', 'USD'))).toBeCloseTo(4.02, 2);
    expect(estimatedFitWidthEm(`+${money('10000', 'USD')}`)).toBeCloseTo(5.6, 2);
    expect(estimatedFitWidthEm('4 of 6 (66.67%)')).toBeGreaterThan(9.5);
    expect(estimatedFitWidthEm('WWWW')).toBeGreaterThan(estimatedFitWidthEm('1111'));
    expect(estimatedFitWidthEm('₹1,000.00')).toBe(Number.POSITIVE_INFINITY);
    expect(estimatedFitWidthEm('金額')).toBe(Number.POSITIVE_INFINITY);
  });

  it('skips short long-table Activity and Month Report labels while measuring huge amounts', () => {
    const entryAmount = stubElement(['fit-text', 'money-value', 'entry-amount']);
    const metricCell = stubElement(['fit-text', 'money-value'], { tagName: 'DD', dlClasses: ['metric-list'] });

    expect(fitSlotCapacityEm(entryAmount)).toBe(7.4);
    for (const label of [money('5000', 'USD'), `+${money('5000', 'USD')}`, money('10000', 'USD'), `+${money('10000', 'USD')}`, money('999999', 'USD')]) {
      expect(estimatedFitWidthEm(label), label).toBeLessThanOrEqual(fitSlotCapacityEm(entryAmount));
    }
    expect(estimatedFitWidthEm(money('12345678999', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(entryAmount));

    expect(fitSlotCapacityEm(metricCell)).toBe(13.5);
    for (const label of [resultMoney('-1000', 'USD'), resultMoney('125000', 'USD'), duration('28560000'), '4 of 6 (66.67%)', '+7.81 BB/hour', '21.08 BB/hour']) {
      expect(estimatedFitWidthEm(label), label).toBeLessThanOrEqual(fitSlotCapacityEm(metricCell));
    }
    expect(estimatedFitWidthEm(resultMoney(MAX_MINOR.toString(), 'USD'))).toBeGreaterThan(fitSlotCapacityEm(metricCell));
  });

  it('never skips tight 320 px multi-column totals or player-summary amounts that can overflow', () => {
    const totalsStrip = stubElement(['fit-text', 'money-value', 'totals-chips-value']);
    const totalsHero = stubElement(['fit-text', 'money-value', 'totals-hero-amount']);
    const playerSummary = stubElement(['fit-text', 'money-value'], { tagName: 'DD', dlClasses: ['player-summary'] });
    const reportSummary = stubElement(['fit-text', 'summary-value', 'money-value']);

    // 3-column .totals-strip is ~84.6 px at 320 px: $0.00 fits, $1,000.00 and $11,250.00 must measure.
    expect(estimatedFitWidthEm(money('0', 'USD'))).toBeLessThanOrEqual(fitSlotCapacityEm(totalsStrip));
    expect(estimatedFitWidthEm(money('100000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(totalsStrip));
    expect(estimatedFitWidthEm(money('1125000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(totalsStrip));

    // 2-column .totals-hero at 700 px uses 28 px font: $500.00 fits, $1,000.00 and $100,000.00 must measure.
    expect(estimatedFitWidthEm(money('50000', 'USD'))).toBeLessThanOrEqual(fitSlotCapacityEm(totalsHero));
    expect(estimatedFitWidthEm(money('100000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(totalsHero));
    expect(estimatedFitWidthEm(money('10000000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(totalsHero));

    // 3-column .player-summary is ~80 px at 320 px: $0.00 fits, $50.00 and +$100.00 must measure.
    expect(estimatedFitWidthEm(money('0', 'USD'))).toBeLessThanOrEqual(fitSlotCapacityEm(playerSummary));
    expect(estimatedFitWidthEm(money('5000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(playerSummary));
    expect(estimatedFitWidthEm(resultMoney('10000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(playerSummary));

    // 2-column .report-summary at ~432 px can be ~162 px wide at 34 px font.
    expect(estimatedFitWidthEm(resultMoney('10000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(reportSummary));
  });

  it('distinguishes playing vs cashed-out player positions, roster vs report debts, and unknown containers', () => {
    const playingPosition = stubElement(['fit-text', 'money-value', 'player-position'], { classes: ['player-position-wrap', 'bought'] });
    const cashedPosition = stubElement(['fit-text', 'money-value', 'player-position'], { classes: ['player-position-wrap'] });
    const rosterDebt = stubElement(['fit-text', 'debt', 'money-value'], { tagName: 'SMALL', classes: ['outstanding-balances'] });
    const reportDebt = stubElement(['fit-text', 'debt', 'money-value'], { tagName: 'P', classes: ['outstanding-balances'] });
    const rosterResult = stubElement(['fit-text', 'money-value', 'tone-up'], { classes: ['roster-results'] });
    const rosterEven = stubElement(['fit-text', 'money-value', 'tone-even'], { classes: ['roster-even'] });
    const playerBalance = stubElement(['fit-text', 'player-balance', 'owe']);
    const readingAmount = stubElement(['fit-text'], { classes: ['reading-amount'] });
    const unknownBox = stubElement(['fit-text', 'money-value'], { tagName: 'DIV', classes: ['custom-narrow'] });

    expect(estimatedFitWidthEm(money('45000', 'USD'))).toBeLessThanOrEqual(fitSlotCapacityEm(playingPosition));
    expect(estimatedFitWidthEm(money('100000', 'USD'))).toBeLessThanOrEqual(fitSlotCapacityEm(playingPosition));
    expect(estimatedFitWidthEm(resultMoney('10000', 'USD'))).toBeGreaterThan(fitSlotCapacityEm(cashedPosition));
    expect(estimatedFitWidthEm('Owes bank $50.00')).toBeLessThanOrEqual(fitSlotCapacityEm(rosterDebt));
    expect(estimatedFitWidthEm('Owes bank $50.00')).toBeGreaterThan(fitSlotCapacityEm(reportDebt));
    expect(estimatedFitWidthEm('+$500.00')).toBeLessThanOrEqual(fitSlotCapacityEm(rosterResult));
    expect(estimatedFitWidthEm('Even')).toBeLessThanOrEqual(fitSlotCapacityEm(rosterEven));

    expect(fitSlotCapacityEm(playerBalance)).toBe(0);
    expect(fitSlotCapacityEm(readingAmount)).toBe(0);
    expect(fitSlotCapacityEm(unknownBox)).toBe(0);
  });

  // Report metric-value cells resolve slot capacity from className alone so short cells skip MeasuredFitText layout effects.
  it('resolves metric-value capacity statically from className without parent DOM lookup', () => {
    const metricStandalone = stubElement(['fit-text', 'money-value', 'metric-value']);
    expect(staticSlotCapacityEm('fit-text money-value metric-value')).toBe(13.5);
    expect(fitSlotCapacityEm(metricStandalone)).toBe(13.5);
    expect(staticSlotCapacityEm('fit-text money-value metric-value-custom')).toBe(0);
    expect(staticSlotCapacityEm('fit-text money-value')).toBe(0);
  });
});
