import Stripe from 'stripe';
import type { Config } from '../config';
import type { Product } from '../catalog';

/**
 * Everything this service asks of Stripe, behind one interface. Tests replace it with a mock;
 * the real implementation is a thin layer over the official SDK.
 */
export interface PaymentsGateway {
  createCheckoutSession(input: CheckoutInput): Promise<{ id: string; url: string }>;
  createRefund(input: RefundInput): Promise<{ id: string; status: string; amount: number }>;
  cancelSubscription(subscriptionId: string, idempotencyKey: string): Promise<{ status: string }>;
  /** Throws if the signature or timestamp is not valid. */
  verifyWebhook(rawBody: Buffer, signatureHeader: string | undefined): Stripe.Event;
  fetchRemoteState(order: RemoteLookup): Promise<RemoteOrderState>;
  listCheckoutSessions(createdSince: Date): AsyncIterable<RemoteSessionSummary>;
}

export interface CheckoutInput {
  orderId: string;
  product: Product;
  customerEmail?: string;
  successUrl: string;
  cancelUrl: string;
}

export interface RefundInput {
  orderId: string;
  paymentIntentId: string;
  amount: number;
  idempotencyKey: string;
}

export interface RemoteLookup {
  kind: 'ONE_TIME' | 'SUBSCRIPTION';
  checkoutSessionId: string | null;
  subscriptionId: string | null;
}

/** What Stripe currently says about an order, in the shape reconciliation compares. */
export interface RemoteOrderState {
  found: boolean;
  sessionStatus?: string | null; // open | complete | expired
  paymentStatus?: string | null; // paid | unpaid | no_payment_required
  amountTotal?: number | null;
  currency?: string | null;
  amountRefunded?: number;
  subscriptionStatus?: string | null;
}

export interface RemoteSessionSummary {
  id: string;
  orderId: string | null;
  status: string | null;
  created: Date;
}

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

export function createStripeClient(config: Config): Stripe {
  return new Stripe(config.STRIPE_SECRET_KEY, {
    maxNetworkRetries: 2, // safe: every mutating call below sends an idempotency key
    timeout: 15_000,
    appInfo: { name: 'stripe-payments-integration' },
    ...(config.STRIPE_API_HOST
      ? {
          host: config.STRIPE_API_HOST,
          port: config.STRIPE_API_PORT,
          protocol: config.STRIPE_API_PROTOCOL ?? 'https',
        }
      : {}),
  });
}

export class StripeGateway implements PaymentsGateway {
  constructor(
    private readonly stripe: Stripe,
    private readonly webhookSecret: string,
    private readonly toleranceSeconds: number,
  ) {}

  async createCheckoutSession(input: CheckoutInput): Promise<{ id: string; url: string }> {
    const { product, orderId } = input;
    const metadata = { orderId };
    const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = {
      quantity: 1,
      price_data: {
        currency: product.currency,
        unit_amount: product.amount,
        product_data: { name: product.name, description: product.description },
        ...(product.interval ? { recurring: { interval: product.interval } } : {}),
      },
    };
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: product.kind === 'SUBSCRIPTION' ? 'subscription' : 'payment',
      line_items: [lineItem],
      client_reference_id: orderId,
      metadata,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
      // Copy the order id onto the objects later events are about, so every event can be
      // matched to its order even if it arrives before checkout.session.completed.
      ...(product.kind === 'SUBSCRIPTION'
        ? { subscription_data: { metadata } }
        : { payment_intent_data: { metadata } }),
    };
    // One order = one Checkout Session, even if the request is retried.
    const session = await this.stripe.checkout.sessions.create(params, {
      idempotencyKey: `checkout-${orderId}`,
    });
    if (!session.url) throw new Error('Stripe returned a Checkout Session without a URL');
    return { id: session.id, url: session.url };
  }

  async createRefund(input: RefundInput): Promise<{ id: string; status: string; amount: number }> {
    const refund = await this.stripe.refunds.create(
      {
        payment_intent: input.paymentIntentId,
        amount: input.amount,
        metadata: { orderId: input.orderId },
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: refund.id, status: refund.status ?? 'pending', amount: refund.amount };
  }

  async cancelSubscription(
    subscriptionId: string,
    idempotencyKey: string,
  ): Promise<{ status: string }> {
    const sub = await this.stripe.subscriptions.cancel(subscriptionId, {}, { idempotencyKey });
    return { status: sub.status };
  }

  verifyWebhook(rawBody: Buffer, signatureHeader: string | undefined): Stripe.Event {
    if (!signatureHeader) throw new WebhookSignatureError('missing Stripe-Signature header');
    try {
      return this.stripe.webhooks.constructEvent(
        rawBody,
        signatureHeader,
        this.webhookSecret,
        this.toleranceSeconds,
      );
    } catch (err) {
      // The SDK's message is safe (it never contains the secret), but keep ours generic.
      throw new WebhookSignatureError(
        err instanceof Error && /timestamp/i.test(err.message)
          ? 'timestamp outside the tolerance window'
          : 'signature does not match',
      );
    }
  }

  async fetchRemoteState(order: RemoteLookup): Promise<RemoteOrderState> {
    if (order.kind === 'SUBSCRIPTION' && order.subscriptionId) {
      const sub = await this.retrieveOrNull(() =>
        this.stripe.subscriptions.retrieve(order.subscriptionId!),
      );
      if (!sub) return { found: false };
      const item = sub.items.data[0];
      return {
        found: true,
        subscriptionStatus: sub.status,
        amountTotal: item?.price.unit_amount ?? null,
        currency: sub.currency,
      };
    }
    if (!order.checkoutSessionId) return { found: false };
    const session = await this.retrieveOrNull(() =>
      this.stripe.checkout.sessions.retrieve(order.checkoutSessionId!, {
        expand: ['payment_intent.latest_charge'],
      }),
    );
    if (!session) return { found: false };
    const pi = typeof session.payment_intent === 'object' ? session.payment_intent : null;
    const charge = pi && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    return {
      found: true,
      sessionStatus: session.status,
      paymentStatus: session.payment_status,
      amountTotal: session.amount_total,
      currency: session.currency,
      amountRefunded: charge?.amount_refunded ?? 0,
    };
  }

  async *listCheckoutSessions(createdSince: Date): AsyncIterable<RemoteSessionSummary> {
    const created = { gte: Math.floor(createdSince.getTime() / 1000) };
    for await (const s of this.stripe.checkout.sessions.list({ created, limit: 100 })) {
      yield {
        id: s.id,
        orderId: s.metadata?.orderId ?? s.client_reference_id ?? null,
        status: s.status,
        created: new Date(s.created * 1000),
      };
    }
  }

  private async retrieveOrNull<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Stripe.errors.StripeInvalidRequestError && err.statusCode === 404)
        return null;
      throw err;
    }
  }
}
