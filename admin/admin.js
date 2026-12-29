'use strict';

// All data is rendered with textContent: event notes and emails are never parsed as HTML.
function el(tag, props, children) {
  const node = document.createElement(tag);
  Object.assign(node, props || {});
  for (const child of children || []) node.append(child);
  return node;
}

const money = (amount, currency) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(
    amount / 100,
  );
const time = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const short = (id) => (id ? `${id.slice(0, 8)}…` : '—');
const statusPill = (s) => el('span', { className: `status ${s}`, textContent: s });

let selectedOrderId = null;

function notify(text, isError) {
  const notice = document.getElementById('notice');
  notice.textContent = text;
  notice.className = isError ? 'notice error' : 'notice';
  notice.hidden = false;
}

async function api(path, options) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options && options.headers) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
  return body;
}

function renderStats(orders, events) {
  const count = (list, key, value) => list.filter((x) => x[key] === value).length;
  const revenue = orders
    .filter((o) => ['PAID', 'PARTIALLY_REFUNDED', 'PAST_DUE'].includes(o.status))
    .reduce((sum, o) => sum + o.amount - o.amountRefunded, 0);
  const stats = [
    ['Orders', orders.length],
    ['Paid', count(orders, 'status', 'PAID')],
    [
      'Refunded',
      count(orders, 'status', 'REFUNDED') + count(orders, 'status', 'PARTIALLY_REFUNDED'),
    ],
    ['Net revenue (shown)', money(revenue, 'usd')],
    ['Webhook events', events.length],
    ['Redeliveries absorbed', events.reduce((sum, e) => sum + e.deliveries - 1, 0)],
  ];
  document
    .getElementById('stats')
    .replaceChildren(
      ...stats.map(([label, value]) =>
        el('div', { className: 'stat' }, [
          el('div', { className: 'value', textContent: String(value) }),
          el('div', { className: 'label', textContent: label }),
        ]),
      ),
    );
}

function renderOrders(orders) {
  document.getElementById('orders').replaceChildren(
    ...orders.map((o) => {
      const row = el(
        'tr',
        { className: `selectable${o.id === selectedOrderId ? ' selected' : ''}` },
        [
          el('td', { textContent: time(o.createdAt) }),
          el('td', { className: 'mono', textContent: short(o.id) }),
          el('td', { textContent: `${o.productId}${o.kind === 'SUBSCRIPTION' ? ' (sub)' : ''}` }),
          el('td', { textContent: money(o.amount, o.currency) }),
          el('td', { textContent: o.amountRefunded ? money(o.amountRefunded, o.currency) : '—' }),
          el('td', {}, [statusPill(o.status)]),
          el('td', { textContent: o.customerEmail || '—' }),
          el('td', { textContent: String(o._count.events) }),
        ],
      );
      row.dataset.id = o.id;
      row.addEventListener('click', () => showOrder(o.id));
      return row;
    }),
  );
}

function renderEvents(events) {
  document
    .getElementById('events')
    .replaceChildren(
      ...events.map((e) =>
        el('tr', {}, [
          el('td', { textContent: time(e.receivedAt) }),
          el('td', { className: 'mono', textContent: e.id }),
          el('td', { className: 'mono', textContent: e.type }),
          el('td', {}, [statusPill(e.status)]),
          el('td', { textContent: String(e.deliveries) }),
          el('td', { textContent: e.note || '' }),
        ]),
      ),
    );
}

async function refund(order, amountInput, button) {
  const raw = amountInput.value.trim();
  const amount = raw ? Math.round(Number(raw) * 100) : undefined;
  if (raw && (!Number.isFinite(amount) || amount <= 0))
    return notify('Enter a positive amount', true);
  button.disabled = true;
  // One key per click intent: a retry of this same request cannot refund twice.
  const key = crypto.randomUUID();
  try {
    const result = await api(`/api/admin/orders/${order.id}/refund`, {
      method: 'POST',
      headers: { 'idempotency-key': key },
      body: JSON.stringify(amount ? { amount } : {}),
    });
    notify(
      `Refund ${result.stripeRefundId} ${result.status}. The order updates when Stripe's webhook arrives.`,
    );
    setTimeout(refresh, 1500);
  } catch (err) {
    notify(err.message, true);
  } finally {
    button.disabled = false;
  }
}

async function cancel(order, button) {
  button.disabled = true;
  try {
    await api(`/api/admin/orders/${order.id}/cancel`, { method: 'POST', body: '{}' });
    notify('Cancellation sent to Stripe. The order updates when the webhook arrives.');
    setTimeout(refresh, 1500);
  } catch (err) {
    notify(err.message, true);
  } finally {
    button.disabled = false;
  }
}

async function showOrder(id) {
  selectedOrderId = id;
  const o = await api(`/api/admin/orders/${id}`);
  const fields = [
    ['Order', o.id],
    ['Status', o.status],
    ['Kind', o.kind],
    ['Amount', money(o.amount, o.currency)],
    ['Refunded', money(o.amountRefunded, o.currency)],
    ['Checkout session', o.checkoutSessionId || '—'],
    ['Payment intent', o.paymentIntentId || '—'],
    ['Subscription', o.subscriptionId || '—'],
    ['Customer', o.customerEmail || '—'],
  ];
  const actions = el('div', { className: 'actions' });
  if (o.kind === 'ONE_TIME' && ['PAID', 'PARTIALLY_REFUNDED'].includes(o.status)) {
    const input = el('input', {
      type: 'number',
      min: '0.01',
      step: '0.01',
      placeholder: 'full amount',
    });
    const button = el('button', { className: 'small', textContent: 'Refund' });
    button.addEventListener('click', () => refund(o, input, button));
    actions.append(input, button);
  }
  if (o.kind === 'SUBSCRIPTION' && ['PAID', 'PAST_DUE'].includes(o.status)) {
    const button = el('button', { className: 'small', textContent: 'Cancel subscription' });
    button.addEventListener('click', () => cancel(o, button));
    actions.append(button);
  }

  const detail = document.getElementById('detail');
  detail.hidden = false;
  detail.replaceChildren(
    el('h3', { textContent: 'Order detail' }),
    el(
      'dl',
      {},
      fields.flatMap(([k, v]) => [
        el('dt', { textContent: k }),
        el('dd', { className: 'mono', textContent: v }),
      ]),
    ),
    actions,
    el('h3', { textContent: 'State transitions' }),
    el('table', {}, [
      el(
        'tbody',
        {},
        o.transitions.length
          ? o.transitions.map((t) =>
              el('tr', {}, [
                el('td', { textContent: time(t.createdAt) }),
                el('td', {}, [statusPill(t.fromStatus), ' → ', statusPill(t.toStatus)]),
                el('td', { textContent: t.reason }),
                el('td', { className: 'mono', textContent: t.stripeEventId || 'api' }),
              ]),
            )
          : [el('tr', {}, [el('td', { textContent: 'No transitions yet' })])],
      ),
    ]),
    el('h3', { textContent: 'Refunds' }),
    el('table', {}, [
      el(
        'tbody',
        {},
        o.refunds.length
          ? o.refunds.map((r) =>
              el('tr', {}, [
                el('td', { textContent: time(r.createdAt) }),
                el('td', { textContent: money(r.amount, o.currency) }),
                el('td', { textContent: r.status }),
                el('td', { className: 'mono', textContent: r.stripeRefundId || '—' }),
              ]),
            )
          : [el('tr', {}, [el('td', { textContent: 'None' })])],
      ),
    ]),
  );
  for (const row of document.querySelectorAll('#orders tr')) {
    row.classList.toggle('selected', row.dataset.id === id);
  }
}

async function refresh() {
  try {
    const status = document.getElementById('status-filter').value;
    const [{ orders }, { events }] = await Promise.all([
      api(`/api/admin/orders?limit=100${status ? `&status=${status}` : ''}`),
      api('/api/admin/events?limit=100'),
    ]);
    renderStats(orders, events);
    renderOrders(orders);
    renderEvents(events);
    if (selectedOrderId) await showOrder(selectedOrderId);
  } catch (err) {
    notify(err.message, true);
  }
}

document.getElementById('refresh').addEventListener('click', refresh);
document.getElementById('status-filter').addEventListener('change', refresh);
refresh();
