// Transfer state machine (TR-1, TR-2). Every status change goes through `transition`.
import type { PoolClient } from 'pg';
import { one } from '../db/pool.ts';

export const STATUSES = [
  'awaiting_payment', 'paid', 'screening', 'on_hold', 'payout_sent', 'payout_unknown',
  'delivered', 'payout_failed', 'refund_pending', 'refunded', 'expired', 'cancelled', 'frozen',
] as const;
export type Status = (typeof STATUSES)[number];

export const ALLOWED: Record<Status, readonly Status[]> = {
  awaiting_payment: ['paid', 'expired', 'cancelled'],
  paid: ['screening', 'refund_pending'],
  screening: ['payout_sent', 'payout_unknown', 'payout_failed', 'on_hold', 'frozen', 'refund_pending'],
  on_hold: ['screening', 'frozen', 'refund_pending'],
  payout_sent: ['delivered', 'payout_failed', 'payout_unknown'],
  payout_unknown: ['delivered', 'payout_failed', 'payout_sent'],
  payout_failed: ['screening', 'refund_pending'],
  refund_pending: ['refunded'],
  delivered: [], refunded: [], expired: [], cancelled: [], frozen: [],
};

export const FINAL: readonly Status[] = ['delivered', 'refunded', 'expired', 'cancelled', 'frozen'];

/** Statuses that count toward limits (CR-3.2). */
export const COUNTS_TOWARD_LIMITS: readonly Status[] = STATUSES.filter((s) => !['expired', 'cancelled', 'refunded'].includes(s));

export const canMove = (from: Status, to: Status) => ALLOWED[from].includes(to);

export interface TransitionOpts {
  actor: string;
  reason?: string;
  providerEventId?: string;
  /** Extra columns to set in the same update. */
  set?: Record<string, unknown>;
}

const SETTABLE = new Set(['failure_code', 'failure_message', 'hold_reason', 'delivered_at', 'payout_provider_ref', 'payment_intent_id']);

/**
 * Move a transfer to `to` inside the caller's transaction. Locks the row.
 * Returns the updated row, or null if the move is not allowed from the current status
 * (callers treat null as "already handled", which makes webhook replays harmless).
 */
export async function transition(c: PoolClient, transferId: string, to: Status, o: TransitionOpts): Promise<any | null> {
  const t = await one(c, 'select * from transfers where id = $1 for update', [transferId]);
  if (!t) throw new Error(`Transfer ${transferId} not found`);
  const from = t.status as Status;
  if (!canMove(from, to)) return null;
  const cols = ['status = $2', 'status_changed_at = now()', 'updated_at = now()'];
  const params: unknown[] = [transferId, to];
  for (const [k, v] of Object.entries(o.set ?? {})) {
    if (!SETTABLE.has(k)) throw new Error(`Cannot set ${k} in a transition`);
    params.push(v);
    cols.push(`${k} = $${params.length}`);
  }
  const updated = await one(c, `update transfers set ${cols.join(', ')} where id = $1 returning *`, params);
  await c.query(
    'insert into transfer_events(transfer_id, from_status, to_status, actor, reason, provider_event_id) values ($1,$2,$3,$4,$5,$6)',
    [transferId, from, to, o.actor, o.reason ?? null, o.providerEventId ?? null],
  );
  return updated;
}
