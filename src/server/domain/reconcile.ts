// Daily reconciliation against provider records (MR-3).
import type { Ctx } from '../context.ts';
import { many } from '../db/pool.ts';

async function brk(ctx: Ctx, day: string, provider: string, reference: string, kind: string, details: unknown) {
  await ctx.db.query(
    `insert into reconciliation_breaks(run_date, provider, reference, kind, details) values ($1,$2,$3,$4,$5) on conflict do nothing`,
    [day, provider, reference, kind, details],
  );
}

export async function reconcileDay(ctx: Ctx, day: string) {
  // Payments: every charge must match a transfer we booked as paid, for the same amount.
  const charges = await ctx.providers.payments.listCharges(day);
  const paid = await many(ctx.db,
    `select t.id, t.reference, t.total_minor, t.from_currency, t.payment_intent_id, t.payment_session_id
     from transfers t join postings p on p.transfer_id=t.id and p.kind='payment_received'
     where p.created_at::date = $1::date`, [day]);
  const byTransfer = new Map(paid.map((t) => [t.id, t]));
  const seen = new Set<string>();
  for (const ch of charges) {
    const t = ch.transferId ? byTransfer.get(ch.transferId) : undefined;
    if (!t) { await brk(ctx, day, 'payments', ch.reference, 'missing_in_ledger', ch); continue; }
    seen.add(t.id);
    if (t.total_minor !== ch.amountMinor || t.from_currency !== ch.currency) await brk(ctx, day, 'payments', ch.reference, 'amount_mismatch', { ledger: [t.total_minor, t.from_currency], provider: [ch.amountMinor, ch.currency] });
  }
  for (const t of paid) if (!seen.has(t.id)) await brk(ctx, day, 'payments', t.payment_intent_id ?? t.payment_session_id, 'missing_at_provider', { transfer: t.reference });

  // Payouts: provider status and amount must match our attempts.
  const payouts = await ctx.providers.payouts.listPayouts(day);
  const attempts = await many(ctx.db,
    `select pa.reference, pa.status, t.receive_minor, t.to_currency from payout_attempts pa join transfers t on t.id=pa.transfer_id
     where pa.created_at::date = $1::date`, [day]);
  const ours = new Map(attempts.map((a) => [a.reference, a]));
  const provRefs = new Set<string>();
  for (const p of payouts) {
    provRefs.add(p.reference);
    const a = ours.get(p.reference);
    if (!a) { await brk(ctx, day, 'payouts', p.reference, 'missing_in_ledger', p); continue; }
    if (a.receive_minor !== p.amountMinor || a.to_currency !== p.currency) await brk(ctx, day, 'payouts', p.reference, 'amount_mismatch', { ledger: [a.receive_minor, a.to_currency], provider: [p.amountMinor, p.currency] });
    const map: Record<string, string> = { succeeded: 'succeeded', failed: 'failed', pending: 'sent' };
    if (p.status !== 'pending' && map[p.status] !== a.status) await brk(ctx, day, 'payouts', p.reference, 'status_mismatch', { ledger: a.status, provider: p.status });
  }
  for (const a of attempts) if (!provRefs.has(a.reference) && a.status !== 'failed') await brk(ctx, day, 'payouts', a.reference, 'missing_at_provider', { status: a.status });

  const open = await many(ctx.db, 'select count(*)::int n from reconciliation_breaks where run_date=$1 and resolved_at is null', [day]);
  return { day, charges: charges.length, payouts: payouts.length, openBreaks: open[0]?.n ?? 0 };
}
