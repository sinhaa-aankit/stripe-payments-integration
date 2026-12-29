import { Prisma, type PrismaClient } from '@prisma/client';
import { CATALOG, findProduct } from '../catalog';
import type { Logger } from '../logger';
import type { PaymentsGateway } from '../stripe/gateway';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'HttpError';
  }
}

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

/** The calls the HTTP layer makes, so it can be tested against a fake. */
export interface OrderApi {
  products(): typeof CATALOG;
  startCheckout(productId: unknown, email: unknown): Promise<{ orderId: string; url: string }>;
  statusBySession(sessionId: string): Promise<PublicOrderStatus | null>;
  listOrders(filter: { status?: string; limit?: number }): Promise<unknown[]>;
  getOrder(orderId: string): Promise<unknown>;
  listEvents(filter: { limit?: number; status?: string }): Promise<unknown[]>;
  refund(orderId: string, amount: unknown, requestKey: string | undefined): Promise<RefundResult>;
  cancelSubscription(orderId: string): Promise<{ status: string }>;
}

export interface PublicOrderStatus {
  orderId: string;
  status: string;
  productId: string;
  amount: number;
  currency: string;
}

export interface RefundResult {
  refundId: string;
  stripeRefundId: string | null;
  amount: number;
  status: string;
  replayed: boolean;
}

const ORDER_STATUSES = [
  'PENDING',
  'PAID',
  'PAST_DUE',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'CANCELED',
];
const EVENT_STATUSES = ['RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED'];

export class OrderService implements OrderApi {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly gateway: PaymentsGateway,
    private readonly publicUrl: string,
    private readonly logger: Logger,
  ) {}

  products() {
    return CATALOG;
  }

  /**
   * Creates the order first (PENDING), then its Checkout Session. The order id travels to
   * Stripe as metadata, which is how every later webhook finds its way back to this row.
   */
  async startCheckout(
    productId: unknown,
    email: unknown,
  ): Promise<{ orderId: string; url: string }> {
    const product = findProduct(productId);
    if (!product) throw new HttpError(400, 'unknown_product');
    let customerEmail: string | undefined;
    if (email !== undefined && email !== null && email !== '') {
      if (typeof email !== 'string' || !EMAIL_PATTERN.test(email))
        throw new HttpError(400, 'invalid_email');
      customerEmail = email.toLowerCase();
    }

    const order = await this.prisma.order.create({
      data: {
        kind: product.kind,
        productId: product.id,
        amount: product.amount,
        currency: product.currency,
        customerEmail: customerEmail ?? null,
      },
    });
    const log = this.logger.child({ orderId: order.id });

    let session: { id: string; url: string };
    try {
      session = await this.gateway.createCheckoutSession({
        orderId: order.id,
        product,
        customerEmail,
        successUrl: `${this.publicUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${this.publicUrl}/?canceled=1`,
      });
    } catch (err) {
      log.error({ err }, 'could not create checkout session');
      await this.prisma.$transaction([
        this.prisma.order.update({
          where: { id: order.id },
          data: { status: 'CANCELED', canceledAt: new Date() },
        }),
        this.prisma.orderTransition.create({
          data: {
            orderId: order.id,
            fromStatus: 'PENDING',
            toStatus: 'CANCELED',
            reason: 'checkout session could not be created',
          },
        }),
      ]);
      throw new HttpError(502, 'payment_provider_unavailable');
    }

    await this.prisma.order.update({
      where: { id: order.id },
      data: { checkoutSessionId: session.id },
    });
    log.info({ productId: product.id, checkoutSessionId: session.id }, 'checkout started');
    return { orderId: order.id, url: session.url };
  }

  /**
   * What the success page shows. It reads our database, not the redirect: landing on the
   * success URL proves nothing, the order is paid only once the webhook says so.
   */
  async statusBySession(sessionId: string): Promise<PublicOrderStatus | null> {
    if (!/^cs_[A-Za-z0-9_]{1,250}$/.test(sessionId)) return null;
    const order = await this.prisma.order.findUnique({ where: { checkoutSessionId: sessionId } });
    if (!order) return null;
    return {
      orderId: order.id,
      status: order.status,
      productId: order.productId,
      amount: order.amount,
      currency: order.currency,
    };
  }

  async listOrders(filter: { status?: string; limit?: number }) {
    const status =
      filter.status && ORDER_STATUSES.includes(filter.status) ? filter.status : undefined;
    return this.prisma.order.findMany({
      where: status ? { status: status as never } : {},
      orderBy: { createdAt: 'desc' },
      take: clampLimit(filter.limit),
      include: { _count: { select: { events: true, refunds: true } } },
    });
  }

  async getOrder(orderId: string) {
    const order = ORDER_ID_PATTERN.test(orderId)
      ? await this.prisma.order.findUnique({
          where: { id: orderId },
          include: {
            transitions: { orderBy: { id: 'asc' } },
            refunds: { orderBy: { createdAt: 'asc' } },
            events: {
              orderBy: { stripeCreatedAt: 'asc' },
              select: {
                id: true,
                type: true,
                status: true,
                note: true,
                deliveries: true,
                stripeCreatedAt: true,
                receivedAt: true,
              },
            },
          },
        })
      : null;
    if (!order) throw new HttpError(404, 'order_not_found');
    // BigInt ids do not serialise to JSON.
    return { ...order, transitions: order.transitions.map((t) => ({ ...t, id: t.id.toString() })) };
  }

  async listEvents(filter: { limit?: number; status?: string }) {
    const status =
      filter.status && EVENT_STATUSES.includes(filter.status) ? filter.status : undefined;
    return this.prisma.webhookEvent.findMany({
      where: status ? { status: status as never } : {},
      orderBy: { receivedAt: 'desc' },
      take: clampLimit(filter.limit),
      // The payload stays in the database; the list only needs the summary.
      select: {
        id: true,
        type: true,
        status: true,
        orderId: true,
        note: true,
        attempts: true,
        deliveries: true,
        stripeCreatedAt: true,
        receivedAt: true,
        processedAt: true,
      },
    });
  }

  /**
   * Refunds through the Stripe API. The order's status does not change here: it changes when
   * the charge.refunded webhook arrives, so the webhook stays the single writer of status.
   *
   * The caller's Idempotency-Key is stored with a unique index and forwarded to Stripe, so a
   * double-clicked button or a retried request can never refund twice.
   */
  async refund(
    orderId: string,
    amount: unknown,
    requestKey: string | undefined,
  ): Promise<RefundResult> {
    if (!requestKey || !IDEMPOTENCY_KEY_PATTERN.test(requestKey)) {
      throw new HttpError(
        400,
        'idempotency_key_required',
        'Send an Idempotency-Key header (8-64 chars)',
      );
    }
    const existing = await this.prisma.refund.findUnique({ where: { requestKey } });
    if (existing) {
      if (existing.orderId !== orderId) throw new HttpError(409, 'idempotency_key_reused');
      if (existing.stripeRefundId) return toResult(existing, true);
      // A previous attempt did not get Stripe's answer; repeat it with the same key.
      return this.sendRefund(existing.id, orderId, existing.amount, requestKey, true);
    }

    if (!ORDER_ID_PATTERN.test(orderId)) throw new HttpError(404, 'order_not_found');

    let row;
    try {
      // The order row is locked while the remaining amount is checked and the refund recorded,
      // so two refund requests with different keys cannot both spend the same balance.
      row = await this.prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
        if (!locked.length) throw new HttpError(404, 'order_not_found');
        const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
        if (order.kind !== 'ONE_TIME')
          throw new HttpError(409, 'not_refundable', 'Subscriptions are canceled, not refunded');
        if (order.status !== 'PAID' && order.status !== 'PARTIALLY_REFUNDED') {
          throw new HttpError(409, 'not_refundable', `Order is ${order.status}`);
        }
        if (!order.paymentIntentId)
          throw new HttpError(409, 'not_refundable', 'No payment linked yet');

        // amountRefunded is updated by the webhook; refunds requested here count immediately.
        const requested = await tx.refund.aggregate({
          where: { orderId, status: { notIn: ['failed', 'canceled'] } },
          _sum: { amount: true },
        });
        const committed = Math.max(order.amountRefunded, requested._sum.amount ?? 0);
        const remaining = order.amount - committed;
        const value = amount === undefined || amount === null ? remaining : amount;
        if (remaining <= 0) throw new HttpError(409, 'not_refundable', 'Nothing left to refund');
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value <= 0 ||
          value > remaining
        ) {
          throw new HttpError(
            400,
            'invalid_amount',
            `Amount must be an integer between 1 and ${remaining}`,
          );
        }
        return tx.refund.create({
          data: { orderId, requestKey, amount: value, status: 'requested' },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new HttpError(
          409,
          'refund_in_progress',
          'A request with this Idempotency-Key is in progress',
        );
      }
      throw err;
    }
    return this.sendRefund(row.id, orderId, row.amount, requestKey, false);
  }

  private async sendRefund(
    refundId: string,
    orderId: string,
    amount: number,
    requestKey: string,
    replayed: boolean,
  ): Promise<RefundResult> {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    let remote;
    try {
      remote = await this.gateway.createRefund({
        orderId,
        paymentIntentId: order.paymentIntentId!,
        amount,
        idempotencyKey: `refund-${requestKey}`,
      });
    } catch (err) {
      this.logger.error({ err, orderId, refundId }, 'refund request failed');
      if (isDefiniteRejection(err)) {
        // Stripe refused it (e.g. amount above what is left on the charge): release the amount.
        await this.prisma.refund.update({ where: { id: refundId }, data: { status: 'failed' } });
        throw new HttpError(422, 'refund_rejected', 'Stripe rejected the refund');
      }
      // Unknown outcome (timeout, network): left as 'requested'. Retrying with the same
      // Idempotency-Key is safe and finishes it.
      throw new HttpError(
        502,
        'refund_failed',
        'Stripe did not answer; retry with the same Idempotency-Key',
      );
    }
    const row = await this.prisma.refund.update({
      where: { id: refundId },
      data: { stripeRefundId: remote.id, status: remote.status },
    });
    this.logger.info({ orderId, refundId, stripeRefundId: remote.id, amount }, 'refund created');
    return toResult(row, replayed);
  }

  /** Cancels at Stripe; the order becomes CANCELED when customer.subscription.deleted arrives. */
  async cancelSubscription(orderId: string): Promise<{ status: string }> {
    const order = ORDER_ID_PATTERN.test(orderId)
      ? await this.prisma.order.findUnique({ where: { id: orderId } })
      : null;
    if (!order) throw new HttpError(404, 'order_not_found');
    if (order.kind !== 'SUBSCRIPTION' || !order.subscriptionId)
      throw new HttpError(409, 'not_a_subscription');
    if (order.status !== 'PAID' && order.status !== 'PAST_DUE') {
      throw new HttpError(409, 'not_cancelable', `Order is ${order.status}`);
    }
    try {
      const result = await this.gateway.cancelSubscription(
        order.subscriptionId,
        `cancel-${order.id}`,
      );
      this.logger.info(
        { orderId, subscriptionId: order.subscriptionId },
        'subscription cancel requested',
      );
      return { status: result.status };
    } catch (err) {
      this.logger.error({ err, orderId }, 'subscription cancel failed');
      throw new HttpError(502, 'cancel_failed');
    }
  }
}

/** A 4xx from Stripe means the request was refused and nothing happened (409/429 excepted). */
function isDefiniteRejection(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return (
    typeof status === 'number' && status >= 400 && status < 500 && status !== 409 && status !== 429
  );
}

function clampLimit(limit: number | undefined): number {
  return Number.isInteger(limit) && limit! > 0 ? Math.min(limit!, 200) : 50;
}

function toResult(
  row: { id: string; stripeRefundId: string | null; amount: number; status: string },
  replayed: boolean,
): RefundResult {
  return {
    refundId: row.id,
    stripeRefundId: row.stripeRefundId,
    amount: row.amount,
    status: row.status,
    replayed,
  };
}
