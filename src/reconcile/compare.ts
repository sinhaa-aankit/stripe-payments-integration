import type { OrderKind, OrderStatus } from '../domain/orderMachine';
import type { RemoteOrderState, RemoteSessionSummary } from '../stripe/gateway';

export interface LocalOrder {
  id: string;
  kind: OrderKind;
  status: OrderStatus;
  amount: number;
  currency: string;
  amountRefunded: number;
  checkoutSessionId: string | null;
  subscriptionId: string | null;
  createdAt: Date;
}

export type MismatchKind =
  | 'missing_in_stripe'
  | 'no_checkout_session'
  | 'status'
  | 'amount'
  | 'currency'
  | 'refunded_amount'
  | 'missing_locally';

export interface Mismatch {
  orderId: string | null;
  kind: MismatchKind;
  local: string;
  stripe: string;
}

/** The status an order should have, judged only from what Stripe says. null = cannot tell. */
export function expectedStatus(kind: OrderKind, remote: RemoteOrderState): OrderStatus | null {
  if (kind === 'SUBSCRIPTION' && remote.subscriptionStatus) {
    switch (remote.subscriptionStatus) {
      case 'active':
      case 'trialing':
        return 'PAID';
      case 'past_due':
      case 'unpaid':
        return 'PAST_DUE';
      case 'canceled':
      case 'incomplete_expired':
        return 'CANCELED';
      case 'incomplete':
        return 'PENDING';
      default:
        return null;
    }
  }
  switch (remote.sessionStatus) {
    case 'open':
      return 'PENDING';
    case 'expired':
      return 'CANCELED';
    case 'complete': {
      if (remote.paymentStatus === 'unpaid') return 'PENDING';
      if (kind === 'SUBSCRIPTION') return 'PAID';
      const refunded = remote.amountRefunded ?? 0;
      const total = remote.amountTotal ?? 0;
      if (refunded > 0 && refunded >= total) return 'REFUNDED';
      if (refunded > 0) return 'PARTIALLY_REFUNDED';
      return 'PAID';
    }
    default:
      return null;
  }
}

export function compareOrder(local: LocalOrder, remote: RemoteOrderState): Mismatch[] {
  const at = (kind: MismatchKind, l: unknown, s: unknown): Mismatch => ({
    orderId: local.id,
    kind,
    local: String(l),
    stripe: String(s),
  });

  if (!local.checkoutSessionId && !local.subscriptionId) {
    // Checkout creation failed: the order must have been canceled, never left PENDING.
    return local.status === 'CANCELED'
      ? []
      : [at('no_checkout_session', local.status, 'no session')];
  }
  if (!remote.found) return [at('missing_in_stripe', local.status, 'not found')];

  const mismatches: Mismatch[] = [];
  const expected = expectedStatus(local.kind, remote);
  if (expected && expected !== local.status) mismatches.push(at('status', local.status, expected));
  if (
    remote.amountTotal !== undefined &&
    remote.amountTotal !== null &&
    remote.amountTotal !== local.amount
  ) {
    mismatches.push(at('amount', local.amount, remote.amountTotal));
  }
  if (remote.currency && remote.currency.toLowerCase() !== local.currency) {
    mismatches.push(at('currency', local.currency, remote.currency));
  }
  if (
    local.kind === 'ONE_TIME' &&
    remote.amountRefunded !== undefined &&
    remote.amountRefunded !== local.amountRefunded
  ) {
    mismatches.push(at('refunded_amount', local.amountRefunded, remote.amountRefunded));
  }
  return mismatches;
}

/** Checkout Sessions created by this service (they carry our order id) with no local order. */
export function findMissingLocally(
  sessions: RemoteSessionSummary[],
  localSessionIds: Set<string>,
): Mismatch[] {
  return sessions
    .filter((s) => s.orderId && !localSessionIds.has(s.id))
    .map((s) => ({
      orderId: s.orderId,
      kind: 'missing_locally' as const,
      local: 'not found',
      stripe: `${s.id} (${s.status})`,
    }));
}

export interface ReconcileReport {
  since: Date;
  checked: number;
  mismatches: Mismatch[];
  errors: { orderId: string; error: string }[];
}

export function formatReport(report: ReconcileReport): string {
  const lines = [
    `Reconciliation since ${report.since.toISOString()}`,
    `Orders checked: ${report.checked}   Mismatches: ${report.mismatches.length}   Errors: ${report.errors.length}`,
  ];
  if (report.mismatches.length) {
    const rows = [
      ['order', 'kind', 'local', 'stripe'],
      ...report.mismatches.map((m) => [m.orderId ?? '-', m.kind, m.local, m.stripe]),
    ];
    const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
    lines.push('');
    for (const r of rows)
      lines.push(
        r
          .map((c, i) => c.padEnd(widths[i]!))
          .join('  ')
          .trimEnd(),
      );
  }
  for (const e of report.errors) lines.push(`error  ${e.orderId}: ${e.error}`);
  if (!report.mismatches.length && !report.errors.length) lines.push('All orders match Stripe.');
  return lines.join('\n');
}
