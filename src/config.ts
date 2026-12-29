import { z } from 'zod';

/**
 * Test mode only: a live key is refused at startup, so this service can never move real money.
 * Restricted keys (rk_test_) are accepted too and are the better choice outside a demo.
 */
export const TEST_KEY_PATTERN = /^(sk|rk)_test_[A-Za-z0-9]+$/;
export const WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=_-]+$/;

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_URL: z.string().url().default('http://localhost:3000'),
  DATABASE_URL: z.string().min(1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  STRIPE_SECRET_KEY: z
    .string()
    .refine(
      (v) => !v.includes('_live_'),
      'live keys are refused: this project runs in test mode only',
    )
    .refine(
      (v) => TEST_KEY_PATTERN.test(v),
      'must be a Stripe test key (sk_test_... or rk_test_...)',
    ),
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .regex(WEBHOOK_SECRET_PATTERN, 'must be a webhook signing secret (whsec_...)'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(600).default(300),
  /** Only for pointing the SDK at a local test double (CI demo); unset means api.stripe.com. */
  STRIPE_API_HOST: z.string().optional(),
  STRIPE_API_PORT: z.coerce.number().int().optional(),
  STRIPE_API_PROTOCOL: z.enum(['http', 'https']).optional(),

  ADMIN_USER: z.string().min(1).default('admin'),
  ADMIN_PASSWORD: z.string().min(12, 'ADMIN_PASSWORD must be at least 12 characters'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Report which variables are wrong, never their values.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  return parsed.data;
}

/** For logs: shows which key is in use without revealing it. */
export function maskSecret(value: string): string {
  const prefix = /^[a-z]+_(test_)?/.exec(value)?.[0] ?? '';
  return `${prefix}…${value.length > prefix.length + 4 ? value.slice(-4) : ''}`;
}
