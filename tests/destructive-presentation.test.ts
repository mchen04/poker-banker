import { describe, expect, it } from 'vitest';
import { ApiError, UnverifiedResponseError } from '../src/client/data';
import {
  clearBankerDirectOpIds,
  clearDirectOpId,
  directFailureMessage,
  directOpId,
  entryDeleteBalanceAfter,
  formatUnsettledSums,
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

  it('formats non-zero unsettled sums with direction in words', () => {
    expect(formatUnsettledSums('0', '0', 'USD')).toEqual([]);
    expect(formatUnsettledSums('8000', '0', 'USD')).toEqual(['$80.00 owed to you']);
    expect(formatUnsettledSums('0', '4550', 'USD')).toEqual(['$45.50 you owe']);
    expect(formatUnsettledSums('8000', '4550', 'USD')).toEqual(['$80.00 owed to you', '$45.50 you owe']);
    expect(formatUnsettledSums('15000', '2000', 'JPY')).toEqual(['¥15,000 owed to you', '¥2,000 you owe']);
  });

  it('reuses one op_id across uncertain replies and rotates only on success, proven refusal or sign-out', () => {
    const scope = 'banker-a:restore-entry:s1:e1';
    const otherScope = 'banker-b:restore-entry:s1:e1';
    clearBankerDirectOpIds('banker-a');
    clearBankerDirectOpIds('banker-b');

    const first = directOpId(scope);
    const other = directOpId(otherScope);
    expect(directOpId(scope)).toBe(first);

    // Uncertain failures keep the same op_id so the server idempotency cache replays a committed write.
    clearDirectOpId(scope, new TypeError('Failed to fetch'));
    clearDirectOpId(scope, new UnverifiedResponseError(502));
    clearDirectOpId(scope, new ApiError('Gateway timeout', 408, 'timeout'));
    clearDirectOpId(scope, new ApiError('Server error', 500, 'request_failed'));
    expect(directOpId(scope)).toBe(first);

    clearDirectOpId(scope, new ApiError('Remove them from their games first', 409, 'player_seated'));
    const afterRefusal = directOpId(scope);
    expect(afterRefusal).not.toBe(first);

    clearDirectOpId(scope);
    const afterSuccess = directOpId(scope);
    expect(afterSuccess).not.toBe(afterRefusal);

    clearBankerDirectOpIds('banker-a');
    expect(directOpId(scope)).not.toBe(afterSuccess);
    expect(directOpId(otherScope)).toBe(other);
    clearBankerDirectOpIds('banker-a');
    clearBankerDirectOpIds('banker-b');
  });

  it('distinguishes proven server refusals from uncertain network failures', () => {
    expect(directFailureMessage(new ApiError('Reopen this session first', 409, 'session_closed'), 'Fallback', 'Uncertain')).toBe('Reopen this session first');
    expect(directFailureMessage(new TypeError('Failed to fetch'), 'Fallback', 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(new Error('Load failed'), 'Fallback', 'Uncertain')).toBe('Uncertain');
    expect(directFailureMessage(null, 'Fallback', 'Uncertain')).toBe('Uncertain');
  });
});
