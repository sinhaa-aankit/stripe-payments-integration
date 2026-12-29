/**
 * Prices live on the server. The browser sends a product id and nothing else,
 * so a customer cannot change what they are charged.
 * Inline price_data means no Stripe dashboard setup is needed to run the demo.
 */
export interface Product {
  id: string;
  name: string;
  description: string;
  kind: 'ONE_TIME' | 'SUBSCRIPTION';
  amount: number; // minor units
  currency: string;
  interval?: 'month' | 'year';
}

export const CATALOG: readonly Product[] = [
  {
    id: 'starter-kit',
    name: 'Starter Kit',
    description: 'One-time purchase. Lifetime access to the starter templates.',
    kind: 'ONE_TIME',
    amount: 4900,
    currency: 'usd',
  },
  {
    id: 'team-plan',
    name: 'Team Plan',
    description: 'Monthly subscription. Cancel any time.',
    kind: 'SUBSCRIPTION',
    amount: 1900,
    currency: 'usd',
    interval: 'month',
  },
];

export function findProduct(id: unknown): Product | undefined {
  return typeof id === 'string' ? CATALOG.find((p) => p.id === id) : undefined;
}

export function formatAmount(amount: number, currency: string): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency.toUpperCase(),
  }).format(amount / 100);
}
