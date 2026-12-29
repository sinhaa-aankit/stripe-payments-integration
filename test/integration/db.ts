import { PrismaClient } from '@prisma/client';

if (!process.env.DATABASE_URL) {
  throw new Error(
    'Integration tests need PostgreSQL: set DATABASE_URL and run `npx prisma migrate deploy` first ' +
      '(CI does this with a postgres service container). Unit tests: npm run test:unit',
  );
}

export const prisma = new PrismaClient();

export async function resetDb(): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE webhook_events, order_transitions, refunds, orders RESTART IDENTITY CASCADE',
  );
}

export async function createOrder(
  overrides: Partial<{
    kind: 'ONE_TIME' | 'SUBSCRIPTION';
    status: 'PENDING' | 'PAID' | 'PAST_DUE' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'CANCELED';
    amount: number;
    paymentIntentId: string | null;
    subscriptionId: string | null;
    checkoutSessionId: string | null;
    amountRefunded: number;
  }> = {},
) {
  const kind = overrides.kind ?? 'ONE_TIME';
  return prisma.order.create({
    data: {
      kind,
      productId: kind === 'ONE_TIME' ? 'starter-kit' : 'team-plan',
      amount: overrides.amount ?? (kind === 'ONE_TIME' ? 4900 : 1900),
      currency: 'usd',
      status: overrides.status ?? 'PENDING',
      paymentIntentId: overrides.paymentIntentId ?? null,
      subscriptionId: overrides.subscriptionId ?? null,
      checkoutSessionId: overrides.checkoutSessionId ?? null,
      amountRefunded: overrides.amountRefunded ?? 0,
    },
  });
}

/** Every transition must start where the previous one ended: proof that no update was lost. */
export async function transitionChain(orderId: string): Promise<string[]> {
  const rows = await prisma.orderTransition.findMany({
    where: { orderId },
    orderBy: { id: 'asc' },
  });
  let current = 'PENDING';
  for (const t of rows) {
    if (t.fromStatus !== current)
      throw new Error(`broken chain: ${current} then ${t.fromStatus} → ${t.toStatus}`);
    current = t.toStatus;
  }
  return rows.map((t) => t.toStatus);
}
