import request from 'supertest';
import Stripe from 'stripe';
import { createApp } from '../../src/http/app';
import { HttpError, OrderService } from '../../src/services/orders';
import { StripeGateway } from '../../src/stripe/gateway';
import { WebhookProcessor } from '../../src/webhooks/processor';
import { mockGateway, silentLogger, TEST_WEBHOOK_SECRET } from '../helpers/fakes';
import { charge, event, session } from '../helpers/stripeEvents';
import { createOrder, prisma, resetDb, transitionChain } from './db';

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

function service() {
  const gateway = mockGateway();
  return {
    gateway,
    orders: new OrderService(prisma, gateway, 'http://localhost:3000', silentLogger),
  };
}

const rejectsWith = async (promise: Promise<unknown>, status: number, code: string) => {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  expect(err).toMatchObject({ status, code });
};

describe('startCheckout', () => {
  it('creates a PENDING order from the catalog price and stores the session id', async () => {
    const { orders, gateway } = service();
    const { orderId, url } = await orders.startCheckout('starter-kit', 'Ada@Example.com');
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order).toMatchObject({
      status: 'PENDING',
      amount: 4900,
      currency: 'usd',
      customerEmail: 'ada@example.com',
    });
    expect(order.checkoutSessionId).toMatch(/^cs_test_/);
    expect(url).toContain(orderId);
    expect(gateway.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId,
        successUrl: 'http://localhost:3000/success.html?session_id={CHECKOUT_SESSION_ID}',
      }),
    );
    await expect(orders.statusBySession(order.checkoutSessionId!)).resolves.toMatchObject({
      orderId,
      status: 'PENDING',
    });
  });

  it('rejects unknown products and bad emails before touching Stripe', async () => {
    const { orders, gateway } = service();
    await rejectsWith(orders.startCheckout('free-stuff', undefined), 400, 'unknown_product');
    await rejectsWith(orders.startCheckout('starter-kit', 'not-an-email'), 400, 'invalid_email');
    expect(gateway.createCheckoutSession).not.toHaveBeenCalled();
    expect(await prisma.order.count()).toBe(0);
  });

  it('cancels the order if Stripe fails, so it is never left PENDING without a session', async () => {
    const { orders, gateway } = service();
    gateway.createCheckoutSession.mockRejectedValueOnce(new Error('Stripe unavailable'));
    await rejectsWith(
      orders.startCheckout('team-plan', undefined),
      502,
      'payment_provider_unavailable',
    );
    const order = await prisma.order.findFirstOrThrow();
    expect(order).toMatchObject({ status: 'CANCELED', checkoutSessionId: null });
    expect(await transitionChain(order.id)).toEqual(['CANCELED']);
  });

  it('returns null for an unknown or malformed session id', async () => {
    const { orders } = service();
    await expect(orders.statusBySession('cs_test_unknown')).resolves.toBeNull();
    await expect(orders.statusBySession("cs_' OR 1=1 --")).resolves.toBeNull();
  });
});

describe('refund', () => {
  const paidOrder = () => createOrder({ status: 'PAID', paymentIntentId: `pi_${Date.now()}` });

  it('refunds through Stripe with the idempotency key and records the refund', async () => {
    const { orders, gateway } = service();
    const order = await paidOrder();
    const result = await orders.refund(order.id, 1000, 'key-aaaa-1111');
    expect(result).toMatchObject({
      amount: 1000,
      status: 'succeeded',
      replayed: false,
      stripeRefundId: 're_test_refund-key-aaaa-1111',
    });
    expect(gateway.createRefund).toHaveBeenCalledWith({
      orderId: order.id,
      paymentIntentId: order.paymentIntentId,
      amount: 1000,
      idempotencyKey: 'refund-key-aaaa-1111',
    });
    // Status is changed by the webhook, not here.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');
  });

  it('defaults to the full remaining amount', async () => {
    const { orders } = service();
    const order = await createOrder({
      status: 'PARTIALLY_REFUNDED',
      paymentIntentId: 'pi_p',
      amountRefunded: 900,
    });
    await expect(orders.refund(order.id, undefined, 'key-full-0001')).resolves.toMatchObject({
      amount: 4000,
    });
  });

  it('replays the same Idempotency-Key instead of refunding twice', async () => {
    const { orders, gateway } = service();
    const order = await paidOrder();
    const first = await orders.refund(order.id, 500, 'key-bbbb-2222');
    const again = await orders.refund(order.id, 500, 'key-bbbb-2222');
    expect(again).toEqual({ ...first, replayed: true });
    expect(gateway.createRefund).toHaveBeenCalledTimes(1);
    await rejectsWith(
      orders.refund((await paidOrder()).id, 500, 'key-bbbb-2222'),
      409,
      'idempotency_key_reused',
    );
  });

  it('creates one refund row for 10 concurrent requests with the same key', async () => {
    const { orders, gateway } = service();
    const order = await paidOrder();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => orders.refund(order.id, 700, 'key-cccc-3333')),
    );
    expect(await prisma.refund.count()).toBe(1);
    const ok = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof orders.refund>>> =>
        r.status === 'fulfilled',
    );
    expect(ok.length).toBeGreaterThan(0);
    expect(new Set(ok.map((r) => r.value.stripeRefundId)).size).toBe(1);
    // Every call that reached Stripe used the same key, so Stripe makes at most one refund.
    expect(new Set(gateway.createRefund.mock.calls.map(([input]) => input.idempotencyKey))).toEqual(
      new Set(['refund-key-cccc-3333']),
    );
    for (const r of results)
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'refund_in_progress' });
  });

  it('does not let two refunds with different keys spend the same balance', async () => {
    const { orders, gateway } = service();
    const order = await paidOrder();
    const results = await Promise.allSettled([
      orders.refund(order.id, 3000, 'key-race-0001'),
      orders.refund(order.id, 3000, 'key-race-0002'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 400, code: 'invalid_amount' });
    expect(gateway.createRefund).toHaveBeenCalledTimes(1);
    // The rest is still refundable, before the webhook has updated amountRefunded.
    await expect(orders.refund(order.id, undefined, 'key-race-0003')).resolves.toMatchObject({
      amount: 1900,
    });
    await rejectsWith(orders.refund(order.id, undefined, 'key-race-0004'), 409, 'not_refundable');
  });

  it('releases the amount when Stripe rejects a refund', async () => {
    const { orders, gateway } = service();
    const order = await paidOrder();
    gateway.createRefund.mockRejectedValueOnce(
      Object.assign(new Error('Refund exceeds charge'), { statusCode: 400 }),
    );
    await rejectsWith(orders.refund(order.id, 4900, 'key-rej-0001'), 422, 'refund_rejected');
    expect((await prisma.refund.findFirstOrThrow()).status).toBe('failed');
    await expect(orders.refund(order.id, 4900, 'key-rej-0002')).resolves.toMatchObject({
      amount: 4900,
    });
  });

  it('keeps the request retryable when Stripe fails', async () => {
    const { orders, gateway } = service();
    const order = await paidOrder();
    gateway.createRefund.mockRejectedValueOnce(new Error('socket hang up'));
    await rejectsWith(orders.refund(order.id, 300, 'key-dddd-4444'), 502, 'refund_failed');
    expect((await prisma.refund.findFirstOrThrow()).status).toBe('requested');
    await expect(orders.refund(order.id, 300, 'key-dddd-4444')).resolves.toMatchObject({
      status: 'succeeded',
      replayed: true,
    });
    expect(await prisma.refund.count()).toBe(1);
  });

  it('validates the request', async () => {
    const { orders, gateway } = service();
    const paid = await paidOrder();
    await rejectsWith(orders.refund(paid.id, 100, undefined), 400, 'idempotency_key_required');
    await rejectsWith(orders.refund(paid.id, 100, 'short'), 400, 'idempotency_key_required');
    await rejectsWith(orders.refund(paid.id, 4901, 'key-eeee-0001'), 400, 'invalid_amount');
    await rejectsWith(orders.refund(paid.id, 0, 'key-eeee-0002'), 400, 'invalid_amount');
    await rejectsWith(orders.refund(paid.id, 10.5, 'key-eeee-0003'), 400, 'invalid_amount');
    await rejectsWith(orders.refund(paid.id, '100', 'key-eeee-0004'), 400, 'invalid_amount');
    await rejectsWith(
      orders.refund('0b7e3c55-7a41-4c1e-b7f4-5a0f9a2d6e31', 100, 'key-eeee-0005'),
      404,
      'order_not_found',
    );
    await rejectsWith(orders.refund('not-a-uuid', 100, 'key-eeee-0006'), 404, 'order_not_found');
    await rejectsWith(
      orders.refund((await createOrder()).id, 100, 'key-eeee-0007'),
      409,
      'not_refundable',
    );
    await rejectsWith(
      orders.refund((await createOrder({ status: 'PAID' })).id, 100, 'key-eeee-0008'),
      409,
      'not_refundable',
    );
    const sub = await createOrder({
      kind: 'SUBSCRIPTION',
      status: 'PAID',
      subscriptionId: 'sub_v',
    });
    await rejectsWith(orders.refund(sub.id, 100, 'key-eeee-0009'), 409, 'not_refundable');
    expect(gateway.createRefund).not.toHaveBeenCalled();
  });
});

describe('cancelSubscription', () => {
  it('cancels at Stripe with an idempotency key', async () => {
    const { orders, gateway } = service();
    const sub = await createOrder({
      kind: 'SUBSCRIPTION',
      status: 'PAID',
      subscriptionId: 'sub_c',
    });
    await expect(orders.cancelSubscription(sub.id)).resolves.toEqual({ status: 'canceled' });
    expect(gateway.cancelSubscription).toHaveBeenCalledWith('sub_c', `cancel-${sub.id}`);
  });

  it('validates the order and reports Stripe failures', async () => {
    const { orders, gateway } = service();
    await rejectsWith(orders.cancelSubscription('nope'), 404, 'order_not_found');
    await rejectsWith(
      orders.cancelSubscription((await createOrder({ status: 'PAID' })).id),
      409,
      'not_a_subscription',
    );
    const canceled = await createOrder({
      kind: 'SUBSCRIPTION',
      status: 'CANCELED',
      subscriptionId: 'sub_x',
    });
    await rejectsWith(orders.cancelSubscription(canceled.id), 409, 'not_cancelable');
    const sub = await createOrder({
      kind: 'SUBSCRIPTION',
      status: 'PAST_DUE',
      subscriptionId: 'sub_y',
    });
    gateway.cancelSubscription.mockRejectedValueOnce(new Error('timeout'));
    await rejectsWith(orders.cancelSubscription(sub.id), 502, 'cancel_failed');
  });
});

describe('admin queries', () => {
  it('lists orders and events, and returns one order with its history', async () => {
    const { orders } = service();
    const order = await createOrder({ paymentIntentId: 'pi_q' });
    const processor = new WebhookProcessor(prisma, silentLogger);
    await processor.handle(
      event('checkout.session.completed', session(order.id, { payment_intent: 'pi_q' })),
    );
    await createOrder({ status: 'CANCELED' });

    expect(await orders.listOrders({})).toHaveLength(2);
    expect(await orders.listOrders({ status: 'PAID' })).toHaveLength(1);
    expect(await orders.listOrders({ status: 'BOGUS', limit: 1 })).toHaveLength(1);
    const events = await orders.listEvents({ status: 'PROCESSED' });
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty('payload');

    const detail = (await orders.getOrder(order.id)) as {
      transitions: { id: string; toStatus: string }[];
      events: unknown[];
    };
    expect(detail.transitions).toEqual([expect.objectContaining({ id: '1', toStatus: 'PAID' })]);
    expect(detail.events).toHaveLength(1);
    await rejectsWith(
      orders.getOrder('0b7e3c55-7a41-4c1e-b7f4-5a0f9a2d6e31'),
      404,
      'order_not_found',
    );
  });
});

describe('full HTTP flow with signed webhooks', () => {
  it('checkout → paid (duplicate deliveries) → refund → refunded', async () => {
    const stripe = new Stripe('sk_test_integration_only');
    const gateway = new StripeGateway(stripe, TEST_WEBHOOK_SECRET, 300);
    jest.spyOn(stripe.checkout.sessions, 'create').mockImplementation((async (
      params: Stripe.Checkout.SessionCreateParams,
    ) => ({
      id: `cs_test_${params.client_reference_id!.replace(/-/g, '')}`,
      url: 'https://checkout.stripe.com/c/pay/x',
    })) as never);
    jest
      .spyOn(stripe.refunds, 'create')
      .mockResolvedValue({ id: 're_flow', status: 'succeeded', amount: 4900 } as never);

    const admin = { user: 'admin', password: 'integration-password' };
    const app = createApp({
      orders: new OrderService(prisma, gateway, 'http://localhost:3000', silentLogger),
      webhooks: new WebhookProcessor(prisma, silentLogger),
      gateway,
      logger: silentLogger,
      publicUrl: 'http://localhost:3000',
      admin,
      health: async () => true,
    });
    const send = (evt: Stripe.Event) => {
      const payload = JSON.stringify(evt);
      return request(app)
        .post('/webhooks/stripe')
        .set('content-type', 'application/json')
        .set(
          'stripe-signature',
          stripe.webhooks.generateTestHeaderString({ payload, secret: TEST_WEBHOOK_SECRET }),
        )
        .send(payload);
    };

    const started = await request(app)
      .post('/api/checkout')
      .send({ productId: 'starter-kit' })
      .expect(201);
    const { orderId } = started.body as { orderId: string };
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });

    const paid = event(
      'checkout.session.completed',
      session(orderId, { id: order.checkoutSessionId, payment_intent: 'pi_flow' }),
    );
    const responses = await Promise.all([send(paid), send(paid), send(paid)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(responses.map((r) => r.body.result).sort()).toEqual([
      'duplicate',
      'duplicate',
      'processed',
    ]);

    const status = await request(app)
      .get(`/api/checkout/session/${order.checkoutSessionId}`)
      .expect(200);
    expect(status.body.status).toBe('PAID');

    await request(app)
      .post(`/api/admin/orders/${orderId}/refund`)
      .auth(admin.user, admin.password)
      .set('idempotency-key', 'flow-refund-0001')
      .send({})
      .expect(201);
    await send(event('charge.refunded', charge('pi_flow', 4900))).expect(200);

    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'REFUNDED',
    );
    expect(await transitionChain(orderId)).toEqual(['PAID', 'REFUNDED']);

    const forged = JSON.stringify(event('charge.refunded', charge('pi_flow', 1)));
    await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)
      .send(forged)
      .expect(400);
  });
});
