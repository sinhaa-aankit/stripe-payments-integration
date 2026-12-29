import {
  compareOrder,
  expectedStatus,
  formatReport,
  type LocalOrder,
} from '../../src/reconcile/compare';
import { reconcile } from '../../src/reconcile/run';
import { mockGateway } from '../helpers/fakes';

const local = (overrides: Partial<LocalOrder> = {}): LocalOrder => ({
  id: 'order-1',
  kind: 'ONE_TIME',
  status: 'PAID',
  amount: 4900,
  currency: 'usd',
  amountRefunded: 0,
  checkoutSessionId: 'cs_1',
  subscriptionId: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  ...overrides,
});

describe('expectedStatus', () => {
  it.each([
    [{ sessionStatus: 'open' }, 'PENDING'],
    [{ sessionStatus: 'expired' }, 'CANCELED'],
    [{ sessionStatus: 'complete', paymentStatus: 'unpaid' }, 'PENDING'],
    [
      { sessionStatus: 'complete', paymentStatus: 'paid', amountTotal: 4900, amountRefunded: 0 },
      'PAID',
    ],
    [
      { sessionStatus: 'complete', paymentStatus: 'paid', amountTotal: 4900, amountRefunded: 100 },
      'PARTIALLY_REFUNDED',
    ],
    [
      { sessionStatus: 'complete', paymentStatus: 'paid', amountTotal: 4900, amountRefunded: 4900 },
      'REFUNDED',
    ],
    [{ sessionStatus: null }, null],
  ])('one-time %p → %s', (remote, expected) => {
    expect(expectedStatus('ONE_TIME', { found: true, ...remote })).toBe(expected);
  });

  it.each([
    ['active', 'PAID'],
    ['trialing', 'PAID'],
    ['past_due', 'PAST_DUE'],
    ['unpaid', 'PAST_DUE'],
    ['canceled', 'CANCELED'],
    ['incomplete_expired', 'CANCELED'],
    ['incomplete', 'PENDING'],
    ['paused', null],
  ])('subscription %s → %s', (subscriptionStatus, expected) => {
    expect(expectedStatus('SUBSCRIPTION', { found: true, subscriptionStatus })).toBe(expected);
  });

  it('uses the session for a subscription order without a subscription yet', () => {
    expect(
      expectedStatus('SUBSCRIPTION', {
        found: true,
        sessionStatus: 'complete',
        paymentStatus: 'paid',
      }),
    ).toBe('PAID');
  });
});

describe('compareOrder', () => {
  const paid = {
    found: true,
    sessionStatus: 'complete',
    paymentStatus: 'paid',
    amountTotal: 4900,
    currency: 'usd',
    amountRefunded: 0,
  };

  it('finds nothing when both sides agree', () => {
    expect(compareOrder(local(), paid)).toEqual([]);
  });

  it('reports a refund made in the dashboard whose webhook never arrived', () => {
    expect(compareOrder(local(), { ...paid, amountRefunded: 500 })).toEqual([
      { orderId: 'order-1', kind: 'status', local: 'PAID', stripe: 'PARTIALLY_REFUNDED' },
      { orderId: 'order-1', kind: 'refunded_amount', local: '0', stripe: '500' },
    ]);
  });

  it('reports amount and currency differences', () => {
    const kinds = compareOrder(local(), { ...paid, amountTotal: 100, currency: 'EUR' }).map(
      (m) => m.kind,
    );
    expect(kinds).toEqual(['amount', 'currency']);
  });

  it('reports orders Stripe does not know', () => {
    expect(compareOrder(local(), { found: false })).toEqual([
      { orderId: 'order-1', kind: 'missing_in_stripe', local: 'PAID', stripe: 'not found' },
    ]);
  });

  it('accepts a canceled order that never got a session, but not a pending one', () => {
    expect(
      compareOrder(local({ checkoutSessionId: null, status: 'CANCELED' }), { found: false }),
    ).toEqual([]);
    expect(
      compareOrder(local({ checkoutSessionId: null, status: 'PENDING' }), { found: false })[0]
        ?.kind,
    ).toBe('no_checkout_session');
  });
});

describe('reconcile', () => {
  it('checks every order, finds sessions missing locally and reports errors without stopping', async () => {
    const gateway = mockGateway();
    gateway.fetchRemoteState.mockImplementation(async (o) => {
      if (o.checkoutSessionId === 'cs_err')
        throw new Error('Stripe timeout for sk_test_abcdefghijkl');
      return {
        found: true,
        sessionStatus: 'complete',
        paymentStatus: 'paid',
        amountTotal: 4900,
        currency: 'usd',
        amountRefunded: 0,
      };
    });
    gateway.listCheckoutSessions.mockImplementation(async function* () {
      yield { id: 'cs_1', orderId: 'order-1', status: 'complete', created: new Date() };
      yield { id: 'cs_orphan', orderId: 'order-9', status: 'complete', created: new Date() };
      yield { id: 'cs_other_app', orderId: null, status: 'complete', created: new Date() };
    });
    const orders = [
      local(),
      local({ id: 'order-2', checkoutSessionId: 'cs_2', status: 'PENDING' }),
      local({ id: 'order-3', checkoutSessionId: 'cs_err' }),
      local({ id: 'order-4', checkoutSessionId: null, status: 'CANCELED' }),
    ];
    const since = new Date('2026-11-01T00:00:00Z');
    const report = await reconcile(
      { gateway, loadOrders: async () => orders, concurrency: 2 },
      since,
    );

    expect(report.checked).toBe(4);
    expect(report.mismatches).toEqual([
      { orderId: 'order-2', kind: 'status', local: 'PENDING', stripe: 'PAID' },
      {
        orderId: 'order-9',
        kind: 'missing_locally',
        local: 'not found',
        stripe: 'cs_orphan (complete)',
      },
    ]);
    expect(report.errors).toEqual([
      { orderId: 'order-3', error: 'Stripe timeout for sk_test_[redacted]' },
    ]);
    expect(gateway.fetchRemoteState).toHaveBeenCalledTimes(3); // order-4 has nothing to look up

    const text = formatReport(report);
    expect(text).toContain('Orders checked: 4   Mismatches: 2   Errors: 1');
    expect(text).toMatch(/order-2\s+status\s+PENDING\s+PAID/);
  });

  it('says so when everything matches', async () => {
    const report = await reconcile(
      { gateway: mockGateway(), loadOrders: async () => [] },
      new Date(0),
    );
    expect(formatReport(report)).toContain('All orders match Stripe.');
  });
});
