import { readFileSync } from 'node:fs';
import path from 'node:path';
import type Stripe from 'stripe';
import { HANDLED_EVENT_TYPES, orderIdFrom, toFact } from '../../src/domain/facts';
import { charge, event, invoice, session, subscription } from '../helpers/stripeEvents';

const ORDER = '0b7e3c55-7a41-4c1e-b7f4-5a0f9a2d6e31';
const fixture = (name: string) =>
  JSON.parse(readFileSync(path.join(__dirname, '..', 'fixtures', name), 'utf8')) as Stripe.Event;

describe('orderIdFrom', () => {
  it('accepts a UUID and lower-cases it', () => {
    expect(orderIdFrom({ orderId: ORDER.toUpperCase() })).toBe(ORDER);
  });
  it.each([[null], [undefined], [{}], [{ orderId: 'not-a-uuid' }], [{ orderId: "1' OR '1'='1" }]])(
    'rejects %p',
    (metadata) => {
      expect(orderIdFrom(metadata as Stripe.Metadata | null)).toBeUndefined();
    },
  );
});

describe('toFact', () => {
  it('reads checkout.session.completed', () => {
    const s = session(ORDER, { payment_intent: 'pi_1', customer: 'cus_1' });
    expect(toFact(event('checkout.session.completed', s))).toEqual({
      kind: 'checkout_completed',
      ref: { orderId: ORDER, checkoutSessionId: s.id },
      paid: true,
      amountTotal: 4900,
      currency: 'usd',
      paymentIntentId: 'pi_1',
      subscriptionId: undefined,
      customerId: 'cus_1',
      email: 'buyer@example.com',
    });
  });

  it('falls back to client_reference_id and accepts expanded objects', () => {
    const s = session(ORDER, {
      metadata: {},
      payment_intent: { id: 'pi_2' },
      payment_status: 'unpaid',
    });
    const fact = toFact(event('checkout.session.completed', s));
    expect(fact).toMatchObject({ ref: { orderId: ORDER }, paid: false, paymentIntentId: 'pi_2' });
  });

  it('reads the other checkout events', () => {
    const s = session(ORDER);
    expect(toFact(event('checkout.session.async_payment_succeeded', s))).toMatchObject({
      kind: 'checkout_async_succeeded',
    });
    expect(toFact(event('checkout.session.async_payment_failed', s))).toMatchObject({
      kind: 'checkout_async_failed',
    });
    expect(toFact(event('checkout.session.expired', s))).toMatchObject({
      kind: 'checkout_expired',
    });
  });

  it('reads charge.refunded by payment intent', () => {
    expect(toFact(event('charge.refunded', charge('pi_9', 1500)))).toEqual({
      kind: 'charge_refunded',
      ref: { paymentIntentId: 'pi_9' },
      amountRefunded: 1500,
    });
  });

  it('reads invoices through parent.subscription_details', () => {
    expect(toFact(event('invoice.paid', invoice(ORDER, 'sub_1')))).toEqual({
      kind: 'invoice_paid',
      ref: { orderId: ORDER, subscriptionId: 'sub_1' },
    });
    expect(toFact(event('invoice.payment_failed', invoice(null, 'sub_1')))).toEqual({
      kind: 'invoice_payment_failed',
      ref: { orderId: undefined, subscriptionId: 'sub_1' },
    });
  });

  it('reads subscription events', () => {
    const sub = subscription(ORDER, 'past_due', 'sub_7');
    expect(toFact(event('customer.subscription.updated', sub))).toEqual({
      kind: 'subscription_status',
      ref: { orderId: ORDER, subscriptionId: 'sub_7' },
      status: 'past_due',
    });
    expect(toFact(event('customer.subscription.deleted', sub))).toMatchObject({
      kind: 'subscription_deleted',
    });
  });

  it('reads refund.updated', () => {
    expect(
      toFact(event('refund.updated', { id: 're_1', object: 'refund', status: 'failed' })),
    ).toEqual({
      kind: 'refund_updated',
      stripeRefundId: 're_1',
      status: 'failed',
    });
  });

  it('returns null for event types it does not handle', () => {
    expect(toFact(event('customer.created', { id: 'cus_1', object: 'customer' }))).toBeNull();
  });

  it('handles every type it claims to', () => {
    const objects: Record<string, object> = {
      'charge.refunded': charge('pi_1', 1),
      'refund.updated': { id: 're_1', status: 'succeeded' },
      'invoice.paid': invoice(ORDER, 'sub_1'),
      'invoice.payment_failed': invoice(ORDER, 'sub_1'),
      'customer.subscription.updated': subscription(ORDER, 'active'),
      'customer.subscription.deleted': subscription(ORDER, 'canceled'),
    };
    for (const type of HANDLED_EVENT_TYPES) {
      expect(
        toFact(event(type, (objects[type] ?? session(ORDER)) as Record<string, unknown>)),
      ).not.toBeNull();
    }
  });

  describe('full payload fixtures', () => {
    it('parses checkout.session.completed (subscription mode)', () => {
      expect(toFact(fixture('checkout.session.completed.subscription.json'))).toMatchObject({
        kind: 'checkout_completed',
        paid: true,
        amountTotal: 1900,
        subscriptionId: 'sub_1SfixtureSub0001',
        ref: { orderId: '3f1c9a7e-2b4d-4e8a-9c3b-6d5e4f3a2b1c' },
      });
    });
    it('parses charge.refunded (partial)', () => {
      expect(toFact(fixture('charge.refunded.partial.json'))).toEqual({
        kind: 'charge_refunded',
        ref: { paymentIntentId: 'pi_3SfixturePi0001' },
        amountRefunded: 1000,
      });
    });
    it('parses invoice.payment_failed', () => {
      expect(toFact(fixture('invoice.payment_failed.json'))).toEqual({
        kind: 'invoice_payment_failed',
        ref: {
          orderId: '3f1c9a7e-2b4d-4e8a-9c3b-6d5e4f3a2b1c',
          subscriptionId: 'sub_1SfixtureSub0001',
        },
      });
    });
  });
});
