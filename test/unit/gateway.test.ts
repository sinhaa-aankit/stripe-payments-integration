import Stripe from 'stripe';
import { CATALOG } from '../../src/catalog';
import { loadConfig } from '../../src/config';
import { createStripeClient, StripeGateway, WebhookSignatureError } from '../../src/stripe/gateway';
import { TEST_WEBHOOK_SECRET } from '../helpers/fakes';

const ORDER = '0b7e3c55-7a41-4c1e-b7f4-5a0f9a2d6e31';
const [ONE_TIME, SUBSCRIPTION] = CATALOG as [(typeof CATALOG)[0], (typeof CATALOG)[0]];

// A real SDK instance: webhook verification runs the SDK's own code. API calls are mocked
// with jest.spyOn, so nothing goes over the network.
const stripe = new Stripe('sk_test_unit_tests_only');
const gateway = new StripeGateway(stripe, TEST_WEBHOOK_SECRET, 300);

afterEach(() => jest.restoreAllMocks());

describe('verifyWebhook', () => {
  const payload = JSON.stringify({
    id: 'evt_1',
    object: 'event',
    type: 'customer.created',
    data: { object: {} },
  });
  const header = (opts: { secret?: string; timestamp?: number; body?: string } = {}) =>
    stripe.webhooks.generateTestHeaderString({
      payload: opts.body ?? payload,
      secret: opts.secret ?? TEST_WEBHOOK_SECRET,
      timestamp: opts.timestamp,
    });

  it('returns the event for a valid signature', () => {
    expect(gateway.verifyWebhook(Buffer.from(payload), header()).id).toBe('evt_1');
  });

  it('rejects a missing header', () => {
    expect(() => gateway.verifyWebhook(Buffer.from(payload), undefined)).toThrow(
      'missing Stripe-Signature header',
    );
  });

  it('rejects a signature made with another secret', () => {
    expect(() =>
      gateway.verifyWebhook(Buffer.from(payload), header({ secret: 'whsec_other' })),
    ).toThrow(new WebhookSignatureError('signature does not match'));
  });

  it('rejects a body changed after signing (even by one byte)', () => {
    const tampered = payload.replace('customer.created', 'customer.createe');
    expect(() => gateway.verifyWebhook(Buffer.from(tampered), header())).toThrow(
      'signature does not match',
    );
  });

  it('rejects an old timestamp (replay)', () => {
    const old = Math.floor(Date.now() / 1000) - 301;
    expect(() => gateway.verifyWebhook(Buffer.from(payload), header({ timestamp: old }))).toThrow(
      'timestamp outside the tolerance window',
    );
  });
});

describe('createCheckoutSession', () => {
  const input = (product: (typeof CATALOG)[0]) => ({
    orderId: ORDER,
    product,
    successUrl: 'http://localhost:3000/success.html?session_id={CHECKOUT_SESSION_ID}',
    cancelUrl: 'http://localhost:3000/?canceled=1',
  });

  it('builds a payment-mode session from the server catalog, with an idempotency key', async () => {
    const create = jest.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({
      id: 'cs_test_1',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    } as never);

    await expect(
      gateway.createCheckoutSession({ ...input(ONE_TIME), customerEmail: 'a@example.com' }),
    ).resolves.toEqual({
      id: 'cs_test_1',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
    });
    const [params, options] = create.mock.calls[0]!;
    expect(params).toMatchObject({
      mode: 'payment',
      client_reference_id: ORDER,
      metadata: { orderId: ORDER },
      payment_intent_data: { metadata: { orderId: ORDER } },
      customer_email: 'a@example.com',
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 4900 } }],
    });
    expect(options).toEqual({ idempotencyKey: `checkout-${ORDER}` });
  });

  it('builds a subscription-mode session that copies the order id onto the subscription', async () => {
    const create = jest
      .spyOn(stripe.checkout.sessions, 'create')
      .mockResolvedValue({ id: 'cs_test_2', url: 'https://checkout.stripe.com/x' } as never);
    await gateway.createCheckoutSession(input(SUBSCRIPTION));
    const [params] = create.mock.calls[0]!;
    expect(params).toMatchObject({
      mode: 'subscription',
      subscription_data: { metadata: { orderId: ORDER } },
      line_items: [{ price_data: { unit_amount: 1900, recurring: { interval: 'month' } } }],
    });
    expect(params).not.toHaveProperty('payment_intent_data');
    expect(params).not.toHaveProperty('customer_email');
  });

  it('fails if Stripe returns no URL', async () => {
    jest
      .spyOn(stripe.checkout.sessions, 'create')
      .mockResolvedValue({ id: 'cs_test_3', url: null } as never);
    await expect(gateway.createCheckoutSession(input(ONE_TIME))).rejects.toThrow('without a URL');
  });
});

describe('refunds and cancellation', () => {
  it('creates a refund with the given idempotency key', async () => {
    const create = jest
      .spyOn(stripe.refunds, 'create')
      .mockResolvedValue({ id: 're_1', status: 'succeeded', amount: 1000 } as never);
    await expect(
      gateway.createRefund({
        orderId: ORDER,
        paymentIntentId: 'pi_1',
        amount: 1000,
        idempotencyKey: 'refund-k1',
      }),
    ).resolves.toEqual({ id: 're_1', status: 'succeeded', amount: 1000 });
    expect(create).toHaveBeenCalledWith(
      { payment_intent: 'pi_1', amount: 1000, metadata: { orderId: ORDER } },
      { idempotencyKey: 'refund-k1' },
    );
  });

  it('reports a pending refund when Stripe has no status yet', async () => {
    jest
      .spyOn(stripe.refunds, 'create')
      .mockResolvedValue({ id: 're_2', status: null, amount: 5 } as never);
    await expect(
      gateway.createRefund({
        orderId: ORDER,
        paymentIntentId: 'pi_1',
        amount: 5,
        idempotencyKey: 'k',
      }),
    ).resolves.toMatchObject({ status: 'pending' });
  });

  it('cancels a subscription with an idempotency key', async () => {
    const cancel = jest
      .spyOn(stripe.subscriptions, 'cancel')
      .mockResolvedValue({ status: 'canceled' } as never);
    await expect(gateway.cancelSubscription('sub_1', 'cancel-1')).resolves.toEqual({
      status: 'canceled',
    });
    expect(cancel).toHaveBeenCalledWith('sub_1', {}, { idempotencyKey: 'cancel-1' });
  });
});

describe('fetchRemoteState', () => {
  const notFound = () =>
    new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      message: 'No such object',
      statusCode: 404,
    } as never);

  it('reads a one-time order from its session, payment intent and charge', async () => {
    const retrieve = jest.spyOn(stripe.checkout.sessions, 'retrieve').mockResolvedValue({
      status: 'complete',
      payment_status: 'paid',
      amount_total: 4900,
      currency: 'usd',
      payment_intent: { id: 'pi_1', latest_charge: { id: 'ch_1', amount_refunded: 1000 } },
    } as never);
    await expect(
      gateway.fetchRemoteState({
        kind: 'ONE_TIME',
        checkoutSessionId: 'cs_1',
        subscriptionId: null,
      }),
    ).resolves.toEqual({
      found: true,
      sessionStatus: 'complete',
      paymentStatus: 'paid',
      amountTotal: 4900,
      currency: 'usd',
      amountRefunded: 1000,
    });
    expect(retrieve).toHaveBeenCalledWith('cs_1', { expand: ['payment_intent.latest_charge'] });
  });

  it('reads a subscription order from the subscription', async () => {
    jest.spyOn(stripe.subscriptions, 'retrieve').mockResolvedValue({
      status: 'past_due',
      currency: 'usd',
      items: { data: [{ price: { unit_amount: 1900 } }] },
    } as never);
    await expect(
      gateway.fetchRemoteState({
        kind: 'SUBSCRIPTION',
        checkoutSessionId: 'cs_1',
        subscriptionId: 'sub_1',
      }),
    ).resolves.toEqual({
      found: true,
      subscriptionStatus: 'past_due',
      amountTotal: 1900,
      currency: 'usd',
    });
  });

  it('returns found: false for a 404 and rethrows other errors', async () => {
    jest.spyOn(stripe.checkout.sessions, 'retrieve').mockRejectedValueOnce(notFound());
    await expect(
      gateway.fetchRemoteState({
        kind: 'ONE_TIME',
        checkoutSessionId: 'cs_x',
        subscriptionId: null,
      }),
    ).resolves.toEqual({ found: false });

    jest.spyOn(stripe.subscriptions, 'retrieve').mockRejectedValueOnce(notFound());
    await expect(
      gateway.fetchRemoteState({
        kind: 'SUBSCRIPTION',
        checkoutSessionId: null,
        subscriptionId: 'sub_x',
      }),
    ).resolves.toEqual({ found: false });

    jest
      .spyOn(stripe.checkout.sessions, 'retrieve')
      .mockRejectedValueOnce(new Error('network down'));
    await expect(
      gateway.fetchRemoteState({
        kind: 'ONE_TIME',
        checkoutSessionId: 'cs_y',
        subscriptionId: null,
      }),
    ).rejects.toThrow('network down');
  });

  it('returns found: false when the order has no Stripe ids', async () => {
    await expect(
      gateway.fetchRemoteState({ kind: 'ONE_TIME', checkoutSessionId: null, subscriptionId: null }),
    ).resolves.toEqual({ found: false });
  });
});

describe('listCheckoutSessions', () => {
  it('pages through sessions created since a date', async () => {
    const list = jest.spyOn(stripe.checkout.sessions, 'list').mockReturnValue(
      (async function* () {
        yield {
          id: 'cs_1',
          metadata: { orderId: ORDER },
          client_reference_id: null,
          status: 'complete',
          created: 1798012800,
        };
        yield {
          id: 'cs_2',
          metadata: {},
          client_reference_id: null,
          status: 'open',
          created: 1798012900,
        };
      })() as never,
    );
    const out = [];
    for await (const s of gateway.listCheckoutSessions(new Date(1798000000 * 1000))) out.push(s);
    expect(out).toEqual([
      { id: 'cs_1', orderId: ORDER, status: 'complete', created: new Date(1798012800 * 1000) },
      { id: 'cs_2', orderId: null, status: 'open', created: new Date(1798012900 * 1000) },
    ]);
    expect(list).toHaveBeenCalledWith({ created: { gte: 1798000000 }, limit: 100 });
  });
});

describe('createStripeClient', () => {
  const base = {
    DATABASE_URL: 'postgresql://x',
    STRIPE_SECRET_KEY: 'sk_test_abc123',
    STRIPE_WEBHOOK_SECRET: 'whsec_abc',
    ADMIN_PASSWORD: 'a-long-enough-password',
  };
  it('builds a client for api.stripe.com or for a configured test host', () => {
    expect(typeof createStripeClient(loadConfig(base)).checkout.sessions.create).toBe('function');
    const local = createStripeClient(
      loadConfig({
        ...base,
        STRIPE_API_HOST: 'fake-stripe',
        STRIPE_API_PORT: '12111',
        STRIPE_API_PROTOCOL: 'http',
      }),
    );
    expect(typeof local.refunds.create).toBe('function');
  });
});
