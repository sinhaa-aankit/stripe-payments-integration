import { findProduct, formatAmount } from '../../src/catalog';
import { loadConfig, maskSecret } from '../../src/config';
import { scrubSecrets } from '../../src/logger';
import { parseBasicAuth, safeEqual } from '../../src/http/adminAuth';
import { capturingLogger } from '../helpers/fakes';

const base = {
  DATABASE_URL: 'postgresql://localhost/payments',
  STRIPE_SECRET_KEY: 'sk_test_51AbCdEfGh',
  STRIPE_WEBHOOK_SECRET: 'whsec_abc123',
  ADMIN_PASSWORD: 'long-enough-password',
};

describe('loadConfig', () => {
  it('accepts test keys and applies defaults', () => {
    const config = loadConfig(base);
    expect(config.PORT).toBe(3000);
    expect(config.WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    expect(
      loadConfig({ ...base, STRIPE_SECRET_KEY: 'rk_test_restricted1' }).STRIPE_SECRET_KEY,
    ).toMatch(/^rk_test_/);
  });

  it('refuses live keys: test mode only', () => {
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_live_51AbCdEfGh' })).toThrow(
      /live keys are refused/,
    );
  });

  it('refuses anything that is not a secret test key', () => {
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: 'pk_test_publishable' })).toThrow(
      /STRIPE_SECRET_KEY/,
    );
    expect(() => loadConfig({ ...base, STRIPE_WEBHOOK_SECRET: 'not-a-secret' })).toThrow(
      /STRIPE_WEBHOOK_SECRET/,
    );
    expect(() => loadConfig({ ...base, ADMIN_PASSWORD: 'short' })).toThrow(/ADMIN_PASSWORD/);
  });

  it('names the bad variable but never prints its value', () => {
    try {
      loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_live_TOPSECRETVALUE' });
      throw new Error('expected to throw');
    } catch (err) {
      expect((err as Error).message).toContain('STRIPE_SECRET_KEY');
      expect((err as Error).message).not.toContain('TOPSECRETVALUE');
    }
  });

  it('masks secrets for logs', () => {
    expect(maskSecret('sk_test_51AbCdEfGhIjKl')).toBe('sk_test_…IjKl');
    expect(maskSecret('whsec_ab')).toBe('whsec_…');
  });
});

describe('logger', () => {
  it('redacts credentials wherever they appear', () => {
    const { logger, lines } = capturingLogger();
    logger.info(
      { req: { headers: { authorization: 'Basic abc', 'stripe-signature': 't=1,v1=ff' } } },
      'request',
    );
    logger.info(
      { config: { secretKey: 'sk_test_SECRETSECRET', webhookSecret: 'whsec_SECRETSECRET' } },
      'config',
    );
    const text = lines.join('');
    expect(text).not.toContain('Basic abc');
    expect(text).not.toContain('v1=ff');
    expect(text).not.toContain('SECRETSECRET');
    expect(text).toContain('[redacted]');
  });

  it('scrubs keys out of free text and error messages', () => {
    const { logger, lines } = capturingLogger();
    logger.error(
      { err: new Error('Invalid API Key provided: sk_test_abcdefghijkl') },
      'failed with sk_live_zzzzzzzzzz',
    );
    const text = lines.join('');
    expect(text).not.toContain('abcdefghijkl');
    expect(text).not.toContain('zzzzzzzzzz');
    expect(text).toContain('sk_test_[redacted]');
  });

  it('leaves ordinary text alone', () => {
    expect(scrubSecrets('order paid: pi_123, whsec')).toBe('order paid: pi_123, whsec');
  });
});

describe('catalog and auth helpers', () => {
  it('finds products by id only', () => {
    expect(findProduct('starter-kit')?.amount).toBe(4900);
    expect(findProduct('nope')).toBeUndefined();
    expect(findProduct({ id: 'starter-kit' })).toBeUndefined();
    expect(formatAmount(4900, 'usd')).toBe('$49.00');
  });

  it('parses Basic auth and compares in constant time', () => {
    expect(parseBasicAuth(`Basic ${Buffer.from('a:b:c').toString('base64')}`)).toEqual({
      user: 'a',
      password: 'b:c',
    });
    expect(parseBasicAuth(`Basic ${Buffer.from('nocolon').toString('base64')}`)).toBeNull();
    expect(parseBasicAuth(undefined)).toBeNull();
    expect(safeEqual('same', 'same')).toBe(true);
    expect(safeEqual('same', 'different-length')).toBe(false);
  });
});
