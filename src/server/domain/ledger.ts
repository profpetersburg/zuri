// Double-entry ledger (MR-1). Debits positive, credits negative; each posting balances per currency
// (enforced by a deferred database trigger). Postings are never edited: corrections are reversals.
import type { PoolClient } from 'pg';
import { CURRENCIES, RATE_SCALE } from './money.ts';
import { one, many } from '../db/pool.ts';

export const ACCOUNTS = {
  pspReceivable: 'psp_receivable',                 // money the payment provider owes us
  customerFunds: 'customer_funds_in_transit',      // liability: customers' money we hold
  feeRevenue: 'fee_revenue',
  fxRevenue: 'fx_revenue',
  fxClearing: 'fx_clearing',                       // value moving between currencies via treasury
  payoutFloat: 'payout_float',                     // asset: prefunded balance at the payout provider
} as const;

export interface Entry { account: string; currency: string; amount: number }

export async function post(c: PoolClient, p: { transferId: string; kind: string; externalRef: string; entries: Entry[]; reverses?: string }): Promise<string | null> {
  const ins = await one<{ id: string }>(
    c,
    `insert into postings(transfer_id, kind, external_ref, reverses) values ($1,$2,$3,$4)
     on conflict (transfer_id, kind, external_ref) do nothing returning id`,
    [p.transferId, p.kind, p.externalRef, p.reverses ?? null],
  );
  if (!ins) return null; // already posted: idempotent
  for (const e of p.entries) {
    if (e.amount === 0) continue;
    await c.query('insert into ledger_entries(posting_id, account, currency, amount_minor) values ($1,$2,$3,$4)', [ins.id, e.account, e.currency, e.amount]);
  }
  return ins.id;
}

export async function reverse(c: PoolClient, transferId: string, kind: string, externalRef: string): Promise<string | null> {
  const orig = await one(c, 'select id from postings where transfer_id=$1 and kind=$2 and external_ref=$3', [transferId, kind, externalRef]);
  if (!orig) return null;
  const entries = await many(c, 'select account, currency, amount_minor from ledger_entries where posting_id=$1', [orig.id]);
  return post(c, {
    transferId, kind: `reversal:${kind}`, externalRef, reverses: orig.id,
    entries: entries.map((e) => ({ account: e.account, currency: e.currency, amount: -e.amount_minor })),
  });
}

/** Source-currency cost of the destination amount at the mid-market rate. */
export function costAtMid(receiveMinor: number, midE8: number, from: string, to: string): number {
  const fd = CURRENCIES[from]!.decimals, td = CURRENCIES[to]!.decimals;
  let num = BigInt(receiveMinor) * RATE_SCALE, den = BigInt(midE8);
  if (fd >= td) num *= 10n ** BigInt(fd - td); else den *= 10n ** BigInt(td - fd);
  return Number(num / den);
}

export const postings = {
  paymentReceived: (c: PoolClient, t: any, ref: string) => post(c, {
    transferId: t.id, kind: 'payment_received', externalRef: ref, entries: [
      { account: ACCOUNTS.pspReceivable, currency: t.from_currency, amount: t.total_minor },
      { account: ACCOUNTS.customerFunds, currency: t.from_currency, amount: -t.total_minor },
    ],
  }),
  payoutSent: (c: PoolClient, t: any, ref: string) => {
    const cost = costAtMid(t.receive_minor, t.mid_rate_e8, t.from_currency, t.to_currency);
    return post(c, {
      transferId: t.id, kind: 'payout_sent', externalRef: ref, entries: [
        { account: ACCOUNTS.customerFunds, currency: t.from_currency, amount: t.total_minor },
        { account: ACCOUNTS.feeRevenue, currency: t.from_currency, amount: -t.fee_minor },
        { account: ACCOUNTS.fxRevenue, currency: t.from_currency, amount: -(t.send_minor - cost) },
        { account: ACCOUNTS.fxClearing, currency: t.from_currency, amount: -cost },
        { account: ACCOUNTS.fxClearing, currency: t.to_currency, amount: t.receive_minor },
        { account: ACCOUNTS.payoutFloat, currency: t.to_currency, amount: -t.receive_minor },
      ],
    });
  },
  refunded: (c: PoolClient, t: any, ref: string) => post(c, {
    transferId: t.id, kind: 'refunded', externalRef: ref, entries: [
      { account: ACCOUNTS.customerFunds, currency: t.from_currency, amount: t.total_minor },
      { account: ACCOUNTS.pspReceivable, currency: t.from_currency, amount: -t.total_minor },
    ],
  }),
};
