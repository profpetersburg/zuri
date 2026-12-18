export const DECIMALS: Record<string, number> = { GBP: 2, USD: 2, EUR: 2, KES: 2, NGN: 2, GHS: 2, UGX: 0, TZS: 2, RWF: 0, XOF: 0, ETB: 2 };
export const SYMBOL: Record<string, string> = { GBP: '£', USD: '$', EUR: '€' };
export const FLAGS: Record<string, string> = { KE: '🇰🇪', NG: '🇳🇬', GH: '🇬🇭', UG: '🇺🇬', TZ: '🇹🇿', RW: '🇷🇼', SN: '🇸🇳', ET: '🇪🇹' };

export function money(minor: number, ccy: string, opts: { symbol?: boolean; trim?: boolean } = {}) {
  const d = DECIMALS[ccy] ?? 2;
  const v = minor / 10 ** d;
  const dp = opts.trim && Number.isInteger(v) ? 0 : d;
  const s = v.toLocaleString('en-GB', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return opts.symbol !== false && SYMBOL[ccy] ? `${SYMBOL[ccy]}${s}` : `${s} ${ccy}`;
}

export function rate(e8: string | number) {
  const v = Number(e8) / 1e8;
  return v.toLocaleString('en-GB', { maximumFractionDigits: v >= 100 ? 2 : 4 });
}

export function minutesText(m?: number) {
  if (!m) return '';
  if (m < 60) return `usually within ${m} minutes`;
  if (m < 1440) return `usually within ${Math.round(m / 60)} hours`;
  return 'usually within 1 business day';
}

export const date = (s: string) => new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
export const dateTime = (s: string) => new Date(s).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const initials = (n: string) => n.split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase();
