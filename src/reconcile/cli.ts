import { PrismaClient } from '@prisma/client';
import { loadConfig } from '../config';
import { createStripeClient, StripeGateway } from '../stripe/gateway';
import { formatReport } from './compare';
import { reconcile } from './run';

/**
 * Usage: npm run reconcile -- [--days 30] [--json]
 * Exit code 0 = everything matches, 1 = mismatches or errors (so it can run from cron/CI).
 */
async function main() {
  const args = process.argv.slice(2);
  const daysArg = args.indexOf('--days');
  const days = daysArg >= 0 ? Number(args[daysArg + 1]) : 30;
  if (!Number.isFinite(days) || days <= 0 || days > 365)
    throw new Error('--days must be between 1 and 365');
  const json = args.includes('--json');

  const config = loadConfig();
  const prisma = new PrismaClient();
  const gateway = new StripeGateway(
    createStripeClient(config),
    config.STRIPE_WEBHOOK_SECRET,
    config.WEBHOOK_TOLERANCE_SECONDS,
  );
  try {
    const since = new Date(Date.now() - days * 86_400_000);
    const report = await reconcile(
      {
        gateway,
        loadOrders: (from) =>
          prisma.order.findMany({
            where: { createdAt: { gte: from } },
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              kind: true,
              status: true,
              amount: true,
              currency: true,
              amountRefunded: true,
              checkoutSessionId: true,
              subscriptionId: true,
              createdAt: true,
            },
          }),
      },
      since,
    );
    process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
    process.exitCode = report.mismatches.length || report.errors.length ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
});
