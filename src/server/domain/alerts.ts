// Rate alerts checked on the server (FR-4.8).
import type { Ctx } from '../context.ts';
import { many } from '../db/pool.ts';
import { queueMessage } from '../messages.ts';
import { applyMarginE8, crossRateE8, DESTINATIONS, rateToString } from './money.ts';
import { currentPricing } from './config.ts';
import { freshRates } from './rates.ts';

export async function checkRateAlerts(ctx: Ctx) {
  const alerts = await many(ctx.db, `select a.*, u.email from rate_alerts a join users u on u.id=a.user_id where a.triggered_at is null and u.status='active'`);
  if (!alerts.length) return;
  const snap = await freshRates(ctx);
  for (const a of alerts) {
    const d = DESTINATIONS[a.country];
    const p = await currentPricing(ctx.db, a.from_currency, a.country);
    if (!d || !p) continue;
    const rate = applyMarginE8(crossRateE8(snap.rates, a.from_currency, d.currency), p.margin_bps);
    if (rate >= BigInt(a.target_rate_e8)) {
      const r = await ctx.db.query('update rate_alerts set triggered_at=now() where id=$1 and triggered_at is null', [a.id]);
      if (r.rowCount) await queueMessage(ctx.db, { userId: a.user_id, channel: 'email', to: a.email, template: 'rate_alert', vars: { from: a.from_currency, to: d.currency, rate: rateToString(rate) } });
    }
  }
}
