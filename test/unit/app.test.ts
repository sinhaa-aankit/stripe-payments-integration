import request from 'supertest';
import type Stripe from 'stripe';
import { CATALOG } from '../../src/catalog';
import { createApp, type AppDeps } from '../../src/http/app';
import {
  HttpError,
  type OrderApi,
  type PublicOrderStatus,
  type RefundResult,
} from '../../src/services/orders';
import { WebhookSignatureError } from '../../src/stripe/gateway';
import { RetryLaterError } from '../../src/webhooks/processor';
import { capturingLogger, silentLogger } from '../helpers/fakes';

const ADMIN = { user: 'admin', password: 'correct-horse-battery' };
const auth = (user = ADMIN.user, password = ADMIN.password) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const ORDER = '0b7e3c55-7a41-4c1e-b7f4-5a0f9a2d6e31';

function fakeOrders(): jest.Mocked<OrderApi> {
  return {
    products: jest.fn(() => CATALOG),
    startCheckout: jest.fn(async (_productId: unknown, _email: unknown) => ({
      orderId: ORDER,
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    })),
    statusBySession: jest.fn(async (_sessionId: string): Promise<PublicOrderStatus | null> => null),
    listOrders: jest.fn(
      async (_filter: { status?: string; limit?: number }): Promise<unknown[]> => [],
    ),
    getOrder: jest.fn(async (_orderId: string): Promise<unknown> => ({ id: ORDER })),
    listEvents: jest.fn(
      async (_filter: { status?: string; limit?: number }): Promise<unknown[]> => [],
    ),
    refund: jest.fn(
      async (
        _orderId: string,
        _amount: unknown,
        _key: string | undefined,
      ): Promise<RefundResult> => ({
        refundId: 'r1',
        stripeRefundId: 're_1',
        amount: 100,
        status: 'succeeded',
        replayed: false,
      }),
    ),
    cancelSubscription: jest.fn(async (_orderId: string) => ({ status: 'canceled' })),
  };
}

function setup(overrides: Partial<AppDeps> = {}) {
  const orders = fakeOrders();
  const webhooks = { handle: jest.fn(async () => ({ result: 'processed' as const, note: 'ok' })) };
  const gateway = {
    verifyWebhook: jest.fn(
      (body: Buffer, _signature: string | undefined) => JSON.parse(body.toString()) as Stripe.Event,
    ),
  };
  const app = createApp({
    orders,
    webhooks,
    gateway,
    logger: silentLogger,
    publicUrl: 'http://localhost:3000',
    admin: ADMIN,
    health: async () => true,
    ...overrides,
  });
  return { app, orders, webhooks, gateway };
}

describe('security headers and health', () => {
  it('sets a strict CSP and friends on every response', async () => {
    const res = await request(setup().app).get('/health');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('reports unhealthy when the database check fails', async () => {
    const { app } = setup({ health: async () => Promise.reject(new Error('db down')) });
    expect((await request(app).get('/health')).status).toBe(503);
  });
});

describe('POST /webhooks/stripe', () => {
  const body = JSON.stringify({
    id: 'evt_1',
    type: 'checkout.session.completed',
    data: { object: {} },
  });

  it('verifies the raw bytes, hands the event over and answers 200', async () => {
    const { app, gateway, webhooks } = setup();
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', 't=1,v1=abc')
      .send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, result: 'processed' });
    const [raw, header] = gateway.verifyWebhook.mock.calls[0]!;
    expect(Buffer.isBuffer(raw) && raw.toString()).toBe(body);
    expect(header).toBe('t=1,v1=abc');
    expect(webhooks.handle).toHaveBeenCalledWith(expect.objectContaining({ id: 'evt_1' }));
  });

  it('answers 400 for a bad signature and never processes the event', async () => {
    const { app, gateway, webhooks } = setup();
    gateway.verifyWebhook.mockImplementation(() => {
      throw new WebhookSignatureError('signature does not match');
    });
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_signature', reason: 'signature does not match' });
    expect(webhooks.handle).not.toHaveBeenCalled();
  });

  it('answers 400 for anything else verification throws', async () => {
    const { app, gateway } = setup();
    gateway.verifyWebhook.mockImplementation(() => {
      throw new SyntaxError('Unexpected token');
    });
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send('{oops');
    expect(res.body).toEqual({ error: 'invalid_signature', reason: 'invalid payload' });
  });

  it('answers 500 when processing fails, so Stripe retries', async () => {
    const { app, webhooks } = setup();
    webhooks.handle.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send(body);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'processing_failed' });
  });

  it('answers 500 retry_later for events that cannot be matched yet', async () => {
    const { app, webhooks } = setup();
    webhooks.handle.mockRejectedValueOnce(new RetryLaterError('no matching order yet'));
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send(body);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'retry_later' });
  });

  it('refuses bodies over 1 MB', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .send(`{"x":"${'a'.repeat(1024 * 1024)}"}`);
    expect(res.status).toBe(413);
  });

  it('never logs the signature header or payload', async () => {
    const { logger, lines } = capturingLogger();
    const { app, gateway } = setup({ logger });
    gateway.verifyWebhook.mockImplementation(() => {
      throw new WebhookSignatureError('signature does not match');
    });
    await request(app)
      .post('/webhooks/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', 't=1,v1=deadbeefdeadbeef')
      .send('{"secret_field":"customer-data"}');
    const text = lines.join('');
    expect(text).toContain('webhook rejected');
    expect(text).not.toContain('deadbeefdeadbeef');
    expect(text).not.toContain('customer-data');
  });
});

describe('public API', () => {
  it('lists products', async () => {
    const res = await request(setup().app).get('/api/products');
    expect(res.body.products.map((p: { id: string }) => p.id)).toEqual([
      'starter-kit',
      'team-plan',
    ]);
  });

  it('starts a checkout with the product id and email only', async () => {
    const { app, orders } = setup();
    const res = await request(app)
      .post('/api/checkout')
      .send({ productId: 'starter-kit', email: 'a@b.co', amount: 1 });
    expect(res.status).toBe(201);
    expect(res.body.url).toMatch(/^https:\/\/checkout\.stripe\.com/);
    expect(orders.startCheckout).toHaveBeenCalledWith('starter-kit', 'a@b.co');
  });

  it('rate limits checkouts per client', async () => {
    const { app, orders } = setup({ checkoutRateLimit: 3 });
    for (let i = 0; i < 3; i++) {
      await request(app).post('/api/checkout').send({ productId: 'starter-kit' }).expect(201);
    }
    const limited = await request(app).post('/api/checkout').send({ productId: 'starter-kit' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(orders.startCheckout).toHaveBeenCalledTimes(3);
  });

  it('maps service errors to their HTTP status', async () => {
    const { app, orders } = setup();
    orders.startCheckout.mockRejectedValueOnce(new HttpError(400, 'unknown_product'));
    const res = await request(app).post('/api/checkout').send({ productId: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('unknown_product');
  });

  it('answers 400 for malformed JSON and 413 for large bodies', async () => {
    const { app } = setup();
    const bad = await request(app)
      .post('/api/checkout')
      .set('content-type', 'application/json')
      .send('{"a":');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('entity_parse_failed');
    const big = await request(app)
      .post('/api/checkout')
      .send({ productId: 'x'.repeat(20_000) });
    expect(big.status).toBe(413);
  });

  it('returns the order status for a checkout session, or 404', async () => {
    const { app, orders } = setup();
    expect((await request(app).get('/api/checkout/session/cs_test_1')).status).toBe(404);
    orders.statusBySession.mockResolvedValueOnce({
      orderId: ORDER,
      status: 'PAID',
      productId: 'starter-kit',
      amount: 4900,
      currency: 'usd',
    });
    const res = await request(app).get('/api/checkout/session/cs_test_1');
    expect(res.body.status).toBe('PAID');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('hides internal errors', async () => {
    const { app, orders } = setup();
    orders.startCheckout.mockRejectedValueOnce(
      new Error('connection string postgres://user:pw@db'),
    );
    const res = await request(app).post('/api/checkout').send({ productId: 'starter-kit' });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('postgres');
  });

  it('serves the storefront and 404s unknown paths', async () => {
    const { app } = setup();
    const home = await request(app).get('/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('Demo Store');
    expect((await request(app).get('/nope')).status).toBe(404);
  });
});

describe('admin', () => {
  it('requires Basic auth for the page and the API', async () => {
    const { app } = setup();
    const page = await request(app).get('/admin/');
    expect(page.status).toBe(401);
    expect(page.headers['www-authenticate']).toContain('Basic');
    expect((await request(app).get('/api/admin/orders')).status).toBe(401);
    expect(
      (await request(app).get('/api/admin/orders').set('authorization', auth('admin', 'wrong')))
        .status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/admin/orders')
          .set('authorization', auth('root', ADMIN.password))
      ).status,
    ).toBe(401);
    expect(
      (await request(app).get('/api/admin/orders').set('authorization', 'Bearer x')).status,
    ).toBe(401);
  });

  it('does not serve admin files from the public folder', async () => {
    expect((await request(setup().app).get('/admin.js')).status).toBe(404);
  });

  it('serves the admin page with valid credentials', async () => {
    const res = await request(setup().app).get('/admin/').set('authorization', auth());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Payments admin');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('lists orders and events with filters', async () => {
    const { app, orders } = setup();
    await request(app)
      .get('/api/admin/orders?status=PAID&limit=10')
      .set('authorization', auth())
      .expect(200);
    expect(orders.listOrders).toHaveBeenCalledWith({ status: 'PAID', limit: 10 });
    await request(app).get('/api/admin/events').set('authorization', auth()).expect(200);
    expect(orders.listEvents).toHaveBeenCalledWith({ status: '', limit: 50 });
    await request(app).get(`/api/admin/orders/${ORDER}`).set('authorization', auth()).expect(200);
  });

  it('refunds with the Idempotency-Key header; a replay answers 200', async () => {
    const { app, orders } = setup();
    const res = await request(app)
      .post(`/api/admin/orders/${ORDER}/refund`)
      .set('authorization', auth())
      .set('idempotency-key', 'key-12345')
      .send({ amount: 100 });
    expect(res.status).toBe(201);
    expect(orders.refund).toHaveBeenCalledWith(ORDER, 100, 'key-12345');

    orders.refund.mockResolvedValueOnce({
      refundId: 'r1',
      stripeRefundId: 're_1',
      amount: 100,
      status: 'succeeded',
      replayed: true,
    });
    const again = await request(app)
      .post(`/api/admin/orders/${ORDER}/refund`)
      .set('authorization', auth())
      .set('idempotency-key', 'key-12345')
      .send({ amount: 100 });
    expect(again.status).toBe(200);
  });

  it('cancels a subscription', async () => {
    const { app } = setup();
    const res = await request(app)
      .post(`/api/admin/orders/${ORDER}/cancel`)
      .set('authorization', auth())
      .send({});
    expect(res.status).toBe(202);
  });

  describe('CSRF protection', () => {
    it('blocks a POST from another origin', async () => {
      const { app, orders } = setup();
      const res = await request(app)
        .post(`/api/admin/orders/${ORDER}/refund`)
        .set('authorization', auth())
        .set('origin', 'https://evil.example')
        .send({});
      expect(res.status).toBe(403);
      expect(orders.refund).not.toHaveBeenCalled();
    });

    it('blocks a form-encoded POST (what a cross-site form would send)', async () => {
      const { app, orders } = setup();
      const res = await request(app)
        .post(`/api/admin/orders/${ORDER}/cancel`)
        .set('authorization', auth())
        .type('form')
        .send('a=1');
      expect(res.status).toBe(415);
      expect(orders.cancelSubscription).not.toHaveBeenCalled();
    });

    it('allows our own origin', async () => {
      const { app } = setup();
      const res = await request(app)
        .post(`/api/admin/orders/${ORDER}/cancel`)
        .set('authorization', auth())
        .set('origin', 'http://localhost:3000')
        .send({});
      expect(res.status).toBe(202);
    });
  });
});
