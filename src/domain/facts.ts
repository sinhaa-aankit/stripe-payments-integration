import type Stripe from 'stripe';

/** How an event points at one of our orders. The first id that matches a stored order wins. */
export interface OrderRef {
  orderId?: string;
  checkoutSessionId?: string;
  paymentIntentId?: string;
  subscriptionId?: string;
}

/**
 * A Stripe event reduced to the one thing it tells us. Handlers work on facts, not on raw
 * events, so the state machine can be tested without building full Stripe objects.
 */
export type Fact =
  | {
      kind: 'checkout_completed';
      ref: OrderRef;
      paid: boolean;
      amountTotal: number | null;
      currency: string | null;
      paymentIntentId?: string;
      subscriptionId?: string;
      customerId?: string;
      email?: string;
    }
  | { kind: 'checkout_async_succeeded'; ref: OrderRef; paymentIntentId?: string }
  | { kind: 'checkout_async_failed'; ref: OrderRef }
  | { kind: 'checkout_expired'; ref: OrderRef }
  | { kind: 'charge_refunded'; ref: OrderRef; amountRefunded: number }
  | { kind: 'invoice_paid'; ref: OrderRef }
  | { kind: 'invoice_payment_failed'; ref: OrderRef }
  | { kind: 'subscription_status'; ref: OrderRef; status: string }
  | { kind: 'subscription_deleted'; ref: OrderRef }
  | { kind: 'refund_updated'; stripeRefundId: string; status: string };

export const HANDLED_EVENT_TYPES = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'charge.refunded',
  'refund.updated',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.updated',
  'customer.subscription.deleted',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Metadata is set by us, but anything in an event is treated as input and validated. */
export function orderIdFrom(metadata: Stripe.Metadata | null | undefined): string | undefined {
  const value = metadata?.orderId;
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
}

function idOf(value: string | { id: string } | null | undefined): string | undefined {
  if (!value) return undefined;
  return typeof value === 'string' ? value : value.id;
}

function sessionRef(session: Stripe.Checkout.Session): OrderRef {
  return {
    orderId:
      orderIdFrom(session.metadata) ?? orderIdFrom({ orderId: session.client_reference_id ?? '' }),
    checkoutSessionId: session.id,
  };
}

function subscriptionRef(sub: Stripe.Subscription): OrderRef {
  return { orderId: orderIdFrom(sub.metadata), subscriptionId: sub.id };
}

function invoiceRef(invoice: Stripe.Invoice): OrderRef {
  const details = invoice.parent?.subscription_details;
  return {
    orderId: orderIdFrom(details?.metadata),
    subscriptionId: idOf(details?.subscription ?? null),
  };
}

/** Returns null for event types we do not act on (they are still stored, as IGNORED). */
export function toFact(event: Stripe.Event): Fact | null {
  switch (event.type) {
    case 'checkout.session.completed': {
      const s = event.data.object;
      return {
        kind: 'checkout_completed',
        ref: sessionRef(s),
        // 'no_payment_required' does not occur with our catalog, but it is not a failure either.
        paid: s.payment_status === 'paid' || s.payment_status === 'no_payment_required',
        amountTotal: s.amount_total,
        currency: s.currency,
        paymentIntentId: idOf(s.payment_intent),
        subscriptionId: idOf(s.subscription),
        customerId: idOf(s.customer),
        email: s.customer_details?.email ?? undefined,
      };
    }
    case 'checkout.session.async_payment_succeeded': {
      const s = event.data.object;
      return {
        kind: 'checkout_async_succeeded',
        ref: sessionRef(s),
        paymentIntentId: idOf(s.payment_intent),
      };
    }
    case 'checkout.session.async_payment_failed':
      return { kind: 'checkout_async_failed', ref: sessionRef(event.data.object) };
    case 'checkout.session.expired':
      return { kind: 'checkout_expired', ref: sessionRef(event.data.object) };
    case 'charge.refunded': {
      const charge = event.data.object;
      return {
        kind: 'charge_refunded',
        ref: { paymentIntentId: idOf(charge.payment_intent) },
        amountRefunded: charge.amount_refunded,
      };
    }
    case 'refund.updated': {
      const refund = event.data.object;
      return {
        kind: 'refund_updated',
        stripeRefundId: refund.id,
        status: refund.status ?? 'unknown',
      };
    }
    case 'invoice.paid':
      return { kind: 'invoice_paid', ref: invoiceRef(event.data.object) };
    case 'invoice.payment_failed':
      return { kind: 'invoice_payment_failed', ref: invoiceRef(event.data.object) };
    case 'customer.subscription.updated': {
      const sub = event.data.object;
      return { kind: 'subscription_status', ref: subscriptionRef(sub), status: sub.status };
    }
    case 'customer.subscription.deleted':
      return { kind: 'subscription_deleted', ref: subscriptionRef(event.data.object) };
    default:
      return null;
  }
}
