// Transaction monitoring rules (CR-2.5). Run before every payout.
import { many, one, type Tx } from '../db/pool.ts';
import { currentLimits } from './config.ts';

export interface Alert { rule: string; severity: 'medium' | 'high'; summary: string }

const norm = (s: string) => s.toLowerCase().replace(/[^a-z ]/g, '').split(/\s+/).filter(Boolean).sort().join(' ');

export function namesMatch(a: string, b: string): boolean {
  const x = norm(a).split(' '), y = norm(b).split(' ');
  const shared = x.filter((w) => y.includes(w)).length;
  return shared >= Math.min(2, Math.min(x.length, y.length));
}

export async function evaluate(c: Tx, t: any, user: any): Promise<Alert[]> {
  const out: Alert[] = [];
  const live = `status not in ('expired','cancelled')`;

  const v = await one(c, `select count(*)::int n from transfers where user_id=$1 and ${live} and created_at > now() - interval '24 hours'`, [t.user_id]);
  if (v.n >= 5) out.push({ rule: 'velocity_24h', severity: 'medium', summary: `${v.n} transfers in 24 hours` });

  const lim = await currentLimits(c, user.kyc_tier, user.home_currency);
  if (lim) {
    const s = await one(c, `select count(*)::int n from transfers where user_id=$1 and ${live} and created_at > now() - interval '7 days' and send_minor >= $2 and send_minor <= $3`,
      [t.user_id, Math.floor(lim.per_transfer * 0.9), lim.per_transfer]);
    if (s.n >= 3) out.push({ rule: 'structuring', severity: 'high', summary: `${s.n} transfers just under the per-transfer limit in 7 days` });
  }

  const r = t.recipient;
  const ms = await one(c, `select count(distinct user_id)::int n from transfers where country=$1 and recipient->>'bank_code'=$2 and recipient->>'account'=$3 and ${live} and created_at > now() - interval '30 days'`,
    [t.country, r.bank_code, r.account]);
  if (ms.n >= 3) out.push({ rule: 'many_senders_one_recipient', severity: 'high', summary: `${ms.n} different customers paid this account in 30 days` });

  const mr = await one(c, `select count(distinct (recipient->>'bank_code') || ':' || (recipient->>'account'))::int n from transfers where user_id=$1 and ${live} and created_at > now() - interval '7 days'`, [t.user_id]);
  if (mr.n >= 5) out.push({ rule: 'one_sender_many_recipients', severity: 'medium', summary: `Paid ${mr.n} different accounts in 7 days` });

  const prior = await one(c, `select count(*)::int n from transfers where user_id=$1 and id<>$2 and status='delivered'`, [t.user_id, t.id]);
  if (prior.n === 0 && lim && Date.now() - new Date(user.created_at).getTime() < 86_400_000 && t.send_minor > lim.per_transfer / 2) {
    out.push({ rule: 'new_customer_large_first_transfer', severity: 'medium', summary: 'Large first transfer within 24 hours of sign-up' });
  }

  if (r.resolved_name && !namesMatch(r.name, r.resolved_name)) {
    out.push({ rule: 'recipient_name_mismatch', severity: 'medium', summary: `Customer entered "${r.name}", account holder is "${r.resolved_name}"` });
  }
  return out;
}

export function shouldHold(alerts: Alert[]) {
  return alerts.some((a) => a.severity === 'high') || alerts.filter((a) => a.severity === 'medium').length >= 2;
}

export async function openCasesFor(c: Tx, transferId: string) {
  return many(c, `select * from cases where transfer_id=$1 and status <> 'closed'`, [transferId]);
}
