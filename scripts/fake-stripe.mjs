// A small stand-in for the Stripe API, used ONLY by the CI demo (no real keys are available
// there). It implements the handful of endpoints this service calls and, like Stripe, sends
// signed webhooks. To make the demo meaningful it delivers every webhook twice, at the same
// moment, and retries failed deliveries with backoff, as Stripe does.
//
// Real Stripe is used when STRIPE_API_HOST is unset; see the README for stripe-cli setup.
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 12111);
const PUBLIC_URL = process.env.FAKE_PUBLIC_URL ?? `http://localhost:${PORT}`;
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? 'http://localhost:3000/webhooks/stripe';
const SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const API_VERSION = '2026-12-16.endive';
if (!SECRET) throw new Error('STRIPE_WEBHOOK_SECRET is required');

const db = {
  sessions: new Map(),
  intents: new Map(),
  charges: new Map(),
  subs: new Map(),
  refunds: new Map(),
};
const idempotent = new Map(); // Idempotency-Key -> response body
const stats = { delivered: 0, deliveries: 0, retries: 0, rejected: 0 };

const id = (prefix) => `${prefix}_test_${randomBytes(12).toString('hex')}`;
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parses Stripe's form encoding (a[b][0][c]=v) into nested objects. */
function parseForm(text) {
  const out = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const parts = key.replace(/\]/g, '').split('[');
    let node = out;
    parts.forEach((part, i) => {
      if (i === parts.length - 1) node[part] = value;
      else node = node[part] ??= {};
    });
  }
  return out;
}

function sign(payload) {
  const t = now();
  const v1 = createHmac('sha256', SECRET).update(`${t}.${payload}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function postOnce(payload) {
  stats.deliveries += 1;
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': sign(payload) },
      body: payload,
    });
    return res.status;
  } catch {
    return 0;
  }
}

/** Delivers until a 2xx, backing off like Stripe (compressed: 0.5s, 1s, 2s ...). */
async function deliverWithRetry(payload) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const status = await postOnce(payload);
    if (status >= 200 && status < 300) return;
    if (status === 400) {
      stats.rejected += 1;
      return;
    }
    stats.retries += 1;
    await sleep(500 * 2 ** attempt);
  }
}

/** Every event goes out twice at the same moment: duplicates are normal for webhooks. */
async function emit(type, object, { delayMs = 0 } = {}) {
  const event = {
    id: id('evt'),
    object: 'event',
    api_version: API_VERSION,
    created: now(),
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: { object: structuredClone(object) },
  };
  const payload = JSON.stringify(event);
  const send = async () => {
    if (delayMs) await sleep(delayMs);
    await Promise.all([deliverWithRetry(payload), deliverWithRetry(payload)]);
    stats.delivered += 1;
  };
  send();
  return event.id;
}

function sessionView(s) {
  const pi = s.payment_intent ? db.intents.get(s.payment_intent) : null;
  const charge = pi ? db.charges.get(pi.latest_charge) : null;
  return { ...s, payment_intent: pi ? { ...pi, latest_charge: charge } : null };
}

function completeSession(s) {
  const amount = s.amount_total;
  s.status = 'complete';
  s.payment_status = 'paid';
  s.customer = s.customer ?? id('cus');
  s.customer_details = { email: s.customer_email ?? 'test.buyer@example.com' };
  if (s.mode === 'payment') {
    const pi = {
      id: id('pi'),
      object: 'payment_intent',
      amount,
      currency: s.currency,
      status: 'succeeded',
      metadata: s.payment_intent_data?.metadata ?? {},
    };
    const charge = {
      id: id('ch'),
      object: 'charge',
      amount,
      amount_refunded: 0,
      refunded: false,
      currency: s.currency,
      payment_intent: pi.id,
      metadata: {},
    };
    pi.latest_charge = charge.id;
    db.intents.set(pi.id, pi);
    db.charges.set(charge.id, charge);
    s.payment_intent = pi.id;
  } else {
    const sub = {
      id: id('sub'),
      object: 'subscription',
      status: 'active',
      customer: s.customer,
      currency: s.currency,
      metadata: s.subscription_data?.metadata ?? {},
      items: {
        object: 'list',
        data: [
          {
            id: id('si'),
            price: {
              id: id('price'),
              unit_amount: amount,
              currency: s.currency,
              recurring: { interval: s.interval },
            },
          },
        ],
      },
    };
    db.subs.set(sub.id, sub);
    s.subscription = sub.id;
  }
}

function invoiceFor(sub, status) {
  return {
    id: id('in'),
    object: 'invoice',
    status,
    currency: sub.currency,
    customer: sub.customer,
    amount_paid: status === 'paid' ? sub.items.data[0].price.unit_amount : 0,
    parent: {
      type: 'subscription_details',
      subscription_details: { subscription: sub.id, metadata: sub.metadata },
    },
  };
}

function refund(pi, amount, { silent = false } = {}) {
  const charge = db.charges.get(pi.latest_charge);
  const remaining = charge.amount - charge.amount_refunded;
  if (amount > remaining) return null;
  charge.amount_refunded += amount;
  charge.refunded = charge.amount_refunded === charge.amount;
  const r = {
    id: id('re'),
    object: 'refund',
    amount,
    currency: charge.currency,
    payment_intent: pi.id,
    charge: charge.id,
    status: 'succeeded',
  };
  db.refunds.set(r.id, r);
  if (!silent) emit('charge.refunded', charge);
  return r;
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const stripeError = (res, status, message) =>
  json(res, status, { error: { type: 'invalid_request_error', message } });

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

const routes = [
  [
    'POST',
    /^\/v1\/checkout\/sessions$/,
    async (req, res, _m, body) => {
      const p = parseForm(body);
      const item = p.line_items['0'];
      const s = {
        id: id('cs'),
        object: 'checkout.session',
        mode: p.mode,
        status: 'open',
        payment_status: 'unpaid',
        amount_total: Number(item.price_data.unit_amount) * Number(item.quantity ?? 1),
        currency: item.price_data.currency,
        interval: item.price_data.recurring?.interval,
        metadata: p.metadata ?? {},
        client_reference_id: p.client_reference_id ?? null,
        customer: null,
        customer_email: p.customer_email ?? null,
        customer_details: null,
        payment_intent: null,
        subscription: null,
        payment_intent_data: p.payment_intent_data,
        subscription_data: p.subscription_data,
        success_url: p.success_url,
        cancel_url: p.cancel_url,
        created: now(),
      };
      s.url = `${PUBLIC_URL}/pay/${s.id}`;
      db.sessions.set(s.id, s);
      json(res, 200, s);
    },
  ],
  [
    'GET',
    /^\/v1\/checkout\/sessions$/,
    async (req, res) => {
      const q = parseForm(new URL(req.url, 'http://x').search.slice(1));
      const gte = Number(q.created?.gte ?? 0);
      const data = [...db.sessions.values()].filter((s) => s.created >= gte).map(sessionView);
      json(res, 200, { object: 'list', data, has_more: false, url: '/v1/checkout/sessions' });
    },
  ],
  [
    'GET',
    /^\/v1\/checkout\/sessions\/([\w]+)$/,
    async (req, res, m) => {
      const s = db.sessions.get(m[1]);
      return s ? json(res, 200, sessionView(s)) : stripeError(res, 404, 'No such checkout session');
    },
  ],
  [
    'POST',
    /^\/v1\/refunds$/,
    async (req, res, _m, body) => {
      const p = parseForm(body);
      const pi = db.intents.get(p.payment_intent);
      if (!pi) return stripeError(res, 404, 'No such payment_intent');
      const r = refund(pi, Number(p.amount));
      return r
        ? json(res, 200, r)
        : stripeError(res, 400, 'Refund amount is greater than the unrefunded amount');
    },
  ],
  [
    'GET',
    /^\/v1\/subscriptions\/([\w]+)$/,
    async (req, res, m) => {
      const sub = db.subs.get(m[1]);
      return sub ? json(res, 200, sub) : stripeError(res, 404, 'No such subscription');
    },
  ],
  [
    'DELETE',
    /^\/v1\/subscriptions\/([\w]+)$/,
    async (req, res, m) => {
      const sub = db.subs.get(m[1]);
      if (!sub) return stripeError(res, 404, 'No such subscription');
      if (sub.status !== 'canceled') {
        sub.status = 'canceled';
        emit('customer.subscription.deleted', sub);
      }
      json(res, 200, sub);
    },
  ],
  // ---- The "hosted checkout page" a browser is redirected to ----
  [
    'GET',
    /^\/pay\/([\w]+)$/,
    async (req, res, m) => {
      const s = db.sessions.get(m[1]);
      if (!s) return stripeError(res, 404, 'No such checkout session');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Test checkout</title>
<body style="font-family:system-ui;max-width:420px;margin:60px auto">
<p style="color:#9a6700"><b>Fake Stripe Checkout</b> (CI test double)</p>
<h2>Pay ${(s.amount_total / 100).toFixed(2)} ${s.currency.toUpperCase()}</h2>
<form method="post"><button style="padding:10px 18px">Pay with 4242 4242 4242 4242</button></form>`);
    },
  ],
  [
    'POST',
    /^\/pay\/([\w]+)$/,
    async (req, res, m) => {
      const s = db.sessions.get(m[1]);
      if (!s || s.status !== 'open') return stripeError(res, 400, 'Session is not open');
      completeSession(s);
      emit('checkout.session.completed', sessionView(s));
      if (s.subscription) {
        const sub = db.subs.get(s.subscription);
        emit('customer.subscription.updated', sub);
        emit('invoice.paid', invoiceFor(sub, 'paid'));
      }
      res.writeHead(303, { location: s.success_url.replace('{CHECKOUT_SESSION_ID}', s.id) });
      res.end();
    },
  ],
  // ---- Controls the demo uses to create situations that are hard to trigger by hand ----
  [
    'POST',
    /^\/__control\/expire\/([\w]+)$/,
    async (req, res, m) => {
      const s = db.sessions.get(m[1]);
      s.status = 'expired';
      emit('checkout.session.expired', sessionView(s));
      json(res, 200, { ok: true });
    },
  ],
  [
    'POST',
    /^\/__control\/pay-and-refund-out-of-order\/([\w]+)$/,
    async (req, res, m) => {
      // Payment and full refund happen, but the refund webhook is delivered first and the
      // checkout.session.completed webhook 3 seconds later.
      const s = db.sessions.get(m[1]);
      completeSession(s);
      const pi = db.intents.get(s.payment_intent);
      const completed = sessionView(s);
      refund(pi, s.amount_total);
      emit('checkout.session.completed', completed, { delayMs: 3000 });
      json(res, 200, { ok: true });
    },
  ],
  [
    'POST',
    /^\/__control\/invoice-failed\/([\w]+)$/,
    async (req, res, m) => {
      const sub = db.subs.get(m[1]);
      sub.status = 'past_due';
      emit('invoice.payment_failed', invoiceFor(sub, 'open'));
      emit('customer.subscription.updated', sub);
      json(res, 200, { ok: true });
    },
  ],
  [
    'POST',
    /^\/__control\/silent-refund\/([\w]+)$/,
    async (req, res, m) => {
      // A refund made in the Stripe dashboard whose webhook never arrived: reconciliation must spot it.
      const s = db.sessions.get(m[1]);
      const r = refund(db.intents.get(s.payment_intent), 500, { silent: true });
      json(res, 200, r);
    },
  ],
  ['GET', /^\/__control\/stats$/, async (req, res) => json(res, 200, stats)],
];

createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://x').pathname;
    const body = req.method === 'GET' ? '' : await readBody(req);
    const route = routes.find(([method, re]) => method === req.method && re.test(path));
    if (!route) return stripeError(res, 404, `Unrecognized request URL (${req.method}: ${path})`);

    // Idempotency-Key replay, like Stripe: same key, same response, no second side effect.
    const key = req.headers['idempotency-key'];
    const cacheKey = key && req.method === 'POST' ? `${path}:${key}` : null;
    if (cacheKey && idempotent.has(cacheKey)) {
      const cached = idempotent.get(cacheKey);
      res.writeHead(cached.status, {
        'content-type': 'application/json',
        'idempotent-replayed': 'true',
      });
      return res.end(cached.body);
    }
    if (cacheKey) {
      const end = res.end.bind(res);
      res.end = (chunk) => {
        idempotent.set(cacheKey, { status: res.statusCode, body: chunk });
        return end(chunk);
      };
    }
    await route[2](req, res, route[1].exec(path), body);
  } catch (err) {
    stripeError(res, 500, err.message);
  }
}).listen(PORT, () => console.log(`fake stripe listening on ${PORT}, webhooks -> ${WEBHOOK_URL}`));
