// Live provider adapters. Written against each provider's public API documentation; each must be
// verified in that provider's own test mode before launch (see docs/LAUNCH-CHECKLIST.md).
import { createHmac } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Config } from '../../config.ts';
import { CURRENCIES } from '../../domain/money.ts';
import { MOBILE_NETWORKS } from '../catalog.ts';
import { verifyFlutterwave, verifyStripe, verifySumsub, sha256 } from '../signatures.ts';
import type { Bank, KycAnswer, PayoutStatus, Providers } from '../types.ts';

const TIMEOUT_MS = 20_000;

async function http(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS) });
  const text = await res.text();
  let body: any;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`${new URL(url).host} ${res.status}: ${body?.error?.message ?? body?.message ?? text.slice(0, 200)}`) as Error & { status?: number; body?: unknown };
    err.status = res.status; err.body = body;
    throw err;
  }
  return body;
}

const toMajor = (minor: number, ccy: string) => {
  const d = CURRENCIES[ccy]!.decimals;
  return d ? (minor / 10 ** d).toFixed(d) : String(minor);
};
const fromMajor = (major: number | string, ccy: string) => Math.round(Number(major) * 10 ** CURRENCIES[ccy]!.decimals);

export function liveProviders(cfg: Config): Providers {
  const base = cfg.baseUrl;

  // ---------------- Stripe
  const stripeKey = cfg.req('STRIPE_SECRET_KEY');
  const stripe = (path: string, method = 'GET', form?: Record<string, string | number | undefined>, idem?: string) => {
    const body = form ? new URLSearchParams(Object.entries(form).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])) : undefined;
    return http(`https://api.stripe.com/v1${path}`, {
      method, body,
      headers: { Authorization: `Bearer ${stripeKey}`, ...(idem ? { 'Idempotency-Key': idem } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    });
  };

  // ---------------- Flutterwave
  const flwKey = cfg.req('FLW_SECRET_KEY');
  const flw = (path: string, method = 'GET', json?: unknown) =>
    http(`https://api.flutterwave.com/v3${path}`, {
      method, body: json ? JSON.stringify(json) : undefined,
      headers: { Authorization: `Bearer ${flwKey}`, 'Content-Type': 'application/json' },
    });
  const flwStatus = (s: string): PayoutStatus => (s === 'SUCCESSFUL' ? 'succeeded' : s === 'FAILED' ? 'failed' : 'pending');

  // ---------------- Sumsub
  const sumsub = (method: string, path: string, json?: unknown) => {
    const ts = Math.floor(Date.now() / 1000).toString();
    const body = json ? JSON.stringify(json) : '';
    const sig = createHmac('sha256', cfg.req('SUMSUB_SECRET_KEY')).update(ts + method + path + body).digest('hex');
    return http(`https://api.sumsub.com${path}`, {
      method, body: body || undefined,
      headers: { 'X-App-Token': cfg.req('SUMSUB_APP_TOKEN'), 'X-App-Access-Sig': sig, 'X-App-Access-Ts': ts, 'Content-Type': 'application/json', Accept: 'application/json' },
    });
  };
  const levelFor = (tier: number) => (tier >= 2 ? cfg.req('SUMSUB_LEVEL_TIER2') : cfg.req('SUMSUB_LEVEL_TIER1'));

  // ---------------- OIDC
  let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
  const issuer = cfg.req('OIDC_ISSUER');

  return {
    rates: {
      name: 'openexchangerates',
      async fetchUsdRates() {
        const r = await http(`https://openexchangerates.org/api/latest.json?app_id=${encodeURIComponent(cfg.req('OXR_APP_ID'))}`);
        if (!r.rates?.USD) throw new Error('Rates response missing USD base');
        return r.rates;
      },
    },

    kyc: {
      name: 'sumsub',
      async createSession(u) {
        const r = await sumsub('POST', '/resources/accessTokens/sdk', { userId: u.kycRef, levelName: levelFor(u.tier), ttlInSecs: 600 });
        if (!r.token) throw new Error('KYC provider returned no token');
        return { token: r.token, sdk: 'sumsub' };
      },
      verifyWebhook(headers, raw) {
        if (!verifySumsub(headers, raw, cfg.req('SUMSUB_WEBHOOK_SECRET'))) return null;
        const ev = JSON.parse(raw.toString());
        return { id: sha256(raw), type: ev.type, objectId: ev.externalUserId, raw: ev };
      },
      async getApplicant(kycRef) {
        const a = await sumsub('GET', `/resources/applicants/-;externalUserId=${encodeURIComponent(kycRef)}/one`);
        const review = a.review ?? {};
        let answer: KycAnswer = 'pending';
        if (review.reviewStatus === 'onHold') answer = 'on_hold';
        else if (review.reviewStatus === 'completed') {
          const r = review.reviewResult ?? {};
          answer = r.reviewAnswer === 'GREEN' ? 'approved' : r.reviewRejectType === 'RETRY' ? 'retry_required' : 'rejected';
        }
        const tier = a.review?.levelName === cfg.get('SUMSUB_LEVEL_TIER2') ? 2 : 1;
        const doc = (a.info?.idDocs ?? []).find((d: any) => d.validUntil);
        return { applicantId: a.id, answer, tier, documentExpires: doc?.validUntil, rejectLabels: review.reviewResult?.rejectLabels };
      },
    },

    payments: {
      name: 'stripe',
      async createCheckout(t) {
        const s = await stripe('/checkout/sessions', 'POST', {
          mode: 'payment',
          customer_email: t.email,
          'line_items[0][quantity]': 1,
          'line_items[0][price_data][currency]': t.currency.toLowerCase(),
          'line_items[0][price_data][unit_amount]': t.amountMinor,
          'line_items[0][price_data][product_data][name]': t.description,
          'payment_method_options[card][request_three_d_secure]': 'any',
          success_url: `${base}/transfers/${t.transferId}?from=checkout`,
          cancel_url: `${base}/transfers/${t.transferId}?from=checkout&cancelled=1`,
          expires_at: Math.floor(t.expiresAt.getTime() / 1000),
          client_reference_id: t.transferId,
          'metadata[transfer_id]': t.transferId,
          'payment_intent_data[metadata][transfer_id]': t.transferId,
        }, `checkout-${t.transferId}`);
        return { id: s.id, url: s.url };
      },
      verifyWebhook(headers, raw) {
        if (!verifyStripe(headers, raw, cfg.req('STRIPE_WEBHOOK_SECRET'))) return null;
        const ev = JSON.parse(raw.toString());
        return { id: ev.id, type: ev.type, objectId: ev.data?.object?.id, raw: ev };
      },
      async getCheckout(id) {
        const s = await stripe(`/checkout/sessions/${encodeURIComponent(id)}`);
        const status = s.status === 'expired' ? 'expired'
          : s.payment_status === 'paid' ? 'paid'
          : s.status === 'complete' ? 'processing' : 'open';
        return { sessionId: s.id, paymentIntentId: s.payment_intent ?? undefined, status, amountMinor: s.amount_total, currency: String(s.currency).toUpperCase(), transferId: s.metadata?.transfer_id };
      },
      async expireCheckout(id) {
        try { await stripe(`/checkout/sessions/${encodeURIComponent(id)}/expire`, 'POST', {}); }
        catch (e) { if ((e as any).status !== 400) throw e; } // already complete or expired
      },
      async refund(p) {
        const r = await stripe('/refunds', 'POST', { payment_intent: p.paymentIntentId, amount: p.amountMinor }, p.idempotencyKey);
        return { id: r.id, status: r.status === 'succeeded' ? 'succeeded' : r.status === 'failed' || r.status === 'canceled' ? 'failed' : 'pending' };
      },
      async getRefund(id) {
        const r = await stripe(`/refunds/${encodeURIComponent(id)}`);
        return { id: r.id, status: r.status === 'succeeded' ? 'succeeded' : r.status === 'failed' || r.status === 'canceled' ? 'failed' : 'pending' };
      },
      async listCharges(day) {
        const from = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000), to = from + 86400;
        const out: { reference: string; amountMinor: number; currency: string; transferId?: string }[] = [];
        let after: string | undefined;
        for (;;) {
          const page = await stripe(`/charges?limit=100&created[gte]=${from}&created[lt]=${to}${after ? `&starting_after=${after}` : ''}`);
          for (const c of page.data) if (c.status === 'succeeded') out.push({ reference: c.payment_intent, amountMinor: c.amount, currency: String(c.currency).toUpperCase(), transferId: c.metadata?.transfer_id });
          if (!page.has_more) break;
          after = page.data.at(-1).id;
        }
        return out;
      },
    },

    payouts: {
      name: 'flutterwave',
      async listBanks(country) {
        const banks: Bank[] = (await flw(`/banks/${country}`)).data.map((b: any) => ({ code: String(b.code), name: b.name, method: 'bank' as const }));
        return [...(MOBILE_NETWORKS[country] ?? []), ...banks];
      },
      async resolveAccount(country, bankCode, account) {
        if (country !== 'NG' && country !== 'GH') return 'unsupported';
        try {
          const r = await flw('/accounts/resolve', 'POST', { account_number: account, account_bank: bankCode });
          return r.data?.account_name ?? null;
        } catch (e) {
          if ((e as any).status === 400) return null;
          throw e;
        }
      },
      async createPayout(p) {
        try {
          const r = await flw('/transfers', 'POST', {
            account_bank: p.bankCode, account_number: p.account, amount: Number(toMajor(p.amountMinor, p.currency)),
            currency: p.currency, reference: p.reference, narration: p.narration, beneficiary_name: p.beneficiaryName,
            callback_url: `${base}/webhooks/flutterwave`, debit_currency: p.currency,
            meta: [{ sender: p.sender.name, sender_country: p.sender.country, sender_address: JSON.stringify(p.sender.address ?? {}) }],
          });
          if (r.status === 'success') return { status: 'accepted', providerId: String(r.data?.id ?? '') };
          return { status: 'rejected', code: 'PROVIDER_REJECTED', message: r.message ?? 'Rejected' };
        } catch (e) {
          const err = e as any;
          if (err.status && err.status >= 400 && err.status < 500) return { status: 'rejected', code: 'PROVIDER_REJECTED', message: err.body?.message ?? err.message };
          return { status: 'unknown', message: err.message }; // timeout or 5xx: never assume failure (FR-6.3)
        }
      },
      async getPayout(reference) {
        const r = await flw(`/transfers?reference=${encodeURIComponent(reference)}`);
        const t = (r.data ?? []).find((x: any) => x.reference === reference);
        if (!t) return { status: 'not_found' };
        return { status: flwStatus(t.status), providerId: String(t.id), failureCode: t.status === 'FAILED' ? 'PROVIDER_FAILED' : undefined, failureMessage: t.complete_message };
      },
      verifyWebhook(headers, raw) {
        if (!verifyFlutterwave(headers, cfg.req('FLW_WEBHOOK_HASH'))) return null;
        const ev = JSON.parse(raw.toString());
        return { id: `${ev.data?.id}:${ev.data?.status}`, type: ev.event ?? ev['event.type'], objectId: ev.data?.reference, raw: ev };
      },
      async getBalance(currency) {
        const r = await flw(`/balances/${currency}`);
        return fromMajor(r.data?.available_balance ?? 0, currency);
      },
      async listPayouts(day) {
        const r = await flw(`/transfers?from=${day}&to=${day}`);
        return (r.data ?? []).map((t: any) => ({ reference: t.reference, amountMinor: fromMajor(t.amount, t.currency), currency: t.currency, status: flwStatus(t.status) }));
      },
    },

    screening: {
      name: 'complyadvantage',
      async screen(s) {
        const r = await http(`https://api.complyadvantage.com/searches`, {
          method: 'POST',
          headers: { Authorization: `Token ${cfg.req('COMPLYADVANTAGE_API_KEY')}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            search_term: s.name, fuzziness: 0.6, share_url: 0,
            filters: { types: ['sanction', 'pep', 'warning'], ...(s.dateOfBirth ? { birth_year: Number(s.dateOfBirth.slice(0, 4)) } : {}) },
          }),
        });
        const d = r.content?.data ?? {};
        const hits = (d.hits ?? []).map((h: any) => ({ name: h.doc?.name ?? '', list: (h.doc?.types ?? []).join(','), score: h.score ?? 0 }));
        // A live hit is never auto-confirmed: an analyst decides (CR-2.4).
        return { result: d.total_hits ? 'possible' : 'clear', reference: String(d.id ?? ''), matches: hits };
      },
    },

    messenger: {
      name: 'postmark+twilio',
      async sendEmail(to, subject, body) {
        const r = await http('https://api.postmarkapp.com/email', {
          method: 'POST',
          headers: { 'X-Postmark-Server-Token': cfg.req('POSTMARK_TOKEN'), 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ From: cfg.req('EMAIL_FROM'), To: to, Subject: subject, TextBody: body, MessageStream: 'outbound' }),
        });
        return r.MessageID;
      },
      async sendSms(to, body) {
        const sid = cfg.req('TWILIO_ACCOUNT_SID');
        const r = await http(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
          method: 'POST',
          headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${cfg.req('TWILIO_AUTH_TOKEN')}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ To: `+${to.replace(/^\+/, '')}`, From: cfg.req('TWILIO_FROM'), Body: body }),
        });
        return r.sid;
      },
    },

    identity: {
      name: 'oidc',
      async verifyIdToken(token) {
        if (!jwks) {
          const disc = await http(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
          jwks = createRemoteJWKSet(new URL(disc.jwks_uri));
        }
        const { payload } = await jwtVerify(token, jwks, { issuer, audience: cfg.req('OIDC_AUDIENCE'), algorithms: ['RS256', 'ES256'] });
        if (typeof payload.email !== 'string' || payload.email_verified !== true) throw new Error('Identity token has no verified email');
        return { email: payload.email.toLowerCase(), subject: String(payload.sub), authTime: Number(payload.auth_time ?? payload.iat) };
      },
    },
  };
}
