import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/** Constant-time comparison that does not leak the length of the expected value. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function parseBasicAuth(
  header: string | undefined,
): { user: string; password: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 0) return null;
  return { user: decoded.slice(0, sep), password: decoded.slice(sep + 1) };
}

/** HTTP Basic auth for the admin page and API. Use HTTPS in front of it outside localhost. */
export function basicAuth(user: string, password: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const creds = parseBasicAuth(req.get('authorization'));
    // Evaluate both comparisons every time, so timing does not reveal which part was wrong.
    const userOk = safeEqual(creds?.user ?? '', user);
    const passOk = safeEqual(creds?.password ?? '', password);
    if (!creds || !userOk || !passOk) {
      res.setHeader('WWW-Authenticate', 'Basic realm="payments-admin", charset="UTF-8"');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}

/**
 * Browsers re-send Basic credentials automatically, so admin actions need CSRF protection.
 * State-changing admin requests must be JSON (a cross-site form cannot send that without a
 * CORS preflight, which we never approve) and must come from our own origin.
 */
export function sameOriginJson(publicUrl: string) {
  const allowed = new URL(publicUrl).origin;
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.get('origin');
    const host = req.get('host');
    const sameHost =
      origin !== undefined && host !== undefined && origin.replace(/^https?:\/\//, '') === host;
    if (origin !== undefined && origin !== allowed && !sameHost) {
      res.status(403).json({ error: 'cross_origin_request' });
      return;
    }
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'json_required' });
      return;
    }
    next();
  };
}
