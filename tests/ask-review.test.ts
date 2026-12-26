import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ProposalPreview, ProposalWarning, StepPreview } from '../src/server/ops/proposal-engine';
import { buildReviewModel } from '../src/client/views/AskReview';

const baseStep = (over: Partial<StepPreview>): StepPreview => ({
  index: 0, name: null, op: 'entries.add', destructive: false, summary: 'buy_in $100.00 for "Maya"',
  currency: 'USD', session: { ref: 's1', name: 'Friday Night' }, player: { ref: 'p1', display_name: 'Maya' },
  amounts: { kind: 'buy_in', amount_minor: '10000' }, balance_delta: null, ...over,
});

// Proposal review orders deletions first with per-currency unsettled sums and sorts danger alerts ahead of warnings.
describe('buildReviewModel', () => {
  it('places destructive steps first with per-currency unsettled sums and sorts danger alerts before warnings', () => {
    const steps: StepPreview[] = [
      baseStep({ index: 0, op: 'entries.add', summary: 'buy_in $100.00 for "Maya"', amounts: { kind: 'buy_in', amount_minor: '10000' }, balance_delta: { player_ref: 'p1', display_name: 'Maya', before_balance_minor: '0', after_balance_minor: '10000', before_state: 'seated', after_state: 'playing', before_result_minor: null, after_result_minor: null } }),
      baseStep({ index: 1, op: 'sessions.close', summary: 'Close "Friday Night" with $20.00 chip shortfall', amounts: { discrepancy_minor: '-2000' } }),
      baseStep({ index: 2, op: 'seats.remove', destructive: true, summary: 'Remove "Leo" from "Friday Night" (voids 2 entries)', currency: 'USD', amounts: { balance_before_minor: '5000', voided_entry_count: 2 } }),
      baseStep({ index: 3, op: 'sessions.delete', destructive: true, summary: 'Delete game "Tokyo Game" (2 seated, 3 live entries)', currency: 'JPY', session: { ref: 's2', name: 'Tokyo Game' }, amounts: { owed_to_banker_minor: '0', owed_by_banker_minor: '3000' } }),
      baseStep({ index: 4, op: 'entries.add', summary: 'payment_in $50.00 for "Maya"', amounts: { kind: 'payment_in', amount_minor: '5000' } }),
    ];
    const preview: ProposalPreview = {
      note: 'Records poker amounts only; never moves real money.',
      destructive_count: 2,
      display_order: [2, 3, 0, 1, 4],
      steps,
      pre_state: { sessions: [], players: [], entries: [] },
      sessions_after: [],
      players_after: [],
    };
    const warnings: ProposalWarning[] = [
      { code: 'timer_auto_start', severity: 'warn', step_index: 0, step_name: null, message: 'First buy-in starts timer.', session_id: 's1', player_id: 'p1', currency: null, amount_minor: null, details: {} },
      { code: 'chip_discrepancy', severity: 'danger', step_index: 1, step_name: null, message: 'Chip shortfall of $20.00.', session_id: 's1', player_id: null, currency: 'USD', amount_minor: '-2000', details: {} },
      { code: 'duplicate_roster_name', severity: 'warn', step_index: 0, step_name: null, message: 'Duplicate Alex.', session_id: null, player_id: 'p2', currency: null, amount_minor: null, details: {} },
    ];

    const model = buildReviewModel({ preview, warnings });
    expect(model.count).toBe(5);
    expect(model.groups.map(g => g.kind)).toEqual(['delete', 'add', 'edit']);
    expect(model.groups[0]!.heading).toBe('2 deletions and removals');
    expect(model.groups[0]!.unsettledSummary).toBe('Unsettled: Bank owes ¥3,000 JPY, Owes bank $50.00 USD');
    expect(model.groups[1]!.items[0]!.label).toBe('Buy-in $100.00 for "Maya"');
    expect(model.groups[1]!.items[0]!.detail).toContain('Paid up → Owes bank $100.00');
    expect(model.groups[1]!.items[1]!.label).toBe('Player paid bank $50.00 for "Maya"');
    expect(model.groups[1]!.items[1]!.amount).toBe('+$50.00');
    expect(model.groups[1]!.items[1]!.tone).toBe('positive');
    expect(model.alerts.map(a => [a.code, a.severity, a.title])).toEqual([
      ['chip_discrepancy', 'danger', 'Chip discrepancy'],
      ['timer_auto_start', 'warn', 'Timer starts automatically'],
      ['duplicate_roster_name', 'warn', 'Duplicate player name'],
    ]);
  });

  it('omits unsettled summary when destructive steps have zero unsettled balance', () => {
    const preview: ProposalPreview = {
      note: 'Records poker amounts only; never moves real money.',
      destructive_count: 1,
      display_order: [0],
      steps: [baseStep({ index: 0, op: 'players.delete', destructive: true, summary: 'Delete roster player "Sam"', currency: null, session: null, amounts: { display_name: 'Sam', deleted: true } })],
      pre_state: { sessions: [], players: [], entries: [] },
      sessions_after: [],
      players_after: [],
    };
    const model = buildReviewModel({ preview, warnings: [] });
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0]!.heading).toBe('1 deletion or removal');
    expect(model.groups[0]!.unsettledSummary).toBeNull();
  });

  it('matches /ask and /ask/ in vercel.json SPA routing', () => {
    const vercel = JSON.parse(readFileSync('vercel.json', 'utf8')) as { routes: { src?: string; dest?: string }[] };
    const spa = vercel.routes.find(r => r.dest === '/index.html');
    expect(spa?.src).toBeDefined();
    const re = new RegExp(`^${spa!.src}$`);
    expect(re.test('/ask')).toBe(true);
    expect(re.test('/ask/')).toBe(true);
    expect(re.test('/ask/extra')).toBe(false);
  });
});
