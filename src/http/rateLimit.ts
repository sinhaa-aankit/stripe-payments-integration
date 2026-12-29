import type { NextFunction, Request, Response } from 'express';

/**
 * Fixed-window limiter keyed by client IP, kept in memory. Enough for one instance; with
 * several instances behind a load balancer, use a shared store (Redis) or the gateway's limiter.
 */
export function rateLimit(opts: { windowMs: number; max: number; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const t = now();
    if (hits.size > 10_000) {
      for (const [key, entry] of hits) if (entry.resetAt <= t) hits.delete(key);
    }
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + opts.windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - t) / 1000)));
      res.status(429).json({ error: 'too_many_requests' });
      return;
    }
    next();
  };
}
