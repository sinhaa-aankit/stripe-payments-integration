import { Writable } from 'node:stream';
import { createLogger } from '../../src/logger';
import type { PaymentsGateway, RemoteSessionSummary } from '../../src/stripe/gateway';

export const TEST_WEBHOOK_SECRET = 'whsec_test_only_not_a_real_secret_0123456789';

export const silentLogger = createLogger('silent');

/** A logger that keeps every line, to assert on what gets logged. */
export function capturingLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { logger: createLogger('debug', stream), lines };
}

/** The Stripe gateway, mocked: tests never reach the network. */
export function mockGateway(): jest.Mocked<PaymentsGateway> {
  return {
    createCheckoutSession: jest.fn(async (input) => ({
      id: `cs_test_${input.orderId.replace(/-/g, '')}`,
      url: `https://checkout.stripe.test/c/pay/${input.orderId}`,
    })),
    createRefund: jest.fn(async (input) => ({
      id: `re_test_${input.idempotencyKey}`,
      status: 'succeeded',
      amount: input.amount,
    })),
    cancelSubscription: jest.fn(async (_subscriptionId: string, _key: string) => ({
      status: 'canceled',
    })),
    verifyWebhook: jest.fn(),
    fetchRemoteState: jest.fn(),
    listCheckoutSessions: jest.fn(async function* (
      _since: Date,
    ): AsyncGenerator<RemoteSessionSummary> {
      /* none */
    }),
  };
}
