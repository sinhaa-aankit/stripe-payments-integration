import type { Fact } from '../../src/domain/facts';
import {
  canTransition,
  decide,
  isTerminal,
  TRANSITIONS,
  type OrderSnapshot,
  type OrderStatus,
} from '../../src/domain/orderMachine';

type OrderFact = Exclude<Fact, { kind: 'refund_updated' }>;

const T0 = new Date('2026-12-01T10:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

function order(overrides: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    id: '7d3c3c1e-58b5-4d5c-9a4e-1f0a8b6d2c11',
    kind: 'ONE_TIME',
    status: 'PENDING',
    amount: 4900,
    currency: 'usd',
    amountRefunded: 0,
    lastEventAt: null,
    paymentIntentId: null,
    subscriptionId: null,
    customerId: null,
    customerEmail: null,
    paidAt: null,
    ...overrides,
  };
}

const completed = (
  overrides: Partial<Extract<OrderFact, { kind: 'checkout_completed' }>> = {},
): OrderFact => ({
  kind: 'checkout_completed',
  ref: {},
  paid: true,
  amountTotal: 4900,
  currency: 'usd',
  paymentIntentId: 'pi_1',
  customerId: 'cus_1',
  email: 'a@example.com',
  ...overrides,
});
const refunded = (amountRefunded: number): OrderFact => ({
  kind: 'charge_refunded',
  ref: {},
  amountRefunded,
});

describe('transition table', () => {
  it('has no way out of terminal states', () => {
    for (const kind of ['ONE_TIME', 'SUBSCRIPTION'] as const) {
      expect(isTerminal(kind, 'REFUNDED')).toBe(true);
      expect(isTerminal(kind, 'CANCELED')).toBe(true);
    }
  });

  it('never allows an order to go back to PENDING', () => {
    for (const kind of ['ONE_TIME', 'SUBSCRIPTION'] as const) {
      for (const from of Object.keys(TRANSITIONS[kind]) as OrderStatus[]) {
        expect(canTransition(kind, from, 'PENDING')).toBe(false);
      }
    }
  });

  it('keeps refunds to one-time orders and PAST_DUE to subscriptions', () => {
    expect(canTransition('ONE_TIME', 'PAID', 'REFUNDED')).toBe(true);
    expect(canTransition('SUBSCRIPTION', 'PAID', 'REFUNDED')).toBe(false);
    expect(canTransition('SUBSCRIPTION', 'PAID', 'PAST_DUE')).toBe(true);
    expect(canTransition('ONE_TIME', 'PAID', 'PAST_DUE')).toBe(false);
    expect(canTransition('ONE_TIME', 'PAID', 'CANCELED')).toBe(false);
  });
});

describe('checkout events', () => {
  it('marks a pending order paid and links the Stripe ids', () => {
    const d = decide(order(), completed(), at(0));
    expect(d).toEqual({
      action: 'apply',
      path: ['PAID'],
      reason: 'checkout completed and paid',
      patch: {
        paymentIntentId: 'pi_1',
        customerId: 'cus_1',
        customerEmail: 'a@example.com',
        paidAt: at(0),
      },
    });
  });

  it('is a no-op the second time (redelivery)', () => {
    const paid = order({
      status: 'PAID',
      paymentIntentId: 'pi_1',
      customerId: 'cus_1',
      customerEmail: 'a@example.com',
      paidAt: at(0),
    });
    const d = decide(paid, completed(), at(0));
    expect(d.action).toBe('ignore');
  });

  it('does not overwrite ids already stored', () => {
    const d = decide(
      order({ paymentIntentId: 'pi_original' }),
      completed({ paymentIntentId: 'pi_other' }),
      at(0),
    );
    expect(d.action === 'apply' && d.patch.paymentIntentId).toBeFalsy();
  });

  it('refuses an amount that does not match the order', () => {
    const d = decide(order(), completed({ amountTotal: 100 }), at(0));
    expect(d).toEqual({ action: 'ignore', reason: 'amount mismatch: order 4900, checkout 100' });
  });

  it('refuses a currency that does not match the order', () => {
    expect(decide(order(), completed({ currency: 'eur' }), at(0)).action).toBe('ignore');
  });

  it('records the links but stays PENDING while a delayed payment is processing', () => {
    const d = decide(order(), completed({ paid: false }), at(0));
    expect(d).toMatchObject({ action: 'apply', path: [], patch: { paymentIntentId: 'pi_1' } });
  });

  it('marks paid when the delayed payment succeeds', () => {
    const d = decide(
      order({ paymentIntentId: 'pi_1' }),
      { kind: 'checkout_async_succeeded', ref: {} },
      at(5),
    );
    expect(d).toMatchObject({ action: 'apply', path: ['PAID'], patch: { paidAt: at(5) } });
  });

  it('cancels a pending order when the delayed payment fails or the checkout expires', () => {
    expect(decide(order(), { kind: 'checkout_async_failed', ref: {} }, at(1))).toMatchObject({
      path: ['CANCELED'],
      patch: { canceledAt: at(1) },
    });
    expect(decide(order(), { kind: 'checkout_expired', ref: {} }, at(1))).toMatchObject({
      path: ['CANCELED'],
    });
  });

  it('never cancels a paid order because of a checkout event', () => {
    expect(
      decide(order({ status: 'PAID' }), { kind: 'checkout_expired', ref: {} }, at(1)).action,
    ).toBe('ignore');
    const sub = order({ kind: 'SUBSCRIPTION', status: 'PAID' });
    expect(decide(sub, { kind: 'checkout_async_failed', ref: {} }, at(1)).action).toBe('ignore');
  });
});

describe('refunds', () => {
  const paid = order({ status: 'PAID', paymentIntentId: 'pi_1', paidAt: at(0) });

  it('moves to PARTIALLY_REFUNDED, then REFUNDED', () => {
    expect(decide(paid, refunded(1000), at(10))).toMatchObject({
      path: ['PARTIALLY_REFUNDED'],
      patch: { amountRefunded: 1000 },
    });
    const partial = { ...paid, status: 'PARTIALLY_REFUNDED' as const, amountRefunded: 1000 };
    expect(decide(partial, refunded(4900), at(20))).toMatchObject({
      path: ['REFUNDED'],
      patch: { amountRefunded: 4900, refundedAt: at(20) },
    });
  });

  it('records a second partial refund without a status change', () => {
    const partial = { ...paid, status: 'PARTIALLY_REFUNDED' as const, amountRefunded: 1000 };
    expect(decide(partial, refunded(2500), at(20))).toMatchObject({
      action: 'apply',
      path: [],
      patch: { amountRefunded: 2500 },
    });
  });

  it('ignores an older, smaller refund total that arrives late', () => {
    const partial = { ...paid, status: 'PARTIALLY_REFUNDED' as const, amountRefunded: 2500 };
    expect(decide(partial, refunded(1000), at(30))).toEqual({
      action: 'ignore',
      reason: 'refund already applied',
    });
  });

  it('clamps to the order amount', () => {
    expect(decide(paid, refunded(999_999), at(10))).toMatchObject({
      path: ['REFUNDED'],
      patch: { amountRefunded: 4900 },
    });
  });

  it('goes PENDING → PAID → REFUNDED when the refund arrives before "checkout completed"', () => {
    const d = decide(order({ paymentIntentId: 'pi_1' }), refunded(4900), at(10));
    expect(d).toMatchObject({
      action: 'apply',
      path: ['PAID', 'REFUNDED'],
      patch: { paidAt: at(10), refundedAt: at(10) },
    });
  });

  it('then ignores the late "checkout completed" without moving the order back', () => {
    const done = order({
      status: 'REFUNDED',
      amountRefunded: 4900,
      paymentIntentId: 'pi_1',
      customerId: 'cus_1',
      customerEmail: 'a@example.com',
      paidAt: at(10),
    });
    const d = decide(done, completed(), at(0));
    expect(d.action).toBe('ignore');
    expect(d.reason).toContain('kept REFUNDED');
  });

  it('still stores ids from a late event without changing status', () => {
    const done = order({
      status: 'REFUNDED',
      amountRefunded: 4900,
      paymentIntentId: 'pi_1',
      paidAt: at(10),
    });
    expect(decide(done, completed(), at(0))).toMatchObject({
      action: 'apply',
      path: [],
      patch: { customerId: 'cus_1' },
    });
  });

  it('does not track refunds of subscription invoices', () => {
    expect(
      decide(order({ kind: 'SUBSCRIPTION', status: 'PAID' }), refunded(1900), at(1)).action,
    ).toBe('ignore');
  });
});

describe('subscriptions', () => {
  it('treats a failed first attempt inside Checkout as stale once checkout completed', () => {
    // A declined card, then a successful one: invoice.payment_failed (t=5) can be delivered
    // after checkout.session.completed (t=10). It must not mark the new subscription PAST_DUE.
    const pending = order({ kind: 'SUBSCRIPTION', amount: 1900 });
    const done = decide(pending, completed({ amountTotal: 1900, subscriptionId: 'sub_1' }), at(10));
    expect(done).toMatchObject({ path: ['PAID'], patch: { lastEventAt: at(10) } });

    const paid = order({ kind: 'SUBSCRIPTION', amount: 1900, status: 'PAID', lastEventAt: at(10) });
    const late = decide(paid, { kind: 'invoice_payment_failed', ref: {} }, at(5));
    expect(late.action).toBe('ignore');
    expect(late.reason).toMatch(/^stale/);
  });

  it('does not record event times for one-time orders', () => {
    const d = decide(order(), completed(), at(10));
    expect(d.action === 'apply' && d.patch.lastEventAt).toBeFalsy();
  });

  const sub = (overrides: Partial<OrderSnapshot> = {}) =>
    order({ kind: 'SUBSCRIPTION', amount: 1900, subscriptionId: 'sub_1', ...overrides });

  it('goes PAID on invoice.paid and links the subscription', () => {
    const d = decide(
      sub({ subscriptionId: null }),
      { kind: 'invoice_paid', ref: { subscriptionId: 'sub_1' } },
      at(1),
    );
    expect(d).toMatchObject({
      path: ['PAID'],
      patch: { subscriptionId: 'sub_1', lastEventAt: at(1), paidAt: at(1) },
    });
  });

  it('goes PAST_DUE on a failed renewal and back to PAID when it is paid', () => {
    const paid = sub({ status: 'PAID', paidAt: at(0), lastEventAt: at(0) });
    expect(decide(paid, { kind: 'invoice_payment_failed', ref: {} }, at(10))).toMatchObject({
      path: ['PAST_DUE'],
    });
    const pastDue = sub({ status: 'PAST_DUE', paidAt: at(0), lastEventAt: at(10) });
    expect(decide(pastDue, { kind: 'invoice_paid', ref: {} }, at(20))).toMatchObject({
      path: ['PAID'],
    });
  });

  it('ignores a stale event older than the last one applied', () => {
    const paid = sub({ status: 'PAID', lastEventAt: at(20) });
    const d = decide(paid, { kind: 'invoice_payment_failed', ref: {} }, at(10));
    expect(d.action).toBe('ignore');
    expect(d.reason).toMatch(/^stale/);
  });

  it('remembers the newest event time even when the status does not change', () => {
    const paid = sub({ status: 'PAID', lastEventAt: at(0) });
    expect(decide(paid, { kind: 'invoice_paid', ref: {} }, at(30))).toMatchObject({
      action: 'apply',
      path: [],
      patch: { lastEventAt: at(30) },
    });
  });

  it('does not mark PAST_DUE for a failed first invoice (Checkout handles it)', () => {
    expect(decide(sub(), { kind: 'invoice_payment_failed', ref: {} }, at(1))).toMatchObject({
      action: 'apply',
      path: [],
    });
  });

  it.each([
    ['active', 'PENDING', ['PAID']],
    ['trialing', 'PENDING', ['PAID']],
    ['past_due', 'PAID', ['PAST_DUE']],
    ['unpaid', 'PAID', ['PAST_DUE']],
    ['canceled', 'PAID', ['CANCELED']],
    ['incomplete_expired', 'PENDING', ['CANCELED']],
    ['incomplete', 'PENDING', []],
    ['paused', 'PAID', []],
  ])('maps subscription status %s from %s', (status, from, path) => {
    const d = decide(
      sub({ status: from as OrderStatus }),
      { kind: 'subscription_status', ref: {}, status },
      at(5),
    );
    expect(d.action === 'apply' ? d.path : []).toEqual(path);
  });

  it('cancels on customer.subscription.deleted, even if the event is older', () => {
    const paid = sub({ status: 'PAST_DUE', lastEventAt: at(50) });
    expect(decide(paid, { kind: 'subscription_deleted', ref: {} }, at(10))).toMatchObject({
      path: ['CANCELED'],
      patch: { canceledAt: at(10) },
    });
  });

  it('stays CANCELED whatever arrives afterwards', () => {
    const canceled = sub({ status: 'CANCELED', lastEventAt: at(10) });
    for (const fact of [
      { kind: 'invoice_paid', ref: {} },
      { kind: 'subscription_status', ref: {}, status: 'active' },
      { kind: 'subscription_deleted', ref: {} },
    ] as OrderFact[]) {
      const d = decide(canceled, fact, at(60));
      expect(d.action === 'ignore' || (d.action === 'apply' && d.path.length === 0)).toBe(true);
    }
  });

  it('refuses subscription events for a one-time order', () => {
    expect(decide(order(), { kind: 'invoice_paid', ref: {} }, at(1)).action).toBe('ignore');
  });
});
