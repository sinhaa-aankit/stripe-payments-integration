# stripe-payments-integration

[![CI](https://github.com/sinhaa-aankit/stripe-payments-integration/actions/workflows/ci.yml/badge.svg)](https://github.com/sinhaa-aankit/stripe-payments-integration/actions/workflows/ci.yml)

A Stripe integration that holds up when webhooks are duplicated, arrive late, or arrive in the
wrong order: Checkout for one-time payments and subscriptions, verified webhooks, an order state
machine, refunds and cancellations through the API, a reconciliation report and an admin page.

Node.js 20 · TypeScript · Express · PostgreSQL (Prisma) · Docker Compose · Jest · **Stripe test
mode only** (the app refuses to start with a live key).

## How a payment flows

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as App (Express)
  participant DB as PostgreSQL
  participant S as Stripe
  B->>A: POST /api/checkout {productId}
  A->>DB: insert order (PENDING, price from server catalog)
  A->>S: create Checkout Session (metadata.orderId, idempotency key)
  A-->>B: session URL
  B->>S: pay on Stripe Checkout
  S-->>B: redirect to /success.html (shows PENDING until confirmed)
  S->>A: POST /webhooks/stripe (signed)
  A->>A: verify signature on the raw body
  A->>DB: one transaction: lock event row + order row, apply state machine, record transition
  A-->>S: 200 (or 500 → Stripe retries)
  B->>A: poll order status → PAID
```

Refunds and cancellations follow the same rule: the admin API asks Stripe, and the order's status
changes only when Stripe's webhook confirms it. The webhook is the single writer of status.

## Why idempotency and the state machine matter

Stripe delivers webhooks **at least once** and **in no guaranteed order**. In practice:

- The same event arrives twice, sometimes at the same moment (a retry after a slow response, or
  two deliveries racing). Without protection, a refund is recorded twice or a fulfilment email
  goes out twice.
- `charge.refunded` can arrive before `checkout.session.completed`. A handler that simply writes
  "status = paid" on the second one moves a refunded order back to paid.
- A subscription's `invoice.payment_failed` from an earlier attempt can arrive after
  `invoice.paid`, turning a healthy subscription into "past due".
- Your own retries (a double-clicked refund button, a client timeout) can repeat a payment
  operation.

What this project does about each:

| Problem                            | Mechanism                                                                                                                                                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Duplicate deliveries               | `webhook_events` uses Stripe's event id as primary key. Each delivery locks that row (`SELECT … FOR UPDATE`); once an event is PROCESSED or IGNORED, later deliveries are answered `200 duplicate` and change nothing.     |
| Two different events for one order | The order row is locked for the rest of the transaction, so events for the same order apply one at a time. Every status change is written to `order_transitions`; tests check the chain is never broken.                   |
| Events in the wrong order          | A state machine with forward-only transitions. Refund totals take the maximum seen. Reversible subscription states (PAID ⇄ PAST_DUE) compare the event's `created` time with the newest one applied and drop stale events. |
| Event for an order not yet linked  | Answer 500 so Stripe redelivers later (for up to an hour of event age), instead of dropping it.                                                                                                                            |
| Retried API calls                  | Every mutating Stripe call has an idempotency key: `checkout-<orderId>`, `refund-<Idempotency-Key header>`, `cancel-<orderId>`. Refund requests are also stored with a unique key, so a retry returns the same refund.     |
| Partial failure                    | The order update, the transition log and the event's final status commit in one transaction. If anything fails, nothing is committed, the event is marked FAILED and Stripe retries.                                       |

### Order states

```mermaid
stateDiagram-v2
  [*] --> PENDING: order created, Checkout Session opened
  PENDING --> PAID: checkout.session.completed (paid) / async_payment_succeeded / invoice.paid
  PENDING --> CANCELED: checkout.session.expired / async_payment_failed
  PAID --> PARTIALLY_REFUNDED: charge.refunded (part)
  PAID --> REFUNDED: charge.refunded (all)
  PARTIALLY_REFUNDED --> REFUNDED: charge.refunded (rest)
  PAID --> PAST_DUE: invoice.payment_failed (subscriptions)
  PAST_DUE --> PAID: invoice.paid
  PAID --> CANCELED: customer.subscription.deleted
  PAST_DUE --> CANCELED: customer.subscription.deleted
  REFUNDED --> [*]
  CANCELED --> [*]
```

One-time orders can be refunded; subscriptions can be past due and canceled. Any change not in
this diagram is refused and recorded on the event as the reason it was ignored (see
[src/domain/orderMachine.ts](src/domain/orderMachine.ts)). If a refund arrives while the order is
still PENDING, the order goes PENDING → PAID → REFUNDED, because a refund proves the payment
happened.

## Run it with your Stripe test account

You need Docker, a Stripe account (test mode is free) and the [Stripe CLI](https://docs.stripe.com/stripe-cli).

```bash
cp .env.example .env
# 1. Dashboard → Developers → API keys (test mode): put sk_test_... in STRIPE_SECRET_KEY
# 2. Set ADMIN_PASSWORD to something with 12+ characters

stripe login
stripe listen --forward-to localhost:3000/webhooks/stripe
# 3. copy the printed whsec_... into STRIPE_WEBHOOK_SECRET, keep `stripe listen` running

docker compose up --build
```

- Store: http://localhost:3000 (prices come from [src/catalog.ts](src/catalog.ts); no Dashboard
  products needed)
- Admin: http://localhost:3000/admin (user `admin`, password from `.env`)

Without Docker: `npm ci`, point `DATABASE_URL` at any PostgreSQL 14+, `npx prisma migrate deploy`,
`npm run dev`.

### Test cards

Any future expiry date, any CVC, any postal code.

| Card                  | What happens                                                         |
| --------------------- | -------------------------------------------------------------------- |
| `4242 4242 4242 4242` | Payment succeeds                                                     |
| `4000 0025 0000 3155` | Asks for 3D Secure authentication, then succeeds                     |
| `4000 0000 0000 9995` | Declined (insufficient funds); the order stays PENDING, then expires |
| `4000 0000 0000 0002` | Declined (generic)                                                   |

To see a subscription go PAST_DUE, use a
[test clock](https://docs.stripe.com/billing/testing/test-clocks): change the customer's card to
`4000 0000 0000 0341` (attaches, then every charge fails) and advance the clock past the renewal.

### Things to try

- Pay, then refund part of it from the admin page, then the rest: PAID → PARTIALLY_REFUNDED →
  REFUNDED, with each transition linked to the event that caused it.
- Resend an event: `stripe events resend evt_...`. The admin page shows the delivery count go up
  and the order does not change.
- `stripe trigger payment_intent.succeeded`: events this service does not handle, or that belong
  to no order, are stored and marked IGNORED with the reason.
- `npm run reconcile -- --days 7`: compare local orders with Stripe. Refund something from the
  Stripe Dashboard while `stripe listen` is stopped, and the report shows the mismatch.

## Reconciliation

Webhooks can be missed: an endpoint down for longer than Stripe retries, a misconfigured secret,
a manual change in the Dashboard. `npm run reconcile` reads every order created in the window,
asks Stripe for the current state (Checkout Session, PaymentIntent and charge, or subscription)
and reports:

| Mismatch              | Meaning                                                                  |
| --------------------- | ------------------------------------------------------------------------ |
| `status`              | Our status differs from what Stripe's objects imply                      |
| `amount`/`currency`   | The amount charged differs from the order                                |
| `refunded_amount`     | A refund exists in Stripe that we never recorded, or the other way round |
| `missing_in_stripe`   | We have a session id Stripe does not know                                |
| `missing_locally`     | A Checkout Session carrying one of our order ids has no local order      |
| `no_checkout_session` | An order was never given a session but is not CANCELED                   |

It only reports; it never changes data. Exit code 1 on any mismatch, so it can run from cron and
alert.

## Tests

```bash
npm run test:unit          # no services needed; Stripe is mocked
npm test                   # + integration tests: needs PostgreSQL (DATABASE_URL) with migrations applied
npm run lint && npm run format:check && npm run typecheck
```

- **Unit:** state machine (every transition, out-of-order cases), event parsing (including
  full-payload [fixtures](test/fixtures)), signature verification using the Stripe SDK's own
  code with a test secret, the Stripe calls made (SDK methods mocked), HTTP layer, admin auth and
  CSRF guard, rate limiting, reconciliation, config and log redaction.
- **Integration (real PostgreSQL):** 25 concurrent deliveries of one event apply once; different
  events for one order delivered twice each, all at once, in reverse order, end in the right
  state with an unbroken transition chain; a refund before its order is linked is retried, then
  applied; stale subscription events are dropped; failures roll back; refunds stay idempotent
  under concurrency and cannot overspend the balance; a full HTTP flow with signed webhooks.

**CI** runs lint, format, typecheck, build and all tests on every push, then an end-to-end demo:
`docker compose up` with a small [Stripe stand-in](scripts/fake-stripe.mjs) (CI has no Stripe
keys) that sends signed webhooks, delivers **every event twice at the same moment** and retries on
5xx like Stripe. [scripts/demo-flow.mjs](scripts/demo-flow.mjs) drives every path and checks the
result; then the reconciliation report runs clean, and again after a refund whose webhook is
never sent, where it must find the mismatch.

Results of the end-to-end demo from
[CI run 52612819510](https://github.com/sinhaa-aankit/stripe-payments-integration/actions/runs/52612819510)
(the full list of 24 checks is in the run summary):

| Scenario                                                        | Result                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| One-time purchase, webhook delivered twice                      | PAID once                                                     |
| Partial refund, same request repeated with the same key         | One refund at Stripe, order PARTIALLY_REFUNDED with $10.00    |
| Refund above the remaining amount                               | 400, nothing sent to Stripe                                   |
| Rest refunded                                                   | REFUNDED, $49.00                                              |
| Subscription: paid, renewal fails, canceled from admin          | PAID → PAST_DUE → CANCELED                                    |
| Checkout expired                                                | CANCELED                                                      |
| Refund webhook delivered 3 s **before** "checkout completed"    | Retried until the order was linked; PENDING → PAID → REFUNDED |
| Forged signature / 10-minute-old signed delivery / no signature | 400, 400, 400                                                 |
| Admin API without credentials / cross-origin POST               | 401 / 403                                                     |
| 32 webhook deliveries (every event twice, 6 retries after 5xx)  | 13 events stored, none FAILED                                 |
| Reconciliation after the demo                                   | 6 orders checked, 0 mismatches                                |
| Reconciliation after a refund whose webhook never arrived       | 2 mismatches found (`status`, `refunded_amount`), exit code 1 |

Tests in the same run: 162 passed (unit + integration on PostgreSQL 16), 98.8% line coverage.

## Screenshots

Captured by CI from the demo run above (data created through the Stripe stand-in, so the
Stripe-hosted Checkout page itself is not shown; with real test keys that step is Stripe's page).

**Storefront** — prices come from the server.

![Storefront](docs/screenshots/storefront.png)

**Success page** — shows PAID only after the verified webhook arrived.

![Success page](docs/screenshots/success.png)

**Admin: orders and webhook events** — one row per event, with how many times it was delivered
and what it did. The `charge.refunded` delivered 8 times is the out-of-order case: answered 500
until its order was linked, then applied once.

![Admin orders and events](docs/screenshots/admin-orders.png)

**Admin: order detail** — the transition trail, each step linked to the Stripe event that caused
it. This order's refund was made directly at Stripe (as from the Dashboard), so it has no refund
requested through this app.

![Order detail](docs/screenshots/admin-order-detail.png)

## Security notes

- Webhooks: signature checked on the raw request body (the route is registered before any JSON
  parser), 5-minute timestamp tolerance against replays, 1 MB body limit, live-mode events
  ignored. A bad signature gets 400 and is never processed.
- Keys: read from the environment only, validated at startup (live keys refused), never logged.
  The logger redacts credential fields and scrubs anything shaped like a Stripe key from messages
  and stack traces; startup logs show the key masked (`sk_test_…abcd`).
- Prices come from the server; the browser sends a product id only. A paid amount that does not
  match the order is refused and shows up in the event log.
- The success page never marks anything paid; only a verified webhook does.
- Admin: HTTP Basic auth with constant-time comparison; state-changing requests must be
  same-origin JSON (CSRF); `Cache-Control: no-store`.
- Strict Content-Security-Policy, no inline scripts, all data rendered with `textContent`.
- Checkout is rate limited per client IP. Containers run as a non-root user; ports bind to
  127.0.0.1.

## Production notes

- **HTTPS and real auth for the admin:** put it behind SSO or an identity-aware proxy instead of
  Basic auth, and log who issued each refund.
- **Restricted API key** (`rk_live_…`) with only Checkout, Refunds, Subscriptions and read access,
  and the webhook endpoint subscribed only to the events listed in
  [src/domain/facts.ts](src/domain/facts.ts).
- **Process webhooks asynchronously** at high volume: store and acknowledge, then apply from a
  queue. The event table already makes that safe.
- **Rate limiting in a shared store** (Redis or the API gateway) once there is more than one
  instance.
- **Run reconciliation on a schedule** and alert on mismatches and on events stuck in FAILED.
- **Retention:** webhook payloads contain customer emails; prune or archive them after a set
  period.
- **Fulfilment** (emails, licence keys) should hang off the PAID transition, inside the same
  transaction or via an outbox, so it inherits the exactly-once behaviour.
- **Customer portal** for subscriptions, tax (Stripe Tax), receipts, and test clocks to exercise
  renewals in CI against a real test account.

## License

MIT © Ankit Kumar Sinha
