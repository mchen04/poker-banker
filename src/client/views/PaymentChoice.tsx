import type { PaymentMethod } from '../../domain/session';
import { methodLabel } from './common';

export const PAYMENT_METHODS: readonly PaymentMethod[] = ['cash', 'venmo', 'zelle'];

export function PaymentChoice({
  label,
  groupLabel = 'Payment method',
  paidNow,
  method,
  onChange,
  disclosure,
}: {
  label: string;
  groupLabel?: string;
  paidNow: boolean;
  method: PaymentMethod | null;
  onChange: (next: { paidNow: boolean; method: PaymentMethod | null }) => void;
  disclosure?: string;
}) {
  return <fieldset className="payment-choice choice-field" aria-label={groupLabel}>
    <legend>{label}</legend>
    <div className="choice-options">
      <button type="button" aria-pressed={!paidNow} onClick={() => onChange({ paidNow: false, method })}>Unpaid</button>
      {PAYMENT_METHODS.map(item => <button key={item} type="button" aria-pressed={paidNow && method === item} onClick={() => onChange({ paidNow: true, method: item })}>{methodLabel(item)}</button>)}
    </div>
    {disclosure && <p className="payment-default" data-testid="payment-default">{disclosure}</p>}
  </fieldset>;
}

export function PaymentMethods({
  label = 'Payment method',
  value,
  change,
}: {
  label?: string;
  value: PaymentMethod;
  change: (value: PaymentMethod) => void;
}) {
  return <fieldset className="payment-choice choice-field">
    <legend>{label}</legend>
    <div className="choice-options">
      {PAYMENT_METHODS.map(method => <button key={method} type="button" aria-pressed={value === method} onClick={() => change(method)}>{methodLabel(method)}</button>)}
    </div>
  </fieldset>;
}

export function PaymentDirection({
  value,
  change,
}: {
  value: 'payment_in' | 'payment_out';
  change: (value: 'payment_in' | 'payment_out') => void;
}) {
  return <fieldset className="payment-directions choice-field" aria-label="Payment direction">
    <legend>Payment direction</legend>
    <div className="choice-options">
      <button type="button" aria-pressed={value === 'payment_in'} onClick={() => change('payment_in')}>Player pays bank</button>
      <button type="button" aria-pressed={value === 'payment_out'} onClick={() => change('payment_out')}>Bank pays player</button>
    </div>
  </fieldset>;
}
