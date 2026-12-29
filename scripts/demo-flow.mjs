// End-to-end run against the Docker Compose stack + the fake Stripe (CI) — see docker-compose.demo.yml.
// Drives real HTTP requests through every path and asserts the final state of each order.
// Writes demo-output/summary.md and demo-output/state.json; exits 1 if any check fails.
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';

const APP = process.env.APP_URL ?? 'http://localhost:3000';
const FAKE = process.env.FAKE_STRIPE_URL ?? 'http://localhost:12111';
const AUTH =
  'Basic ' +
  Buffer.from(`${process.env.ADMIN_USER ?? 'admin'}:${process.env.ADMIN_PASSWORD}`).toString(
    'base64',
  );
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, { body, headers = {}, admin = false } = {}) {
  const res = await fetch(url, {
    method,
    redirect: 'manual',
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(admin ? { authorization: AUTH } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, headers: res.headers };
}

const getOrder = async (id) =>
  (await call('GET', `${APP}/api/admin/orders/${id}`, { admin: true })).json;

async function waitForStatus(orderId, wanted, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let order;
  while (Date.now() < deadline) {
    order = await getOrder(orderId);
    if (order?.status === wanted) return order;
    await sleep(250);
  }
  return order;
}

async function checkout(productId, email) {
  const { status, json } = await call('POST', `${APP}/api/checkout`, {
    body: { productId, email },
  });
  if (status !== 201) throw new Error(`checkout failed: ${status} ${JSON.stringify(json)}`);
  return { orderId: json.orderId, sessionId: new URL(json.url).pathname.split('/').pop() };
}

const pay = (sessionId) => call('POST', `${FAKE}/pay/${sessionId}`);

async function main() {
  check('health endpoint', (await call('GET', `${APP}/health`)).status === 200);

  // 1. One-time purchase, paid.
  const a = await checkout('starter-kit', 'ada@example.com');
  const payRes = await pay(a.sessionId);
  check(
    'checkout redirects to the success page',
    payRes.status === 303 && payRes.headers.get('location')?.includes(a.sessionId),
  );
  let order = await waitForStatus(a.orderId, 'PAID');
  check('one-time order becomes PAID from the webhook', order?.status === 'PAID', order?.status);
  const status = await call('GET', `${APP}/api/checkout/session/${a.sessionId}`);
  check('success page API reports PAID', status.json?.status === 'PAID');

  // 2. Partial refund, the same request retried, then the rest.
  const b = await checkout('starter-kit', 'grace@example.com');
  await pay(b.sessionId);
  await waitForStatus(b.orderId, 'PAID');
  const key = `demo-refund-${Date.now()}`;
  const r1 = await call('POST', `${APP}/api/admin/orders/${b.orderId}/refund`, {
    admin: true,
    body: { amount: 1000 },
    headers: { 'idempotency-key': key },
  });
  const r2 = await call('POST', `${APP}/api/admin/orders/${b.orderId}/refund`, {
    admin: true,
    body: { amount: 1000 },
    headers: { 'idempotency-key': key },
  });
  check('refund created (201)', r1.status === 201, r1.status);
  check(
    'same Idempotency-Key replays the same refund',
    r2.status === 200 && r2.json?.replayed && r2.json?.stripeRefundId === r1.json?.stripeRefundId,
  );
  order = await waitForStatus(b.orderId, 'PARTIALLY_REFUNDED');
  check(
    'order PARTIALLY_REFUNDED with $10.00 refunded once',
    order?.status === 'PARTIALLY_REFUNDED' && order.amountRefunded === 1000,
    `${order?.status} ${order?.amountRefunded}`,
  );
  const over = await call('POST', `${APP}/api/admin/orders/${b.orderId}/refund`, {
    admin: true,
    body: { amount: 999999 },
    headers: { 'idempotency-key': `${key}-over` },
  });
  check('refund above the remaining amount is refused', over.status === 400, over.status);
  await call('POST', `${APP}/api/admin/orders/${b.orderId}/refund`, {
    admin: true,
    body: {},
    headers: { 'idempotency-key': `${key}-rest` },
  });
  order = await waitForStatus(b.orderId, 'REFUNDED');
  check(
    'remaining amount refunded: REFUNDED',
    order?.status === 'REFUNDED' && order.amountRefunded === 4900,
    `${order?.status} ${order?.amountRefunded}`,
  );

  // 3. Subscription: paid, a renewal fails, then canceled from the admin API.
  const c = await checkout('team-plan', 'linus@example.com');
  await pay(c.sessionId);
  order = await waitForStatus(c.orderId, 'PAID');
  check('subscription order PAID', order?.status === 'PAID' && order.subscriptionId, order?.status);
  await call('POST', `${FAKE}/__control/invoice-failed/${order.subscriptionId}`);
  order = await waitForStatus(c.orderId, 'PAST_DUE');
  check('failed renewal: PAST_DUE', order?.status === 'PAST_DUE', order?.status);
  const cancel = await call('POST', `${APP}/api/admin/orders/${c.orderId}/cancel`, {
    admin: true,
    body: {},
  });
  check('cancel accepted (202)', cancel.status === 202, cancel.status);
  order = await waitForStatus(c.orderId, 'CANCELED');
  check(
    'subscription CANCELED by customer.subscription.deleted',
    order?.status === 'CANCELED',
    order?.status,
  );

  // 4. Checkout abandoned and expired.
  const d = await checkout('starter-kit');
  await call('POST', `${FAKE}/__control/expire/${d.sessionId}`);
  order = await waitForStatus(d.orderId, 'CANCELED');
  check('expired checkout: CANCELED', order?.status === 'CANCELED', order?.status);

  // 5. Out of order: the refund webhook arrives 3 s before "checkout completed".
  const f = await checkout('starter-kit', 'barbara@example.com');
  await call('POST', `${FAKE}/__control/pay-and-refund-out-of-order/${f.sessionId}`);
  order = await waitForStatus(f.orderId, 'REFUNDED', 30_000);
  check('out-of-order refund ends REFUNDED', order?.status === 'REFUNDED', order?.status);
  check(
    'out-of-order path recorded PENDING → PAID → REFUNDED',
    order?.transitions?.map((t) => t.toStatus).join(',') === 'PAID,REFUNDED',
    order?.transitions?.map((t) => `${t.fromStatus}->${t.toStatus}`).join(' '),
  );

  // 6. One order left open.
  const e = await checkout('team-plan');
  order = await getOrder(e.orderId);
  check('unpaid checkout stays PENDING', order?.status === 'PENDING');

  // 7. Signature checks.
  const fakeEvent = JSON.stringify({
    id: 'evt_forged',
    object: 'event',
    type: 'checkout.session.completed',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object: {} },
  });
  const forged = await call('POST', `${APP}/webhooks/stripe`, {
    body: fakeEvent,
    headers: { 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
  });
  check('forged signature rejected (400)', forged.status === 400, forged.status);
  const oldT = Math.floor(Date.now() / 1000) - 600;
  const oldSig = createHmac('sha256', WEBHOOK_SECRET).update(`${oldT}.${fakeEvent}`).digest('hex');
  const replay = await call('POST', `${APP}/webhooks/stripe`, {
    body: fakeEvent,
    headers: { 'stripe-signature': `t=${oldT},v1=${oldSig}` },
  });
  check(
    'correctly signed but 10-minute-old delivery rejected (400)',
    replay.status === 400,
    replay.json?.reason,
  );
  const unsigned = await call('POST', `${APP}/webhooks/stripe`, { body: fakeEvent });
  check('missing signature rejected (400)', unsigned.status === 400);

  // 8. Admin protection.
  check(
    'admin API without credentials: 401',
    (await call('GET', `${APP}/api/admin/orders`)).status === 401,
  );
  const csrf = await call('POST', `${APP}/api/admin/orders/${a.orderId}/refund`, {
    admin: true,
    body: {},
    headers: { origin: 'https://evil.example', 'idempotency-key': 'csrf-attempt-1' },
  });
  check('cross-origin admin POST blocked (403)', csrf.status === 403, csrf.status);

  // 9. Duplicates: every webhook was delivered twice, concurrently.
  await sleep(1500);
  const { events } = (await call('GET', `${APP}/api/admin/events?limit=200`, { admin: true })).json;
  const stripeStats = (await call('GET', `${FAKE}/__control/stats`)).json;
  const redeliveries = events.reduce((sum, ev) => sum + ev.deliveries - 1, 0);
  check(
    'every event stored once despite duplicate deliveries',
    events.length > 0 && redeliveries >= events.length,
    `${events.length} events, ${redeliveries} extra deliveries`,
  );
  check(
    'no event left FAILED',
    events.every((ev) => ev.status !== 'FAILED'),
    events
      .filter((ev) => ev.status === 'FAILED')
      .map((ev) => ev.type)
      .join(','),
  );

  const { orders } = (await call('GET', `${APP}/api/admin/orders?limit=200`, { admin: true })).json;
  const state = { orders, events, fakeStripe: stripeStats, sessions: { a, b, c, d, e, f } };
  mkdirSync('demo-output', { recursive: true });
  writeFileSync('demo-output/state.json', JSON.stringify(state, null, 2));

  const failed = checks.filter((c) => !c.ok);
  const md = [
    '| Check | Result | Detail |',
    '| --- | --- | --- |',
    ...checks.map(
      (c) => `| ${c.name} | ${c.ok ? 'PASS' : '**FAIL**'} | ${c.detail.replace(/\|/g, '/')} |`,
    ),
    '',
    `Webhook deliveries made by the fake Stripe: ${stripeStats.deliveries} (${stripeStats.retries} retried after a 5xx, ${stripeStats.rejected} rejected).`,
    `Distinct events stored: ${events.length}. Orders: ${orders.length}.`,
  ].join('\n');
  writeFileSync('demo-output/summary.md', `${md}\n`);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
