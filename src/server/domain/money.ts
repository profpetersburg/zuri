// Currencies, corridors and pricing maths. All amounts are integers in ISO minor units;
// rates are integers scaled by 1e8. No floating point touches money.

export const SEND_CURRENCIES = ['GBP', 'USD', 'EUR'] as const;
export type SendCurrency = (typeof SEND_CURRENCIES)[number];

/** Minor-unit exponent (ISO 4217) and the precision payouts are made in. */
export const CURRENCIES: Record<string, { decimals: number; payoutDecimals: number; symbol: string }> = {
  GBP: { decimals: 2, payoutDecimals: 2, symbol: '£' },
  USD: { decimals: 2, payoutDecimals: 2, symbol: '$' },
  EUR: { decimals: 2, payoutDecimals: 2, symbol: '€' },
  KES: { decimals: 2, payoutDecimals: 0, symbol: 'KSh' },
  NGN: { decimals: 2, payoutDecimals: 0, symbol: '₦' },
  GHS: { decimals: 2, payoutDecimals: 2, symbol: 'GH₵' },
  UGX: { decimals: 0, payoutDecimals: 0, symbol: 'USh' },
  TZS: { decimals: 2, payoutDecimals: 0, symbol: 'TSh' },
  RWF: { decimals: 0, payoutDecimals: 0, symbol: 'FRw' },
  XOF: { decimals: 0, payoutDecimals: 0, symbol: 'CFA' },
  ETB: { decimals: 2, payoutDecimals: 2, symbol: 'Br' },
};

export const DESTINATIONS: Record<string, { name: string; currency: string; deliveryMinutes: { bank: number; mobile_money: number } }> = {
  KE: { name: 'Kenya', currency: 'KES', deliveryMinutes: { bank: 60, mobile_money: 5 } },
  NG: { name: 'Nigeria', currency: 'NGN', deliveryMinutes: { bank: 15, mobile_money: 15 } },
  GH: { name: 'Ghana', currency: 'GHS', deliveryMinutes: { bank: 60, mobile_money: 10 } },
  UG: { name: 'Uganda', currency: 'UGX', deliveryMinutes: { bank: 240, mobile_money: 10 } },
  TZ: { name: 'Tanzania', currency: 'TZS', deliveryMinutes: { bank: 240, mobile_money: 10 } },
  RW: { name: 'Rwanda', currency: 'RWF', deliveryMinutes: { bank: 240, mobile_money: 10 } },
  SN: { name: 'Senegal', currency: 'XOF', deliveryMinutes: { bank: 1440, mobile_money: 15 } },
  ET: { name: 'Ethiopia', currency: 'ETB', deliveryMinutes: { bank: 1440, mobile_money: 30 } },
};

/** Countries a customer may live in, and the currency they send. */
export const SENDING_COUNTRIES: Record<string, SendCurrency> = {
  GB: 'GBP', US: 'USD',
  AT: 'EUR', BE: 'EUR', CY: 'EUR', DE: 'EUR', EE: 'EUR', ES: 'EUR', FI: 'EUR', FR: 'EUR', GR: 'EUR', HR: 'EUR',
  IE: 'EUR', IT: 'EUR', LT: 'EUR', LU: 'EUR', LV: 'EUR', MT: 'EUR', NL: 'EUR', PT: 'EUR', SI: 'EUR', SK: 'EUR',
};

export const RATE_SCALE = 100_000_000n;

/** Mid-market cross rate from USD-based rates, scaled by 1e8. */
export function crossRateE8(usdRates: Record<string, number>, from: string, to: string): bigint {
  const f = usdRates[from], t = usdRates[to];
  if (!f || !t) throw new Error(`No rate for ${from}/${to}`);
  // Rates arrive as decimals from the provider; convert once, here, with 12 significant digits.
  return BigInt(Math.round((t / f) * 1e8));
}

export function applyMarginE8(midE8: bigint, marginBps: number): bigint {
  return (midE8 * BigInt(10_000 - marginBps)) / 10_000n;
}

const pow10 = (n: number) => 10n ** BigInt(n);

/** Destination minor units for a source amount, rounded down to the payout precision. */
export function convertDown(sendMinor: number, rateE8: bigint, from: string, to: string): number {
  const fd = CURRENCIES[from]!.decimals, td = CURRENCIES[to]!.decimals, pd = CURRENCIES[to]!.payoutDecimals;
  // amount_to_minor = send_minor * rate * 10^(td - fd)
  let num = BigInt(sendMinor) * rateE8;
  let den = RATE_SCALE;
  if (td >= fd) num *= pow10(td - fd); else den *= pow10(fd - td);
  let out = num / den;
  const step = pow10(td - pd);
  out = (out / step) * step;
  return Number(out);
}

/** Smallest source amount whose conversion is at least the wanted destination amount. */
export function sendForReceive(receiveMinor: number, rateE8: bigint, from: string, to: string): number {
  const fd = CURRENCIES[from]!.decimals, td = CURRENCIES[to]!.decimals;
  let num = BigInt(receiveMinor) * RATE_SCALE;
  let den = rateE8;
  if (fd >= td) num *= pow10(fd - td); else den *= pow10(td - fd);
  let send = (num + den - 1n) / den;
  while (convertDown(Number(send), rateE8, from, to) < receiveMinor) send += 1n;
  return Number(send);
}

export function feeMinor(sendMinor: number, fixedMinor: number, bps: number): number {
  const pct = Math.ceil((sendMinor * bps) / 10_000);
  return Math.max(fixedMinor, pct);
}

export interface Pricing { id: string; fee_fixed_minor: number; fee_bps: number; margin_bps: number }

export interface PriceResult {
  sendMinor: number; feeMinor: number; totalMinor: number; receiveMinor: number;
  rateE8: bigint; midRateE8: bigint; marginBps: number;
}

export function price(opts: {
  from: string; to: string; midE8: bigint; pricing: Pricing;
  sendMinor?: number; receiveMinor?: number;
}): PriceResult {
  const rateE8 = applyMarginE8(opts.midE8, opts.pricing.margin_bps);
  let sendMinor: number;
  if (opts.sendMinor !== undefined) sendMinor = opts.sendMinor;
  else if (opts.receiveMinor !== undefined) sendMinor = sendForReceive(opts.receiveMinor, rateE8, opts.from, opts.to);
  else throw new Error('sendMinor or receiveMinor required');
  const receiveMinor = convertDown(sendMinor, rateE8, opts.from, opts.to);
  const fee = feeMinor(sendMinor, opts.pricing.fee_fixed_minor, opts.pricing.fee_bps);
  return { sendMinor, feeMinor: fee, totalMinor: sendMinor + fee, receiveMinor, rateE8, midRateE8: opts.midE8, marginBps: opts.pricing.margin_bps };
}

/** Parse a decimal string like "100.50" into minor units for a currency; rejects excess precision. */
export function toMinor(amount: string | number, currency: string): number {
  const d = CURRENCIES[currency]?.decimals;
  if (d === undefined) throw new Error(`Unknown currency ${currency}`);
  const s = typeof amount === 'number' ? amount.toFixed(d) : amount.trim();
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error('Invalid amount');
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > d) throw new Error(`At most ${d} decimal places for ${currency}`);
  return Number(BigInt(m[1]!) * pow10(d) + BigInt((frac + '0'.repeat(d)).slice(0, d) || '0'));
}

export function formatMinor(minor: number, currency: string): string {
  const d = CURRENCIES[currency]?.decimals ?? 2;
  const neg = minor < 0;
  const abs = BigInt(Math.abs(minor));
  const whole = abs / pow10(d), frac = abs % pow10(d);
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${w}${d ? '.' + frac.toString().padStart(d, '0') : ''}`;
}

export function rateToString(e8: bigint | number, dp = 4): string {
  const v = Number(e8) / 1e8;
  return v.toFixed(v >= 100 ? 2 : dp);
}
