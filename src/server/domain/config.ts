// Effective-dated configuration lookups (MR-2.4, CR-3.3).
import { one, type Tx } from '../db/pool.ts';

export async function currentPricing(c: Tx, from: string, country: string) {
  return one<{ id: string; fee_fixed_minor: number; fee_bps: number; margin_bps: number }>(
    c,
    `select id, fee_fixed_minor, fee_bps, margin_bps from pricing
     where from_currency=$1 and country=$2 and effective_from <= now() order by effective_from desc, created_at desc limit 1`,
    [from, country],
  );
}

export async function currentLimits(c: Tx, tier: number, currency: string) {
  return one<{ per_transfer: number; daily: number; rolling_30d: number; yearly: number }>(
    c,
    `select per_transfer, daily, rolling_30d, yearly from limit_tiers
     where tier=$1 and currency=$2 and effective_from <= now() order by effective_from desc limit 1`,
    [Math.max(1, tier), currency],
  );
}

export async function setting<T = any>(c: Tx, key: string): Promise<T> {
  const r = await one(c, 'select value from settings where key=$1', [key]);
  if (!r) throw new Error(`Missing setting ${key}`);
  return r.value as T;
}

export async function corridorEnabled(c: Tx, country: string, method: string) {
  const r = await one(c, 'select enabled from corridors where country=$1 and method=$2', [country, method]);
  return !!r?.enabled;
}
