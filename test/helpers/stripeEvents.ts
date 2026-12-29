import { randomBytes } from 'node:crypto';
import type Stripe from 'stripe';

/**
 * Builders for Stripe events in the shape the API sends (API version 2026-12-16), with only
 * the fields this service reads filled in. The JSON files in test/fixtures were produced the
 * same way and are used to check parsing against a complete-looking payload.
 */
let seq = 0;
export const stripeId = (prefix: string) =>
  `${prefix}_test_${randomBytes(8).toString('hex')}${++seq}`;

export function event<T extends Stripe.Event['type']>(
  type: T,
  object: Record<string, unknown>,
  opts: { id?: string; created?: number; livemode?: boolean } = {},
): Stripe.Event {
  return {
    id: opts.id ?? stripeId('evt'),
    object: 'event',
    api_version: '2026-12-16.endive',
    created: opts.created ?? Math.floor(Date.now() / 1000),
    livemode: opts.livemode ?? false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: { object },
  } as unknown as Stripe.Event;
}

export function session(orderId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: stripeId('cs'),
    object: 'checkout.session',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 4900,
    currency: 'usd',
    client_reference_id: orderId,
    metadata: { orderId },
    customer: stripeId('cus'),
    customer_details: { email: 'buyer@example.com' },
    payment_intent: stripeId('pi'),
    subscription: null,
    ...overrides,
  };
}

export function charge(paymentIntentId: string, amountRefunded: number, amount = 4900) {
  return {
    id: stripeId('ch'),
    object: 'charge',
    amount,
    amount_refunded: amountRefunded,
    refunded: amountRefunded >= amount,
    currency: 'usd',
    payment_intent: paymentIntentId,
    metadata: {},
  };
}

export function subscription(orderId: string | null, status: string, id = stripeId('sub')) {
  return {
    id,
    object: 'subscription',
    status,
    currency: 'usd',
    customer: stripeId('cus'),
    metadata: orderId ? { orderId } : {},
    items: {
      object: 'list',
      data: [{ id: stripeId('si'), price: { unit_amount: 1900, currency: 'usd' } }],
    },
  };
}

export function invoice(orderId: string | null, subscriptionId: string, status = 'paid') {
  return {
    id: stripeId('in'),
    object: 'invoice',
    status,
    currency: 'usd',
    parent: {
      type: 'subscription_details',
      subscription_details: { subscription: subscriptionId, metadata: orderId ? { orderId } : {} },
    },
  };
}
