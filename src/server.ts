import { PrismaClient } from '@prisma/client';
import { loadConfig, maskSecret } from './config';
import { createApp } from './http/app';
import { createLogger } from './logger';
import { OrderService } from './services/orders';
import { createStripeClient, StripeGateway } from './stripe/gateway';
import { WebhookProcessor } from './webhooks/processor';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const prisma = new PrismaClient();
  await prisma.$connect();

  const gateway = new StripeGateway(
    createStripeClient(config),
    config.STRIPE_WEBHOOK_SECRET,
    config.WEBHOOK_TOLERANCE_SECONDS,
  );
  const app = createApp({
    orders: new OrderService(prisma, gateway, config.PUBLIC_URL, logger),
    webhooks: new WebhookProcessor(prisma, logger),
    gateway,
    logger,
    publicUrl: config.PUBLIC_URL,
    admin: { user: config.ADMIN_USER, password: config.ADMIN_PASSWORD },
    health: async () => {
      await prisma.$queryRaw`SELECT 1`;
      return true;
    },
  });

  const server = app.listen(config.PORT, () => {
    logger.info(
      {
        port: config.PORT,
        publicUrl: config.PUBLIC_URL,
        stripeKey: maskSecret(config.STRIPE_SECRET_KEY),
        stripeHost: config.STRIPE_API_HOST ?? 'api.stripe.com',
      },
      'payments service listening',
    );
  });

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    server.close(() => {
      prisma.$disconnect().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  // Config errors list variable names only, never values.
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
