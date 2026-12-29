import { Prisma, type PrismaClient } from '@prisma/client';
import type Stripe from 'stripe';
import { toFact, type OrderRef } from '../domain/facts';
import { decide, type OrderSnapshot, type OrderStatus } from '../domain/orderMachine';
import { scrubSecrets, type Logger } from '../logger';

export type WebhookResult = 'processed' | 'ignored' | 'duplicate';

export interface WebhookOutcome {
  result: WebhookResult;
  orderId?: string;
  note: string;
}

export interface WebhookHandler {
  handle(event: Stripe.Event): Promise<WebhookOutcome>;
}

/**
 * The event refers to an order we cannot match yet (e.g. a refund whose "checkout completed"
 * event is still in flight). Answering 500 makes Stripe redeliver it later with backoff.
 */
export class RetryLaterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryLaterError';
  }
}

/** Unmatched events younger than this are retried; older ones are recorded as IGNORED. */
export const MATCH_GRACE_MS = 60 * 60 * 1000;

type Tx = Prisma.TransactionClient;

/**
 * Applies each Stripe event at most once, in a single database transaction:
 *
 *  1. Every delivery upserts a row keyed by the event id (Stripe's id is the idempotency key).
 *  2. The transaction locks that row (SELECT ... FOR UPDATE). Concurrent deliveries of the same
 *     event queue up behind the lock; when they get it, they see PROCESSED/IGNORED and stop.
 *  3. The order row is locked too, so two *different* events for one order apply one at a time.
 *  4. The state machine decides the change; the order update, the audit trail and the event's
 *     final status commit together. If anything fails, nothing is committed, the event is
 *     marked FAILED and we answer 500 so Stripe retries.
 *
 * Locks are always taken in the same order (event, then order), so they cannot deadlock.
 */
export class WebhookProcessor implements WebhookHandler {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(event: Stripe.Event): Promise<WebhookOutcome> {
    const log = this.logger.child({ eventId: event.id, eventType: event.type });
    await this.recordDelivery(event);

    try {
      const outcome = await this.prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<{ status: string }[]>`
            SELECT status FROM webhook_events WHERE id = ${event.id} FOR UPDATE`;
          const status = rows[0]?.status;
          if (status === 'PROCESSED' || status === 'IGNORED') {
            return {
              result: 'duplicate',
              note: `already ${status.toLowerCase()}`,
            } as WebhookOutcome;
          }

          const result = await this.apply(tx, event);
          await tx.webhookEvent.update({
            where: { id: event.id },
            data: {
              status: result.result === 'processed' ? 'PROCESSED' : 'IGNORED',
              orderId: result.orderId ?? null,
              note: result.note.slice(0, 500),
              processedAt: this.now(),
              attempts: { increment: 1 },
            },
          });
          return result;
        },
        { timeout: 15_000, maxWait: 10_000 },
      );
      log.info(
        { result: outcome.result, orderId: outcome.orderId, note: outcome.note },
        'webhook handled',
      );
      return outcome;
    } catch (err) {
      const note = scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
      // Never downgrade an event another delivery has finished in the meantime.
      await this.prisma.webhookEvent
        .updateMany({
          where: { id: event.id, status: { in: ['RECEIVED', 'FAILED'] } },
          data: { status: 'FAILED', note, attempts: { increment: 1 } },
        })
        .catch((e: unknown) => log.error({ err: e }, 'could not record webhook failure'));
      throw err;
    }
  }

  /** One row per event id, however many times Stripe delivers it. */
  private async recordDelivery(event: Stripe.Event): Promise<void> {
    const write = () =>
      this.prisma.webhookEvent.upsert({
        where: { id: event.id },
        create: {
          id: event.id,
          type: event.type,
          stripeCreatedAt: new Date(event.created * 1000),
          livemode: event.livemode,
          apiVersion: event.api_version ?? null,
          payload: event as unknown as Prisma.InputJsonValue,
        },
        update: { deliveries: { increment: 1 } },
      });
    try {
      await write();
    } catch (err) {
      // Two first deliveries racing on the insert: the loser just counts as a redelivery.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        await write();
        return;
      }
      throw err;
    }
  }

  private async apply(tx: Tx, event: Stripe.Event): Promise<WebhookOutcome> {
    if (event.livemode) {
      return { result: 'ignored', note: 'live-mode event: this service runs in test mode only' };
    }
    const fact = toFact(event);
    if (!fact) return { result: 'ignored', note: `unhandled event type ${event.type}` };

    if (fact.kind === 'refund_updated') {
      const updated = await tx.refund.updateMany({
        where: { stripeRefundId: fact.stripeRefundId },
        data: { status: fact.status },
      });
      return updated.count > 0
        ? { result: 'processed', note: `refund ${fact.stripeRefundId} is ${fact.status}` }
        : { result: 'ignored', note: 'refund not created by this service' };
    }

    const eventAt = new Date(event.created * 1000);
    const order = await this.lockOrder(tx, fact.ref);
    if (!order) {
      const age = this.now().getTime() - eventAt.getTime();
      if (!fact.ref.orderId && age < MATCH_GRACE_MS) {
        throw new RetryLaterError('no matching order yet; Stripe will redeliver');
      }
      return { result: 'ignored', note: 'no matching order' };
    }

    const decision = decide(order, fact, eventAt);
    if (decision.action === 'ignore') {
      return { result: 'ignored', orderId: order.id, note: decision.reason };
    }

    const finalStatus: OrderStatus = decision.path.at(-1) ?? order.status;
    await tx.order.update({
      where: { id: order.id },
      data: { ...decision.patch, status: finalStatus },
    });
    let from = order.status;
    for (const to of decision.path) {
      await tx.orderTransition.create({
        data: {
          orderId: order.id,
          fromStatus: from,
          toStatus: to,
          reason: decision.reason,
          stripeEventId: event.id,
        },
      });
      from = to;
    }
    const note = decision.path.length
      ? `${[order.status, ...decision.path].join(' → ')}: ${decision.reason}`
      : decision.reason;
    return { result: 'processed', orderId: order.id, note };
  }

  /** Finds the order an event is about and locks its row for the rest of the transaction. */
  private async lockOrder(tx: Tx, ref: OrderRef): Promise<OrderSnapshot | null> {
    const lookups: Prisma.Sql[] = [];
    if (ref.orderId) lookups.push(Prisma.sql`id = ${ref.orderId}::uuid`);
    if (ref.checkoutSessionId)
      lookups.push(Prisma.sql`"checkoutSessionId" = ${ref.checkoutSessionId}`);
    if (ref.paymentIntentId) lookups.push(Prisma.sql`"paymentIntentId" = ${ref.paymentIntentId}`);
    if (ref.subscriptionId) lookups.push(Prisma.sql`"subscriptionId" = ${ref.subscriptionId}`);

    for (const where of lookups) {
      const rows = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM orders WHERE ${where} FOR UPDATE`;
      const id = rows[0]?.id;
      if (id) {
        // Read after locking, so the snapshot cannot be changed by anyone until we commit.
        return tx.order.findUniqueOrThrow({ where: { id } });
      }
    }
    return null;
  }
}
