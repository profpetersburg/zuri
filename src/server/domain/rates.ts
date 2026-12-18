// Rates (FR-4.1, FR-4.6). A job refreshes snapshots every minute; quotes refuse stale rates.
import type { Ctx } from '../context.ts';
import { AppError } from '../context.ts';
import { one, type Tx } from '../db/pool.ts';
import { applyMarginE8, crossRateE8, DESTINATIONS, SEND_CURRENCIES } from './money.ts';
import { currentPricing } from './config.ts';

export async function refreshRates(ctx: Ctx) {
  const rates = await ctx.providers.rates.fetchUsdRates();
  for (const c of [...SEND_CURRENCIES, ...Object.values(DESTINATIONS).map((d) => d.currency)]) {
    if (!(rates[c]! > 0)) throw new Error(`Rates feed missing ${c}`);
  }
  await ctx.db.query('insert into rate_snapshots(source, base, rates) values ($1, $2, $3)', [ctx.providers.rates.name, 'USD', rates]);
  await ctx.db.query(`delete from rate_snapshots where fetched_at < now() - interval '7 days'`);
}

export async function freshRates(ctx: Ctx, c: Tx = ctx.db): Promise<{ id: number; rates: Record<string, number>; fetchedAt: Date }> {
  const s = await one(c, 'select id, rates, fetched_at from rate_snapshots order by id desc limit 1');
  if (!s || Date.now() - new Date(s.fetched_at).getTime() > ctx.cfg.rateStaleSeconds * 1000) {
    throw new AppError(503, 'Exchange rates are temporarily unavailable. Please try again in a few minutes.', 'rates_stale');
  }
  return { id: s.id, rates: s.rates, fetchedAt: new Date(s.fetched_at) };
}

/** Public rate table for a sending currency: mid, customer rate and margin per destination. */
export async function rateTable(ctx: Ctx, from: string) {
  const snap = await freshRates(ctx);
  const out: Record<string, { currency: string; midE8: string; rateE8: string; marginBps: number; feeFixedMinor: number; feeBps: number }> = {};
  for (const [country, d] of Object.entries(DESTINATIONS)) {
    const p = await currentPricing(ctx.db, from, country);
    if (!p) continue;
    const mid = crossRateE8(snap.rates, from, d.currency);
    out[country] = { currency: d.currency, midE8: mid.toString(), rateE8: applyMarginE8(mid, p.margin_bps).toString(), marginBps: p.margin_bps, feeFixedMinor: p.fee_fixed_minor, feeBps: p.fee_bps };
  }
  return { from, fetchedAt: snap.fetchedAt.toISOString(), rates: out };
}
