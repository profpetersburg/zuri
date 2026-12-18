// Sandbox fakes. They keep state in `sandbox_records` and deliver signed webhooks through the
// real webhook endpoints (via a durable job), so verification and processing run exactly as in live.
//
// Test behaviour, by recipient account / name:
//   account ending 000  -> name lookup finds no account
//   account ending 13   -> payout fails (ACCOUNT_CLOSED)
//   account ending 99   -> payout call times out (status unknown); provider later reports success
//   recipient or sender name containing "Possible Match" -> screening possible hit
//   name containing "Sanctioned Person" -> screening confirmed hit
import { randomBytes } from 'node:crypto';
import type { Db } from '../../db/pool.ts';
import { enqueue } from '../../jobs.ts';
import { MOBILE_NETWORKS, SANDBOX_BANKS } from '../catalog.ts';
import { signStripe, signSumsub, verifyFlutterwave, verifyStripe, verifySumsub, sha256 } from '../signatures.ts';
import type { Providers, PayoutStatus, KycAnswer } from '../types.ts';

const rid = (p: string) => `${p}_sbx_${randomBytes(8).toString('hex')}`;

export const SANDBOX_USD_RATES: Record<string, number> = {
  USD: 1, GBP: 0.79, EUR: 0.92, KES: 129.2, NGN: 1550, GHS: 14.6, UGX: 3650, TZS: 2600, RWF: 1350, XOF: 605, ETB: 125,
};

export function sandboxProviders(db: Db, o: { secret: string; baseUrl: string }): Providers & { sandbox: SandboxControls } {
  const get = async (provider: string, id: string) =>
    (await db.query('select data from sandbox_records where provider=$1 and id=$2', [provider, id])).rows[0]?.data;
  const put = (provider: string, id: string, data: unknown) =>
    db.query(
      `insert into sandbox_records(provider,id,data) values ($1,$2,$3)
       on conflict (provider,id) do update set data=$3, updated_at=now()`,
      [provider, id, data],
    );
  const deliver = (path: string, headers: Record<string, string>, body: string, delayMs = 0) =>
    enqueue(db, 'sandbox_deliver', { path, headers, body }, { delayMs });

  const stripeEvent = async (type: string, object: unknown, delayMs = 0) => {
    const body = JSON.stringify({ id: rid('evt'), type, data: { object } });
    await deliver('/webhooks/stripe', { 'stripe-signature': signStripe(body, o.secret, Date.now() + delayMs) }, body, delayMs);
  };
  const flwEvent = async (data: Record<string, unknown>, delayMs = 0) => {
    const body = JSON.stringify({ event: 'transfer.completed', data });
    await deliver('/webhooks/flutterwave', { 'verif-hash': o.secret }, body, delayMs);
  };

  const sandbox: SandboxControls = {
    async completeKyc(kycRef, answer) {
      const rec = (await get('kyc', kycRef)) ?? { applicantId: rid('app'), tier: 1 };
      await put('kyc', kycRef, { ...rec, answer, documentExpires: '2031-01-01' });
      const body = JSON.stringify({ applicantId: rec.applicantId, externalUserId: kycRef, type: 'applicantReviewed', createdAtMs: new Date().toISOString() });
      await deliver('/webhooks/sumsub', signSumsub(body, o.secret), body);
    },
    async pay(sessionId, outcome) {
      const s = await get('payments', sessionId);
      if (!s || s.status !== 'open') throw new Error('Checkout is not open');
      if (outcome === 'cancel') return;
      if (outcome === 'delayed') {
        // A bank-transfer style payment: completed now but unpaid, settles 3 seconds later.
        const settleAt = new Date(Date.now() + 3000).toISOString();
        await put('payments', sessionId, { ...s, status: 'paid', paymentIntentId: rid('pi'), paidAt: settleAt, settleAt });
        await stripeEvent('checkout.session.completed', { id: sessionId, payment_status: 'unpaid' });
        await stripeEvent('checkout.session.async_payment_succeeded', { id: sessionId, payment_status: 'paid' }, 3000);
        return;
      }
      await put('payments', sessionId, { ...s, status: 'paid', paymentIntentId: rid('pi'), paidAt: new Date().toISOString() });
      await stripeEvent('checkout.session.completed', { id: sessionId, payment_status: 'paid' });
    },
    async setBalance(currency, minor) { await put('balances', currency, { minor }); },
    async checkout(sessionId) { return get('payments', sessionId); },
  };

  return {
    sandbox,
    rates: { name: 'sandbox-rates', async fetchUsdRates() { return { ...SANDBOX_USD_RATES }; } },

    kyc: {
      name: 'sandbox-kyc',
      async createSession(u) {
        const rec = (await get('kyc', u.kycRef)) ?? { applicantId: rid('app'), answer: 'pending', tier: u.tier };
        await put('kyc', u.kycRef, { ...rec, tier: u.tier });
        return { token: 'sandbox', sdk: 'sandbox' };
      },
      verifyWebhook(headers, raw) {
        if (!verifySumsub(headers, raw, o.secret)) return null;
        const ev = JSON.parse(raw.toString());
        return { id: sha256(raw), type: ev.type, objectId: ev.externalUserId, raw: ev };
      },
      async getApplicant(kycRef) {
        const r = await get('kyc', kycRef);
        if (!r) throw new Error('Applicant not found');
        return { applicantId: r.applicantId, answer: r.answer as KycAnswer, tier: r.tier, documentExpires: r.documentExpires };
      },
    },

    payments: {
      name: 'sandbox-payments',
      async createCheckout(t) {
        const id = rid('cs');
        await put('payments', id, { id, transferId: t.transferId, amountMinor: t.amountMinor, currency: t.currency, status: 'open', expiresAt: t.expiresAt.toISOString(), createdAt: new Date().toISOString() });
        return { id, url: `${o.baseUrl}/sandbox/checkout/${id}` };
      },
      verifyWebhook(headers, raw) {
        if (!verifyStripe(headers, raw, o.secret)) return null;
        const ev = JSON.parse(raw.toString());
        return { id: ev.id, type: ev.type, objectId: ev.data.object.id, raw: ev };
      },
      async getCheckout(id) {
        const s = await get('payments', id);
        if (!s) throw new Error('Checkout not found');
        const status = s.settleAt && Date.parse(s.settleAt) > Date.now() ? 'processing' : s.status;
        return { sessionId: id, paymentIntentId: s.paymentIntentId, status, amountMinor: s.amountMinor, currency: s.currency, transferId: s.transferId };
      },
      async expireCheckout(id) {
        const s = await get('payments', id);
        if (s?.status === 'open') {
          await put('payments', id, { ...s, status: 'expired' });
          await stripeEvent('checkout.session.expired', { id });
        }
      },
      async refund(p) {
        const existing = await get('refund_keys', p.idempotencyKey);
        if (existing) return { id: existing.id, status: 'pending' };
        const id = rid('re');
        const pay = (await db.query(`select data from sandbox_records where provider='payments' and data->>'paymentIntentId'=$1`, [p.paymentIntentId])).rows[0]?.data;
        await put('refund_keys', p.idempotencyKey, { id });
        await put('refunds', id, { id, status: 'succeeded', amountMinor: p.amountMinor, transferId: pay?.transferId });
        await stripeEvent('refund.updated', { id, status: 'succeeded' }, 1000);
        return { id, status: 'pending' };
      },
      async getRefund(id) {
        const r = await get('refunds', id);
        return { id, status: r?.status ?? 'failed', transferId: r?.transferId };
      },
      async listCharges(day) {
        const rows = (await db.query(`select data from sandbox_records where provider='payments' and data->>'status'='paid' and (data->>'paidAt')::date = $1::date`, [day])).rows;
        return rows.map((r) => ({ reference: r.data.id, amountMinor: r.data.amountMinor, currency: r.data.currency, transferId: r.data.transferId }));
      },
    },

    payouts: {
      name: 'sandbox-payouts',
      async listBanks(country) { return [...(MOBILE_NETWORKS[country] ?? []), ...(SANDBOX_BANKS[country] ?? [])]; },
      async resolveAccount(_country, _bank, account) {
        if (account.endsWith('000')) return null;
        const names = ['Amina Wanjiku', 'Kwame Mensah', 'Chidi Okafor', 'Grace Uwase', 'Moussa Diop'];
        return names[Number(account.slice(-2)) % names.length] ?? 'Account Holder';
      },
      async createPayout(p) {
        const existing = await get('payouts', p.reference);
        if (existing) return { status: 'rejected', code: 'DUPLICATE_REFERENCE', message: 'Reference already used' };
        const providerId = rid('po');
        const fails = p.account.endsWith('13');
        const timeout = p.account.endsWith('99');
        await put('payouts', p.reference, { reference: p.reference, providerId, amountMinor: p.amountMinor, currency: p.currency, status: fails ? 'failed' : 'succeeded', failureCode: fails ? 'ACCOUNT_CLOSED' : undefined, day: new Date().toISOString().slice(0, 10) });
        if (!timeout) await flwEvent({ id: providerId, reference: p.reference, status: fails ? 'FAILED' : 'SUCCESSFUL', complete_message: fails ? 'Account closed' : 'Successful' }, 2000);
        if (timeout) return { status: 'unknown', message: 'Timed out waiting for provider' };
        return { status: 'accepted', providerId };
      },
      async getPayout(reference) {
        const r = await get('payouts', reference);
        if (!r) return { status: 'not_found' as PayoutStatus };
        return { status: r.status, providerId: r.providerId, failureCode: r.failureCode, failureMessage: r.failureCode ? 'Account closed' : undefined };
      },
      verifyWebhook(headers, raw) {
        if (!verifyFlutterwave(headers, o.secret)) return null;
        const ev = JSON.parse(raw.toString());
        return { id: `${ev.data.id}:${ev.data.status}`, type: ev.event, objectId: ev.data.reference, raw: ev };
      },
      async getBalance(currency) { return (await get('balances', currency))?.minor ?? 1e13; },
      async listPayouts(day) {
        const rows = (await db.query(`select data from sandbox_records where provider='payouts' and data->>'day' = $1`, [day])).rows;
        return rows.map((r) => ({ reference: r.data.reference, amountMinor: r.data.amountMinor, currency: r.data.currency, status: r.data.status }));
      },
    },

    screening: {
      name: 'sandbox-screening',
      async screen(s) {
        const n = s.name.toLowerCase();
        const reference = rid('scr');
        if (n.includes('sanctioned person')) return { result: 'confirmed', reference, matches: [{ name: s.name, list: 'OFSI consolidated list (sandbox)', score: 1 }] };
        if (n.includes('possible match')) return { result: 'possible', reference, matches: [{ name: s.name, list: 'OFAC SDN (sandbox)', score: 0.82 }] };
        return { result: 'clear', reference, matches: [] };
      },
    },

    messenger: {
      name: 'sandbox-messenger',
      async sendEmail() { return rid('msg'); },
      async sendSms() { return rid('sms'); },
    },
  };
}

export interface SandboxControls {
  completeKyc(kycRef: string, answer: KycAnswer): Promise<void>;
  pay(sessionId: string, outcome: 'pay' | 'delayed' | 'cancel'): Promise<void>;
  setBalance(currency: string, minor: number): Promise<void>;
  checkout(sessionId: string): Promise<any>;
}
