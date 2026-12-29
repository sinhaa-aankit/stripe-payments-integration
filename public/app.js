'use strict';

// Every value is inserted with textContent, never innerHTML.
function el(tag, props, children) {
  const node = document.createElement(tag);
  Object.assign(node, props || {});
  for (const child of children || []) node.append(child);
  return node;
}

function money(amount, currency) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency.toUpperCase(),
  }).format(amount / 100);
}

function showNotice(text, isError) {
  const notice = document.getElementById('notice');
  notice.textContent = text;
  notice.className = isError ? 'notice error' : 'notice';
  notice.hidden = false;
}

async function buy(productId, button) {
  button.disabled = true;
  try {
    const email = document.getElementById('email').value.trim();
    const res = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productId, email: email || undefined }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.message || body.error || 'Checkout failed');
    window.location.assign(body.url);
  } catch (err) {
    showNotice(err.message, true);
    button.disabled = false;
  }
}

async function load() {
  if (new URLSearchParams(window.location.search).has('canceled')) {
    showNotice('Checkout was canceled. You have not been charged.', false);
  }
  const res = await fetch('/api/products');
  const { products } = await res.json();
  const grid = document.getElementById('products');
  for (const p of products) {
    const button = el('button', {
      textContent: p.kind === 'SUBSCRIPTION' ? 'Subscribe' : 'Buy now',
    });
    button.addEventListener('click', () => buy(p.id, button));
    grid.append(
      el('div', { className: 'card' }, [
        el('h3', { textContent: p.name }),
        el('div', { className: 'muted', textContent: p.description }),
        el('div', { className: 'price' }, [
          money(p.amount, p.currency),
          el('small', { textContent: p.interval ? ` / ${p.interval}` : ' once' }),
        ]),
        button,
      ]),
    );
  }
}

load().catch((err) => showNotice(err.message, true));
