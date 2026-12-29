'use strict';

const MESSAGES = {
  PAID: ['Payment confirmed', 'Thank you. Stripe confirmed the payment through a signed webhook.'],
  PENDING: [
    'Payment processing',
    'Still waiting for Stripe to confirm. Some payment methods take a while; this page keeps checking.',
  ],
  CANCELED: [
    'Payment not completed',
    'The checkout expired or the payment failed. You have not been charged.',
  ],
  REFUNDED: ['Refunded', 'This order has been refunded.'],
  PARTIALLY_REFUNDED: ['Partially refunded', 'Part of this order has been refunded.'],
  PAST_DUE: ['Payment past due', 'The latest subscription payment failed.'],
};

function render(order) {
  const [title, message] = MESSAGES[order.status] || [order.status, ''];
  document.getElementById('title').textContent = title;
  document.getElementById('message').textContent = message;
  const status = document.getElementById('status');
  status.textContent = order.status;
  status.className = `status ${order.status}`;
  document.getElementById('order').textContent = `Order ${order.orderId}`;
}

async function poll(sessionId, attempt) {
  const res = await fetch(`/api/checkout/session/${encodeURIComponent(sessionId)}`);
  if (res.ok) {
    const order = await res.json();
    render(order);
    if (order.status !== 'PENDING') return;
  }
  // Back off: 1s, 1.5s, 2.25s ... capped at 10s, for about two minutes.
  if (attempt < 25)
    setTimeout(() => poll(sessionId, attempt + 1), Math.min(1000 * 1.5 ** attempt, 10000));
}

const sessionId = new URLSearchParams(window.location.search).get('session_id');
if (sessionId) {
  poll(sessionId, 0);
} else {
  document.getElementById('title').textContent = 'No checkout session';
  document.getElementById('message').textContent = 'Open this page from Stripe Checkout.';
}
