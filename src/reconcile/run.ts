import type { PaymentsGateway } from '../stripe/gateway';
import { scrubSecrets } from '../logger';
import {
  compareOrder,
  findMissingLocally,
  type LocalOrder,
  type Mismatch,
  type ReconcileReport,
} from './compare';

export interface ReconcileDeps {
  gateway: Pick<PaymentsGateway, 'fetchRemoteState' | 'listCheckoutSessions'>;
  loadOrders: (since: Date) => Promise<LocalOrder[]>;
  concurrency?: number;
}

/**
 * Compares every local order created since `since` with Stripe, then looks for Checkout
 * Sessions of ours that have no local order. Read-only: it reports, it never "fixes".
 */
export async function reconcile(deps: ReconcileDeps, since: Date): Promise<ReconcileReport> {
  const orders = await deps.loadOrders(since);
  const mismatches: Mismatch[] = [];
  const errors: ReconcileReport['errors'] = [];

  const concurrency = Math.max(1, deps.concurrency ?? 4); // stays well under Stripe's rate limit
  let next = 0;
  const worker = async () => {
    while (next < orders.length) {
      const order = orders[next++]!;
      try {
        const remote =
          order.checkoutSessionId || order.subscriptionId
            ? await deps.gateway.fetchRemoteState(order)
            : { found: false };
        mismatches.push(...compareOrder(order, remote));
      } catch (err) {
        errors.push({
          orderId: order.id,
          error: scrubSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, orders.length) }, worker));

  const sessions = [];
  for await (const s of deps.gateway.listCheckoutSessions(since)) sessions.push(s);
  const known = new Set(orders.map((o) => o.checkoutSessionId).filter((id): id is string => !!id));
  mismatches.push(...findMissingLocally(sessions, known));

  mismatches.sort(
    (a, b) => (a.orderId ?? '').localeCompare(b.orderId ?? '') || a.kind.localeCompare(b.kind),
  );
  return { since, checked: orders.length, mismatches, errors };
}
