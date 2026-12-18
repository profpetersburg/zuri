// Webhook signature checks, shared by live adapters and the sandbox fakes so both exercise the same code.
import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

type Headers = Record<string, string | string[] | undefined>;
const h = (headers: Headers, name: string) => {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Stripe: `Stripe-Signature: t=..., v1=..., v1=...`; HMAC-SHA256 of `${t}.${body}`; 5-minute tolerance. */
export function verifyStripe(headers: Headers, body: Buffer, secret: string, toleranceSec = 300, now = Date.now()): boolean {
  if (!secret) return false;
  const sig = h(headers, 'stripe-signature');
  if (!sig) return false;
  let t: string | undefined; const v1: string[] = [];
  for (const part of sig.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v; else if (k === 'v1') v1.push(v);
  }
  if (!t || !/^\d+$/.test(t) || !v1.length) return false;
  if (Math.abs(now / 1000 - Number(t)) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex');
  return v1.some((s) => safeEqual(s, expected));
}

export function signStripe(body: string, secret: string, now = Date.now()): string {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/** Sumsub: `X-Payload-Digest` = HMAC of the raw body; algorithm in `X-Payload-Digest-Alg`. */
export function verifySumsub(headers: Headers, body: Buffer, secret: string): boolean {
  if (!secret) return false;
  const digest = h(headers, 'x-payload-digest');
  const alg = { HMAC_SHA1_HEX: 'sha1', HMAC_SHA256_HEX: 'sha256', HMAC_SHA512_HEX: 'sha512' }[h(headers, 'x-payload-digest-alg') ?? 'HMAC_SHA256_HEX'];
  if (!digest || !alg) return false;
  return safeEqual(digest, createHmac(alg, secret).update(body).digest('hex'));
}

export function signSumsub(body: string, secret: string): Record<string, string> {
  return { 'x-payload-digest': createHmac('sha256', secret).update(body).digest('hex'), 'x-payload-digest-alg': 'HMAC_SHA256_HEX' };
}

/** Flutterwave: `verif-hash` header equals the secret hash configured in the dashboard. */
export function verifyFlutterwave(headers: Headers, secretHash: string): boolean {
  if (!secretHash) return false;
  const v = h(headers, 'verif-hash');
  return !!v && safeEqual(v, secretHash);
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
