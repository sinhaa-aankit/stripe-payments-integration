import { RetryLaterError, WebhookProcessor } from '../../src/webhooks/processor';
import { silentLogger } from '../helpers/fakes';
import { charge, event, invoice, session, stripeId, subscription } from '../helpers/stripeEvents';
import { createOrder, prisma, resetDb, transitionChain } from './db';

const processor = new WebhookProcessor(prisma, silentLogger);
const nowSec = () => Math.floor(Date.now() / 1000);

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

describe('idempotency', () => {
  it('applies checkout.session.completed once and records the event', async () => {
    const order = await createOrder();
    const evt = event('checkout.session.completed', session(order.id, { payment_intent: 'pi_a' }));

    await expect(processor.handle(evt)).resolves.toMatchObject({
      result: 'processed',
      orderId: order.id,
    });
    await expect(processor.handle(evt)).resolves.toEqual({
      result: 'duplicate',
      note: 'already processed',
    });

    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored).toMatchObject({
      status: 'PAID',
      paymentIntentId: 'pi_a',
      customerEmail: 'buyer@example.com',
    });
    expect(stored.paidAt).not.toBeNull();
    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: evt.id } });
    expect(row).toMatchObject({
      status: 'PROCESSED',
      orderId: order.id,
      deliveries: 2,
      attempts: 1,
    });
    expect(await transitionChain(order.id)).toEqual(['PAID']);
  });

  it('processes 25 concurrent deliveries of one event exactly once', async () => {
    const order = await createOrder();
    const evt = event('checkout.session.completed', session(order.id));

    const outcomes = await Promise.all(Array.from({ length: 25 }, () => processor.handle(evt)));

    expect(outcomes.filter((o) => o.result === 'processed')).toHaveLength(1);
    expect(outcomes.filter((o) => o.result === 'duplicate')).toHaveLength(24);
    expect(await transitionChain(order.id)).toEqual(['PAID']);
    expect(await prisma.webhookEvent.count()).toBe(1);
    expect(
      (await prisma.webhookEvent.findUniqueOrThrow({ where: { id: evt.id } })).deliveries,
    ).toBe(25);
  });

  it('serialises different events for the same order (no lost update)', async () => {
    const order = await createOrder({ paymentIntentId: 'pi_c' });
    const base = nowSec();
    const events = [
      event('checkout.session.completed', session(order.id, { payment_intent: 'pi_c' }), {
        created: base,
      }),
      event('charge.refunded', charge('pi_c', 1000), { created: base + 1 }),
      event('charge.refunded', charge('pi_c', 2500), { created: base + 2 }),
      event('charge.refunded', charge('pi_c', 4900), { created: base + 3 }),
    ];
    // Every event twice, all at once, in reverse order.
    const deliveries = [...events, ...events].reverse();
    await Promise.all(deliveries.map((e) => processor.handle(e)));

    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored).toMatchObject({ status: 'REFUNDED', amountRefunded: 4900 });
    const chain = await transitionChain(order.id); // throws if any update was lost
    expect(chain[0]).toBe('PAID');
    expect(chain.at(-1)).toBe('REFUNDED');
    expect(
      await prisma.webhookEvent.count({ where: { status: { in: ['PROCESSED', 'IGNORED'] } } }),
    ).toBe(4);
  });
});

describe('out-of-order delivery', () => {
  it('asks Stripe to retry a refund that arrives before its order is linked, then applies it', async () => {
    const order = await createOrder();
    const refundEvt = event('charge.refunded', charge('pi_late', 4900));
    const paidEvt = event(
      'checkout.session.completed',
      session(order.id, { payment_intent: 'pi_late' }),
    );

    await expect(processor.handle(refundEvt)).rejects.toBeInstanceOf(RetryLaterError);
    expect(
      await prisma.webhookEvent.findUniqueOrThrow({ where: { id: refundEvt.id } }),
    ).toMatchObject({
      status: 'FAILED',
      attempts: 1,
    });

    await processor.handle(paidEvt);
    await expect(processor.handle(refundEvt)).resolves.toMatchObject({ result: 'processed' });

    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      status: 'REFUNDED',
    });
    expect(await transitionChain(order.id)).toEqual(['PAID', 'REFUNDED']);
    expect(
      await prisma.webhookEvent.findUniqueOrThrow({ where: { id: refundEvt.id } }),
    ).toMatchObject({
      status: 'PROCESSED',
      attempts: 2,
    });
  });

  it('goes PENDING → PAID → REFUNDED when the refund comes first and the order is linked', async () => {
    const order = await createOrder({ paymentIntentId: 'pi_d' });
    await processor.handle(event('charge.refunded', charge('pi_d', 4900), { created: nowSec() }));
    const late = await processor.handle(
      event('checkout.session.completed', session(order.id, { payment_intent: 'pi_d' }), {
        created: nowSec() - 5,
      }),
    );
    // It still fills in the customer details, but cannot move the order back to PAID.
    expect(late.note).toContain('kept REFUNDED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'REFUNDED',
    );
    expect(await transitionChain(order.id)).toEqual(['PAID', 'REFUNDED']);
  });

  it('ignores a stale subscription event older than the last one applied', async () => {
    const order = await createOrder({
      kind: 'SUBSCRIPTION',
      subscriptionId: 'sub_s',
      status: 'PAID',
    });
    const t = nowSec();
    await processor.handle(event('invoice.paid', invoice(order.id, 'sub_s'), { created: t }));
    const stale = await processor.handle(
      event('invoice.payment_failed', invoice(order.id, 'sub_s', 'open'), { created: t - 60 }),
    );
    expect(stale).toMatchObject({ result: 'ignored' });
    expect(stale.note).toMatch(/^stale/);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');

    await processor.handle(
      event('invoice.payment_failed', invoice(order.id, 'sub_s', 'open'), { created: t + 60 }),
    );
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PAST_DUE',
    );
    await processor.handle(
      event('customer.subscription.deleted', subscription(order.id, 'canceled', 'sub_s'), {
        created: t + 30,
      }),
    );
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'CANCELED',
    );
  });

  it('matches a subscription event by metadata before checkout.session.completed links it', async () => {
    const order = await createOrder({ kind: 'SUBSCRIPTION' });
    await processor.handle(
      event('customer.subscription.updated', subscription(order.id, 'active', 'sub_early')),
    );
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      status: 'PAID',
      subscriptionId: 'sub_early',
    });
  });
});

describe('events that do not apply', () => {
  it('ignores live-mode events: test mode only', async () => {
    const order = await createOrder();
    const out = await processor.handle(
      event('checkout.session.completed', session(order.id), { livemode: true }),
    );
    expect(out.note).toContain('live-mode');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING',
    );
  });

  it('stores unhandled types as IGNORED', async () => {
    const evt = event('customer.created', { id: 'cus_1', object: 'customer' });
    await expect(processor.handle(evt)).resolves.toMatchObject({
      result: 'ignored',
      note: 'unhandled event type customer.created',
    });
    expect((await prisma.webhookEvent.findUniqueOrThrow({ where: { id: evt.id } })).status).toBe(
      'IGNORED',
    );
  });

  it('ignores events for an order id that does not exist', async () => {
    const out = await processor.handle(
      event('checkout.session.completed', session('9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d')),
    );
    expect(out).toEqual({ result: 'ignored', note: 'no matching order' });
  });

  it('stops retrying unmatched events after the grace period', async () => {
    const old = nowSec() - 2 * 60 * 60;
    const out = await processor.handle(
      event('charge.refunded', charge('pi_unknown', 100), { created: old }),
    );
    expect(out.result).toBe('ignored');
  });

  it('refuses a checkout whose amount differs from the order', async () => {
    const order = await createOrder();
    const out = await processor.handle(
      event('checkout.session.completed', session(order.id, { amount_total: 1 })),
    );
    expect(out).toMatchObject({
      result: 'ignored',
      note: 'amount mismatch: order 4900, checkout 1',
    });
  });

  it('updates a refund row on refund.updated', async () => {
    const order = await createOrder({ status: 'PAID', paymentIntentId: 'pi_r' });
    await prisma.refund.create({
      data: {
        orderId: order.id,
        requestKey: 'k-12345678',
        amount: 100,
        status: 'pending',
        stripeRefundId: 're_1',
      },
    });
    await processor.handle(
      event('refund.updated', { id: 're_1', object: 'refund', status: 'failed' }),
    );
    expect((await prisma.refund.findFirstOrThrow()).status).toBe('failed');
    const other = await processor.handle(
      event('refund.updated', { id: 're_other', object: 'refund', status: 'succeeded' }),
    );
    expect(other.result).toBe('ignored');
  });
});

describe('failures', () => {
  it('rolls back, marks the event FAILED and lets a redelivery succeed', async () => {
    const a = await createOrder({ paymentIntentId: 'pi_taken' });
    const b = await createOrder();
    // Linking b to a payment intent that already belongs to a violates a unique index.
    const evt = event('checkout.session.completed', session(b.id, { payment_intent: 'pi_taken' }));
    await expect(processor.handle(evt)).rejects.toThrow();

    expect(await prisma.webhookEvent.findUniqueOrThrow({ where: { id: evt.id } })).toMatchObject({
      status: 'FAILED',
      attempts: 1,
    });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('PENDING');
    expect(await prisma.orderTransition.count()).toBe(0);

    await prisma.order.update({ where: { id: a.id }, data: { paymentIntentId: stripeId('pi') } });
    await expect(processor.handle(evt)).resolves.toMatchObject({ result: 'processed' });
    expect(await prisma.webhookEvent.findUniqueOrThrow({ where: { id: evt.id } })).toMatchObject({
      status: 'PROCESSED',
      attempts: 2,
    });
  });
});
