// Limits per KYC tier (CR-3). Counted in the customer's home currency, over rolling windows,
// including every transfer that is not expired, cancelled or refunded.
import { one, type Tx } from '../db/pool.ts';
import { AppError } from '../context.ts';
import { COUNTS_TOWARD_LIMITS } from './transitions.ts';
import { currentLimits } from './config.ts';
import { formatMinor } from './money.ts';

export async function usage(c: Tx, userId: string) {
  return (await one(
    c,
    `select
       coalesce(sum(send_minor) filter (where created_at > now() - interval '24 hours'), 0) as daily,
       coalesce(sum(send_minor) filter (where created_at > now() - interval '30 days'), 0) as rolling_30d,
       coalesce(sum(send_minor) filter (where created_at > now() - interval '365 days'), 0) as yearly
     from transfers where user_id = $1 and status = any($2)`,
    [userId, COUNTS_TOWARD_LIMITS],
  ))!;
}

export async function limitsFor(c: Tx, user: { id: string; kyc_tier: number; home_currency: string }) {
  const l = await currentLimits(c, user.kyc_tier, user.home_currency);
  if (!l) throw new Error(`No limits configured for tier ${user.kyc_tier} ${user.home_currency}`);
  const u = await usage(c, user.id);
  return {
    currency: user.home_currency,
    perTransfer: l.per_transfer,
    remaining: {
      daily: Math.max(0, l.daily - u.daily),
      rolling30d: Math.max(0, l.rolling_30d - u.rolling_30d),
      yearly: Math.max(0, l.yearly - u.yearly),
    },
    limits: l,
  };
}

export async function checkLimits(c: Tx, user: { id: string; kyc_tier: number; home_currency: string }, sendMinor: number) {
  const { perTransfer, remaining, currency } = await limitsFor(c, user);
  const f = (n: number) => `${formatMinor(n, currency)} ${currency}`;
  if (sendMinor > perTransfer) throw new AppError(422, `The most you can send in one transfer is ${f(perTransfer)}.`, 'limit_per_transfer');
  if (sendMinor > remaining.daily) throw new AppError(422, `This would go over your 24-hour limit. You can send up to ${f(remaining.daily)} right now.`, 'limit_daily');
  if (sendMinor > remaining.rolling30d) throw new AppError(422, `This would go over your 30-day limit. You can send up to ${f(remaining.rolling30d)}.`, 'limit_30d');
  if (sendMinor > remaining.yearly) throw new AppError(422, `This would go over your yearly limit. You can send up to ${f(remaining.yearly)}.`, 'limit_yearly');
}
