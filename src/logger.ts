import pino, { type Logger } from 'pino';

export type { Logger };

/**
 * Anything that can carry a credential is redacted, wherever it appears in a log object.
 * Webhook payloads are never logged whole: handlers log the event id and type only.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["stripe-signature"]',
  'headers.authorization',
  'headers["stripe-signature"]',
  '*.apiKey',
  '*.secretKey',
  '*.webhookSecret',
  '*.password',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'ADMIN_PASSWORD',
];

const KEY_IN_TEXT = /\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]{6,}|\bwhsec_[A-Za-z0-9+/=_-]{6,}/g;

/** Last line of defence for free text (e.g. an error message that echoes a key). */
export function scrubSecrets(text: string): string {
  return text.replace(
    KEY_IN_TEXT,
    (match) => `${match.split('_').slice(0, -1).join('_')}_[redacted]`,
  );
}

export function createLogger(level = 'info', destination?: pino.DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'payments' },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      hooks: {
        logMethod(args, method) {
          const scrubbed = args.map((a) => (typeof a === 'string' ? scrubSecrets(a) : a));
          method.apply(this, scrubbed as Parameters<typeof method>);
        },
      },
      serializers: {
        err: (err: Error) => {
          const s = pino.stdSerializers.err(err);
          return {
            ...s,
            message: scrubSecrets(s.message),
            stack: s.stack && scrubSecrets(s.stack),
          };
        },
      },
    },
    destination,
  );
}
