import { describe, expect, it } from 'vitest';
import { AccountChangedError, ApiError, UnverifiedResponseError } from '../src/client/data';
import {
  clearBankerDirectOpIds,
  clearDirectOpId,
  clearDirectOpPrefix,
  directFailureMessage,
  directOpId,
  entryDeleteBalanceAfter,
  unsettledSumParts,
} from '../src/client/views/Destructive';

describe('destructive confirmation and recovery helpers', () => {
  it('computes the player balance left unsettled after deleting an entry', () => {
    // Deleting a paid buy-in leaves its paired payment in place, so the bank owes the player.
    expect(entryDeleteBalanceAfter({ kind: 'buy_in', amount_minor: '5000' }, { balance_minor: '0' })).toBe(-5000n);
    expect(entryDeleteBalanceAfter({ kind: 'buy_in', amount_minor: '5000' }, { balance_minor: '5000' })).toBe(0n);
    expect(entryDeleteBalanceAfter({ kind: 'cash_out', amount_minor: '12000' }, { balance_minor: '-12000' })).toBe(0n);
    expect(entryDeleteBalanceAfter({ kind: 'payment_in', amount_minor: '5000' }, { balance_minor: '0' })).toBe(5000n);
    expect(entryDeleteBalanceAfter({ kind: 'payment_out', amount_minor: '4000' }, { balance_minor: '0' })).toBe(-4000n);
    expect(entryDeleteBalanceAfter({ kind: 'expense', amount_minor: '1500' }, { balance_minor: '5000' })).toBeNull();
    expect(entryDeleteBalanceAfter({ kind: 'buy_in', amount_minor: '5000' }, undefined)).toBeNull();
  });

  it('derives unsettled sum parts with direction in words for the rendered warning', () => {
    expect(unsettledSumParts('0', '0', 'USD')).toEqual([]);
    expect(unsettledSumParts('8000', '0', 'USD')).toEqual([{ key: 'to', amount: '$80.00', label: 'owed to you' }]);
    expect(unsettledSumParts('0', '4550', 'USD')).toEqual([{ key: 'by', amount: '$45.50', label: 'you owe' }]);
    expect(unsettledSumParts('8000', '4550', 'USD')).toEqual([
      { key: 'to', amount: '$80.00', label: 'owed to you' },
      { key: 'by', amount: '$45.50', label: 'you owe' },
    ]);
    expect(unsettledSumParts('15000', '2000', 'JPY')).toEqual([
      { key: 'to', amount: '¥15,000', label: 'owed to you' },
      { key: 'by', amount: '¥2,000', label: 'you owe' },
    ]);
  });

  it('reuses one op_id per instance across uncertain replies and rotates on new cycles, refusals or sign-out', () => {
    const firstRemoval = 'banker-a:restore-seat:s1:p1:2026-12-25T10:00:00.000Z:rem1';
    const secondRemoval = 'banker-a:restore-seat:s1:p1:2026-12-25T10:05:00.000Z:rem2';
    const otherBanker = 'banker-b:restore-seat:s1:p1:2026-12-25T10:00:00.000Z:rem1';
    clearBankerDirectOpIds('banker-a');
    clearBankerDirectOpIds('banker-b');

    const first = directOpId(firstRemoval);
    const other = directOpId(otherBanker);
    expect(directOpId(firstRemoval)).toBe(first);

    // Uncertain failures keep the same op_id so the server idempotency cache replays a committed write.
    clearDirectOpId(firstRemoval, new TypeError('Failed to fetch'));
    clearDirectOpId(firstRemoval, new UnverifiedResponseError(502));
    clearDirectOpId(firstRemoval, new ApiError('Gateway timeout', 408, 'timeout'));
    clearDirectOpId(firstRemoval, new ApiError('Server error', 500, 'request_failed'));
    expect(directOpId(firstRemoval)).toBe(first);

    // A later removal instance gets a distinct op_id even if the first reply was lost.
    expect(directOpId(secondRemoval)).not.toBe(first);

    // Prefix cleanup clears cached restore scopes once the entity is observed active again.
    clearDirectOpPrefix('banker-a:restore-seat:s1:p1:');
    expect(directOpId(firstRemoval)).not.toBe(first);

    const beforeRefusal = directOpId(secondRemoval);
    clearDirectOpId(secondRemoval, new ApiError('Remove them from their games first', 409, 'player_seated'));
    expect(directOpId(secondRemoval)).not.toBe(beforeRefusal);

    const beforeSuccess = directOpId(secondRemoval);
    clearDirectOpId(secondRemoval);
    expect(directOpId(secondRemoval)).not.toBe(beforeSuccess);

    clearBankerDirectOpIds('banker-a');
    expect(directOpId(otherBanker)).toBe(other);
    clearBankerDirectOpIds('banker-b');
  });

  it('shows uncertain retry guidance for non-proven failures and server messages for proven refusals or auth errors', () => {
    expect(directFailureMessage(new ApiError('Reopen this session first', 409, 'session_closed'), 'Uncertain')).toBe('Reopen this session first');
    expect(directFailureMessage(new ApiError('Sign in to continue', 401, 'unauthorized'), 'Uncertain')).toBe('Sign in to continue');
    expect(directFailureMessage(new AccountChangedError('banker-a'), 'Uncertain')).toContain('Account changed');
    expect(directFailureMessage(new TypeError('Failed to fetch'), 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(new Error('Load failed'), 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(new UnverifiedResponseError(502), 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(new ApiError('Timed out', 408, 'timeout'), 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(new ApiError('Server failed', 500, 'request_failed'), 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(new ApiError('Too many requests', 429, 'rate_limited'), 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(null, 'Uncertain')).toBe('Uncertain');
  });
});
