import type { Fact } from './facts';

export type OrderStatus =
  'PENDING' | 'PAID' | 'PAST_DUE' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'CANCELED';
export type OrderKind = 'ONE_TIME' | 'SUBSCRIPTION';

/**
 * The only status changes allowed, per kind of order. Anything else is refused, which is
 * what stops a late or replayed event from moving an order backwards (e.g. REFUNDED → PAID).
 *
 *   one-time:      PENDING → PAID → PARTIALLY_REFUNDED → REFUNDED,   PENDING → CANCELED
 *   subscription:  PENDING → PAID ⇄ PAST_DUE,   PENDING | PAID | PAST_DUE → CANCELED
 */
export const TRANSITIONS: Record<OrderKind, Record<OrderStatus, readonly OrderStatus[]>> = {
  ONE_TIME: {
    PENDING: ['PAID', 'CANCELED'],
    PAID: ['PARTIALLY_REFUNDED', 'REFUNDED'],
    PARTIALLY_REFUNDED: ['REFUNDED'],
    PAST_DUE: [],
    REFUNDED: [],
    CANCELED: [],
  },
  SUBSCRIPTION: {
    PENDING: ['PAID', 'CANCELED'],
    PAID: ['PAST_DUE', 'CANCELED'],
    PAST_DUE: ['PAID', 'CANCELED'],
    PARTIALLY_REFUNDED: [],
    REFUNDED: [],
    CANCELED: [],
  },
};

export function canTransition(kind: OrderKind, from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[kind][from].includes(to);
}

export function isTerminal(kind: OrderKind, status: OrderStatus): boolean {
  return TRANSITIONS[kind][status].length === 0;
}

export interface OrderSnapshot {
  id: string;
  kind: OrderKind;
  status: OrderStatus;
  amount: number;
  currency: string;
  amountRefunded: number;
  lastEventAt: Date | null;
  paymentIntentId: string | null;
  subscriptionId: string | null;
  customerId: string | null;
  customerEmail: string | null;
  paidAt: Date | null;
}

export interface OrderPatch {
  paymentIntentId?: string;
  subscriptionId?: string;
  customerId?: string;
  customerEmail?: string;
  amountRefunded?: number;
  lastEventAt?: Date;
  paidAt?: Date;
  canceledAt?: Date;
  refundedAt?: Date;
}

export type Decision =
  | { action: 'apply'; path: OrderStatus[]; patch: OrderPatch; reason: string }
  | { action: 'ignore'; reason: string };

type OrderFact = Exclude<Fact, { kind: 'refund_updated' }>;

/**
 * Decides what an event does to an order. Pure: same order + same event = same decision,
 * which is what makes redelivered and out-of-order events safe to apply.
 *
 * Two rules handle ordering:
 *  - Monotonic facts (paid, refunded amount, canceled) only ever move forward; an older event
 *    that arrives late finds the order already past it and changes nothing.
 *  - Reversible subscription states (PAID ⇄ PAST_DUE) use the event's `created` time: an event
 *    older than the newest one already applied is stale and ignored.
 */
export function decide(order: OrderSnapshot, fact: OrderFact, eventAt: Date): Decision {
  switch (fact.kind) {
    case 'checkout_completed': {
      if (fact.amountTotal !== null && fact.amountTotal !== order.amount) {
        return ignore(`amount mismatch: order ${order.amount}, checkout ${fact.amountTotal}`);
      }
      if (fact.currency !== null && fact.currency.toLowerCase() !== order.currency) {
        return ignore(`currency mismatch: order ${order.currency}, checkout ${fact.currency}`);
      }
      const links = newLinks(order, {
        paymentIntentId: fact.paymentIntentId,
        subscriptionId: fact.subscriptionId,
        customerId: fact.customerId,
        customerEmail: fact.email,
      });
      if (!fact.paid) {
        return withPatch(order, [], links, 'checkout completed, payment still processing');
      }
      return moveTo(
        order,
        'PAID',
        withEventTime(order, links, eventAt),
        eventAt,
        'checkout completed and paid',
      );
    }
    case 'checkout_async_succeeded': {
      const links = newLinks(order, { paymentIntentId: fact.paymentIntentId });
      return moveTo(
        order,
        'PAID',
        withEventTime(order, links, eventAt),
        eventAt,
        'delayed payment succeeded',
      );
    }
    case 'checkout_async_failed':
    case 'checkout_expired': {
      // Both describe a checkout that never paid, so they only apply to an unpaid order.
      if (order.status !== 'PENDING') return ignore(`order is ${order.status}, not PENDING`);
      const reason =
        fact.kind === 'checkout_expired' ? 'checkout expired' : 'delayed payment failed';
      return moveTo(order, 'CANCELED', {}, eventAt, reason);
    }
    case 'charge_refunded': {
      if (order.kind !== 'ONE_TIME') return ignore('refunds are tracked for one-time orders only');
      // The charge carries the cumulative refunded amount, so taking the max makes partial
      // refunds order-independent: an older, smaller total can never lower the stored one.
      const refunded = Math.min(Math.max(order.amountRefunded, fact.amountRefunded), order.amount);
      if (refunded <= order.amountRefunded) return ignore('refund already applied');
      const target: OrderStatus = refunded >= order.amount ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
      return moveTo(order, target, { amountRefunded: refunded }, eventAt, 'charge refunded');
    }
    case 'invoice_paid':
    case 'invoice_payment_failed':
    case 'subscription_status':
    case 'subscription_deleted': {
      if (order.kind !== 'SUBSCRIPTION') return ignore('subscription event for a one-time order');
      const links = newLinks(order, { subscriptionId: fact.ref.subscriptionId });
      const target = subscriptionTarget(order, fact);
      if (target === 'CANCELED') {
        return moveTo(order, 'CANCELED', links, eventAt, fact.kind.replace(/_/g, ' '));
      }
      if (order.lastEventAt && eventAt < order.lastEventAt) {
        return ignore(
          `stale: older than the last applied event (${order.lastEventAt.toISOString()})`,
        );
      }
      const bumped = { ...links, lastEventAt: eventAt };
      if (!target)
        return withPatch(order, [], bumped, `${fact.kind.replace(/_/g, ' ')}: no status change`);
      return moveTo(order, target, bumped, eventAt, fact.kind.replace(/_/g, ' '));
    }
  }
}

function subscriptionTarget(
  order: OrderSnapshot,
  fact: Extract<
    OrderFact,
    {
      kind:
        'invoice_paid' | 'invoice_payment_failed' | 'subscription_status' | 'subscription_deleted';
    }
  >,
): OrderStatus | null {
  switch (fact.kind) {
    case 'subscription_deleted':
      return 'CANCELED';
    case 'invoice_paid':
      return 'PAID';
    case 'invoice_payment_failed':
      // The first invoice is paid inside Checkout; a failure before that is Checkout's business.
      return order.status === 'PENDING' ? null : 'PAST_DUE';
    case 'subscription_status':
      switch (fact.status) {
        case 'active':
        case 'trialing':
          return 'PAID';
        case 'past_due':
        case 'unpaid':
          return order.status === 'PENDING' ? null : 'PAST_DUE';
        case 'canceled':
        case 'incomplete_expired':
          return 'CANCELED';
        default:
          return null; // incomplete, paused: nothing to record
      }
  }
}

/**
 * Subscriptions compare event times to drop stale PAID ⇄ PAST_DUE events, so every event that
 * sets their status must advance lastEventAt, including the checkout that first marks them PAID.
 */
function withEventTime(order: OrderSnapshot, patch: OrderPatch, eventAt: Date): OrderPatch {
  if (order.kind !== 'SUBSCRIPTION') return patch;
  if (order.lastEventAt && order.lastEventAt >= eventAt) return patch;
  return { ...patch, lastEventAt: eventAt };
}

function ignore(reason: string): Decision {
  return { action: 'ignore', reason };
}

/** Only fills ids we do not have yet; a stored id is never overwritten by an event. */
function newLinks(order: OrderSnapshot, candidate: OrderPatch): OrderPatch {
  const patch: OrderPatch = {};
  if (candidate.paymentIntentId && !order.paymentIntentId)
    patch.paymentIntentId = candidate.paymentIntentId;
  if (candidate.subscriptionId && !order.subscriptionId)
    patch.subscriptionId = candidate.subscriptionId;
  if (candidate.customerId && !order.customerId) patch.customerId = candidate.customerId;
  if (candidate.customerEmail && !order.customerEmail)
    patch.customerEmail = candidate.customerEmail;
  return patch;
}

function withPatch(
  order: OrderSnapshot,
  path: OrderStatus[],
  patch: OrderPatch,
  reason: string,
): Decision {
  const changes = Object.entries(patch).filter(([key, value]) => {
    const current = order[key as keyof OrderSnapshot];
    return value instanceof Date && current instanceof Date
      ? value.getTime() !== current.getTime()
      : value !== current;
  });
  if (path.length === 0 && changes.length === 0) return ignore(`${reason} (already recorded)`);
  return { action: 'apply', path, patch, reason };
}

function moveTo(
  order: OrderSnapshot,
  target: OrderStatus,
  patch: OrderPatch,
  eventAt: Date,
  reason: string,
): Decision {
  if (order.status === target) {
    return withPatch(order, [], patch, `${reason}; already ${target}`);
  }
  let path: OrderStatus[];
  if (canTransition(order.kind, order.status, target)) {
    path = [target];
  } else if (
    // A refund proves the payment happened, even if the "paid" event has not arrived yet.
    order.status === 'PENDING' &&
    canTransition(order.kind, 'PENDING', 'PAID') &&
    canTransition(order.kind, 'PAID', target)
  ) {
    path = ['PAID', target];
  } else {
    // Out-of-order: the order is already past this point (e.g. "paid" arriving after "refunded").
    return withPatch(
      order,
      [],
      patch,
      `${reason}; kept ${order.status} (${order.status} → ${target} not allowed)`,
    );
  }

  const timestamps: OrderPatch = {};
  if (path.includes('PAID') && !order.paidAt) timestamps.paidAt = eventAt;
  if (target === 'CANCELED') timestamps.canceledAt = eventAt;
  if (target === 'REFUNDED') timestamps.refundedAt = eventAt;
  return { action: 'apply', path, patch: { ...patch, ...timestamps }, reason };
}
