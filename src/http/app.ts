import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Logger } from '../logger';
import { HttpError, type OrderApi } from '../services/orders';
import { WebhookSignatureError, type PaymentsGateway } from '../stripe/gateway';
import { RetryLaterError, type WebhookHandler } from '../webhooks/processor';
import { basicAuth, sameOriginJson } from './adminAuth';
import { rateLimit } from './rateLimit';

export interface AppDeps {
  orders: OrderApi;
  webhooks: WebhookHandler;
  gateway: Pick<PaymentsGateway, 'verifyWebhook'>;
  logger: Logger;
  publicUrl: string;
  admin: { user: string; password: string };
  health: () => Promise<boolean>;
  /** Checkouts per client IP per minute (default 10). */
  checkoutRateLimit?: number;
}

const ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const ADMIN_DIR = path.join(ROOT, 'admin');

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
}

const asyncRoute =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

export function createApp(deps: AppDeps): express.Express {
  const { orders, logger } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(securityHeaders);

  app.get('/health', async (_req, res) => {
    const ok = await deps.health().catch(() => false);
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable' });
  });

  /**
   * Stripe signs the exact bytes it sends, so this route reads the raw body and must be
   * registered before any JSON parser. 2xx = handled (or duplicate), 400 = bad signature
   * (Stripe will not fix that by retrying), 500 = try again later.
   */
  app.post(
    '/webhooks/stripe',
    express.raw({ type: 'application/json', limit: '1mb' }),
    asyncRoute(async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      let event;
      try {
        event = deps.gateway.verifyWebhook(rawBody, req.get('stripe-signature'));
      } catch (err) {
        const reason = err instanceof WebhookSignatureError ? err.message : 'invalid payload';
        logger.warn({ reason }, 'webhook rejected');
        res.status(400).json({ error: 'invalid_signature', reason });
        return;
      }
      try {
        const outcome = await deps.webhooks.handle(event);
        res.status(200).json({ received: true, result: outcome.result });
      } catch (err) {
        if (err instanceof RetryLaterError) {
          logger.warn({ eventId: event.id, eventType: event.type }, err.message);
          res.status(500).json({ error: 'retry_later' });
          return;
        }
        logger.error(
          { err, eventId: event.id, eventType: event.type },
          'webhook processing failed',
        );
        res.status(500).json({ error: 'processing_failed' });
      }
    }),
  );

  app.use('/api', express.json({ limit: '10kb' }));

  app.get('/api/products', (_req, res) => {
    res.json({ products: orders.products() });
  });

  // Each checkout creates an order and a Stripe session, so it is rate limited per client.
  app.post(
    '/api/checkout',
    rateLimit({ windowMs: 60_000, max: deps.checkoutRateLimit ?? 10 }),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { productId?: unknown; email?: unknown };
      const result = await orders.startCheckout(body.productId, body.email);
      res.status(201).json(result);
    }),
  );

  app.get(
    '/api/checkout/session/:sessionId',
    asyncRoute(async (req, res) => {
      const status = await orders.statusBySession(String(req.params.sessionId));
      if (!status) throw new HttpError(404, 'order_not_found');
      res.setHeader('Cache-Control', 'no-store');
      res.json(status);
    }),
  );

  // ---- Admin (HTTP Basic auth + CSRF guard) ----
  const adminAuth = basicAuth(deps.admin.user, deps.admin.password);
  app.use(['/admin', '/api/admin'], adminAuth, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api/admin', sameOriginJson(deps.publicUrl));
  app.use('/admin', express.static(ADMIN_DIR, { index: 'index.html' }));

  app.get(
    '/api/admin/orders',
    asyncRoute(async (req, res) => {
      const limit = Number(req.query.limit ?? 50);
      res.json({
        orders: await orders.listOrders({ status: String(req.query.status ?? ''), limit }),
      });
    }),
  );
  app.get(
    '/api/admin/orders/:id',
    asyncRoute(async (req, res) => {
      res.json(await orders.getOrder(String(req.params.id)));
    }),
  );
  app.get(
    '/api/admin/events',
    asyncRoute(async (req, res) => {
      const limit = Number(req.query.limit ?? 50);
      res.json({
        events: await orders.listEvents({ status: String(req.query.status ?? ''), limit }),
      });
    }),
  );
  app.post(
    '/api/admin/orders/:id/refund',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { amount?: unknown };
      const result = await orders.refund(
        String(req.params.id),
        body.amount,
        req.get('idempotency-key'),
      );
      res.status(result.replayed ? 200 : 201).json(result);
    }),
  );
  app.post(
    '/api/admin/orders/:id/cancel',
    asyncRoute(async (req, res) => {
      res.status(202).json(await orders.cancelSubscription(String(req.params.id)));
    }),
  );

  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // body-parser: malformed JSON, payload too large, unsupported charset...
      const type = (err as { type?: unknown }).type;
      res
        .status(status)
        .json({ error: typeof type === 'string' ? type.replace(/\W/g, '_') : 'bad_request' });
      return;
    }
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
