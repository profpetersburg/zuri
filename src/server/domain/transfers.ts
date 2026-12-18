// Quotes and the transfer lifecycle: payment, screening, payout, refunds.
import { randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AppError, type Ctx } from '../context.ts';
import { many, one, tx } from '../db/pool.ts';
import { enqueue, RetryLater } from '../jobs.ts';
import { queueMessage } from '../messages.ts';
import { audit } from '../audit.ts';
import { corridorEnabled, currentPricing, setting } from './config.ts';
import { postings, reverse } from './ledger.ts';
import { checkLimits } from './limits.ts';
import { crossRateE8, DESTINATIONS, price, toMinor } from './money.ts';
import { evaluate, shouldHold } from './monitoring.ts';
import { freshRates } from './rates.ts';
import { transition, type Status } from './transitions.ts';

const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newReference = () => 'ZR' + Array.from({ length: 8 }, () => REF_ALPHABET[randomInt(REF_ALPHABET.length)]).join('');

export const maskAccount = (a: string) => (a.length <= 4 ? a : '•••• ' + a.slice(-4));

/** Payout failures the customer can fix by correcting the recipient (FR-6.4). */
const FIXABLE = new Set(['ACCOUNT_CLOSED', 'INVALID_ACCOUNT', 'ACCOUNT_NOT_FOUND', 'NAME_MISMATCH', 'WALLET_LIMIT']);
const FAILURE_TEXT: Record<string, string> = {
  ACCOUNT_CLOSED: 'the account is closed',
  INVALID_ACCOUNT: 'the account number is not valid',
  ACCOUNT_NOT_FOUND: 'the account could not be found',
  NAME_MISMATCH: "the name does not match the account holder's",
  WALLET_LIMIT: "the recipient's wallet limit was reached",
};

export function customerView(t: any) {
  return {
    id: t.id, reference: t.reference, status: t.status,
    recipient: { id: t.recipient_id, name: t.recipient.name, bankName: t.recipient.bank_name, account: t.recipient.account_masked, method: t.recipient.method },
    country: t.country, fromCurrency: t.from_currency, toCurrency: t.to_currency,
    sendMinor: t.send_minor, feeMinor: t.fee_minor, totalMinor: t.total_minor, receiveMinor: t.receive_minor,
    rateE8: String(t.rate_e8), midRateE8: String(t.mid_rate_e8),
    failureMessage: t.status === 'payout_failed' ? (FAILURE_TEXT[t.failure_code] ?? 'the payout provider rejected the payment') : null,
    canCancel: ['awaiting_payment', 'paid', 'screening', 'payout_failed'].includes(t.status),
    canFixRecipient: t.status === 'payout_failed' && FIXABLE.has(t.failure_code),
    deliveredAt: t.delivered_at, createdAt: t.created_at, statusChangedAt: t.status_changed_at,
    estimatedMinutes: DESTINATIONS[t.country]?.deliveryMinutes[t.recipient.method as 'bank' | 'mobile_money'],
  };
}

// ---------------------------------------------------------------- quotes (FR-4)

export async function createQuote(ctx: Ctx, user: any, b: { country: string; method: 'bank' | 'mobile_money'; sendAmount?: string; receiveAmount?: string }) {
  const dest = DESTINATIONS[b.country];
  if (!dest) throw new AppError(400, 'We do not send to that country yet.');
  const from = user.home_currency as string;
  if (!from) throw new AppError(409, 'Complete your profile first.', 'profile_incomplete');
  if (!(await corridorEnabled(ctx.db, b.country, b.method))) throw new AppError(503, `Sending to ${dest.name} by ${b.method === 'bank' ? 'bank' : 'mobile money'} is paused right now.`, 'corridor_paused');
  const pricing = await currentPricing(ctx.db, from, b.country);
  if (!pricing) throw new AppError(503, 'This route is not available.', 'no_pricing');
  const snap = await freshRates(ctx);
  const mid = crossRateE8(snap.rates, from, dest.currency);
  let p;
  try {
    p = b.sendAmount !== undefined
      ? price({ from, to: dest.currency, midE8: mid, pricing, sendMinor: toMinor(b.sendAmount, from) })
      : price({ from, to: dest.currency, midE8: mid, pricing, receiveMinor: toMinor(b.receiveAmount ?? '', dest.currency) });
  } catch (e) {
    throw new AppError(400, (e as Error).message, 'bad_amount');
  }
  if (p.sendMinor < 100) throw new AppError(400, `The smallest transfer is 1.00 ${from}.`, 'too_small');
  if (p.receiveMinor <= 0) throw new AppError(400, 'Amount is too small.', 'too_small');
  const expires = new Date(Date.now() + ctx.cfg.quoteTtlSeconds * 1000);
  const q = await one(
    ctx.db,
    `insert into quotes(user_id, from_currency, to_currency, country, send_minor, fee_minor, total_minor, receive_minor,
       rate_e8, mid_rate_e8, margin_bps, pricing_id, rate_snapshot_id, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning *`,
    [user.id, from, dest.currency, b.country, p.sendMinor, p.feeMinor, p.totalMinor, p.receiveMinor,
      p.rateE8.toString(), p.midRateE8.toString(), p.marginBps, pricing.id, snap.id, expires],
  );
  return quoteView(q, b.method);
}

export function quoteView(q: any, method?: string) {
  return {
    id: q.id, country: q.country, fromCurrency: q.from_currency, toCurrency: q.to_currency,
    sendMinor: q.send_minor, feeMinor: q.fee_minor, totalMinor: q.total_minor, receiveMinor: q.receive_minor,
    rateE8: String(q.rate_e8), midRateE8: String(q.mid_rate_e8), marginBps: q.margin_bps,
    expiresAt: q.expires_at,
    estimatedMinutes: method ? DESTINATIONS[q.country]?.deliveryMinutes[method as 'bank'] : undefined,
  };
}

// ---------------------------------------------------------------- create / cancel (FR-5)

export async function createTransfer(ctx: Ctx, user: any, session: any, b: { quoteId: string; recipientId: string }) {
  if (user.status !== 'active') throw new AppError(403, 'Your account cannot send money right now. Contact support.', 'account_restricted');
  if (user.kyc_status !== 'approved') throw new AppError(403, 'Verify your identity before sending.', 'kyc_required');
  if (!user.phone_verified_at) throw new AppError(403, 'Verify your mobile number before sending.', 'phone_required');
  if (!session.stepped_up_at || Date.now() - new Date(session.stepped_up_at).getTime() > ctx.cfg.stepUpMinutes * 60_000) {
    throw new AppError(401, 'Confirm it is you with the code we text you.', 'step_up_required');
  }

  const created = await tx(ctx.db, async (c) => {
    const q = await one(c, 'select * from quotes where id=$1 and user_id=$2 for update', [b.quoteId, user.id]);
    if (!q) throw new AppError(404, 'Quote not found.');
    if (q.used_at) throw new AppError(409, 'This quote has already been used. Get a new rate.', 'quote_used');
    if (new Date(q.expires_at).getTime() < Date.now()) throw new AppError(409, 'Your rate lock expired. Get a new rate.', 'quote_expired');
    const r = await one(c, 'select * from recipients where id=$1 and user_id=$2 and deleted_at is null', [b.recipientId, user.id]);
    if (!r) throw new AppError(404, 'Recipient not found.');
    if (r.country !== q.country) throw new AppError(400, 'This recipient is in a different country from the quote.');
    if (!(await corridorEnabled(c, q.country, r.method))) throw new AppError(503, 'This payout method is paused right now.', 'corridor_paused');
    await c.query('select id from users where id=$1 for update', [user.id]); // serialise limit checks per customer
    await checkLimits(c, user, q.send_minor);
    await c.query('update quotes set used_at=now() where id=$1', [q.id]);
    const snapshot = { id: r.id, name: r.name, resolved_name: r.resolved_name, bank_code: r.bank_code, bank_name: r.bank_name, account: r.account, account_masked: maskAccount(r.account), method: r.method, country: r.country };
    const t = await one(
      c,
      `insert into transfers(reference, user_id, quote_id, recipient_id, recipient, from_currency, to_currency, country,
         send_minor, fee_minor, total_minor, receive_minor, rate_e8, mid_rate_e8, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'awaiting_payment') returning *`,
      [newReference(), user.id, q.id, r.id, snapshot, q.from_currency, q.to_currency, q.country,
        q.send_minor, q.fee_minor, q.total_minor, q.receive_minor, q.rate_e8, q.mid_rate_e8],
    );
    await c.query(`insert into transfer_events(transfer_id, from_status, to_status, actor) values ($1, null, 'awaiting_payment', 'customer')`, [t.id]);
    await enqueue(c, 'expire_transfer', { transferId: t.id }, { runAt: new Date(Date.now() + ctx.cfg.awaitingPaymentHours * 3_600_000), dedupeKey: `expire:${t.id}` });
    return t;
  });

  try {
    const checkout = await ctx.providers.payments.createCheckout({
      transferId: created.id, amountMinor: created.total_minor, currency: created.from_currency,
      description: `Transfer ${created.reference} to ${created.recipient.name}`, email: user.email,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    await ctx.db.query('update transfers set payment_session_id=$2, payment_url=$3, updated_at=now() where id=$1', [created.id, checkout.id, checkout.url]);
    return { transfer: customerView({ ...created, payment_session_id: checkout.id }), checkoutUrl: checkout.url };
  } catch (e) {
    ctx.log.error({ transfer: created.id, err: (e as Error).message }, 'checkout creation failed');
    await tx(ctx.db, (c) => transition(c, created.id, 'cancelled', { actor: 'system', reason: 'payment provider unavailable' }));
    throw new AppError(502, 'We could not start the payment. You have not been charged. Please try again.', 'payment_unavailable');
  }
}

export async function cancelByCustomer(ctx: Ctx, user: any, transferId: string) {
  const t = await one(ctx.db, 'select * from transfers where id=$1 and user_id=$2', [transferId, user.id]);
  if (!t) throw new AppError(404, 'Transfer not found.');
  if (t.status === 'awaiting_payment') {
    if (t.payment_session_id) await ctx.providers.payments.expireCheckout(t.payment_session_id);
    const moved = await tx(ctx.db, async (c) => {
      const m = await transition(c, t.id, 'cancelled', { actor: 'customer', reason: 'cancelled by customer' });
      if (m) await queueMessage(c, { userId: user.id, channel: 'email', to: user.email, template: 'cancelled', vars: { t: m } });
      return m;
    });
    if (!moved) throw new AppError(409, 'This transfer can no longer be cancelled.');
    return;
  }
  if (['paid', 'screening', 'payout_failed'].includes(t.status)) {
    const ok = await requestRefund(ctx, t.id, 'Cancelled by customer', 'customer');
    if (!ok) throw new AppError(409, 'This transfer can no longer be cancelled.');
    return;
  }
  throw new AppError(409, 'This transfer can no longer be cancelled because the money has been sent.', 'too_late');
}

// ---------------------------------------------------------------- payment events (FR-5.2 to 5.4)

export async function handleCheckout(ctx: Ctx, sessionId: string, eventId: string) {
  const state = await ctx.providers.payments.getCheckout(sessionId); // re-fetch, never trust the webhook body (SR-3)
  const t = await one(ctx.db, 'select * from transfers where payment_session_id=$1', [sessionId]);
  if (!t) { ctx.log.warn({ sessionId }, 'checkout event for unknown transfer'); return; }

  if (state.status === 'paid') {
    await tx(ctx.db, async (c) => {
      if (state.amountMinor !== t.total_minor || state.currency !== t.from_currency) {
        // Charged the wrong amount: never pay out; refund and raise a finance case.
        const m = await transition(c, t.id, 'paid', { actor: 'webhook:payments', providerEventId: eventId, set: { payment_intent_id: state.paymentIntentId } });
        if (!m) return;
        await postings.paymentReceived(c, { ...t, total_minor: state.amountMinor, from_currency: state.currency }, state.paymentIntentId ?? sessionId);
        await c.query(`insert into cases(type, severity, user_id, transfer_id, summary, details) values ('reconciliation','high',$1,$2,$3,$4)`,
          [t.user_id, t.id, 'Amount paid does not match the quote', { expected: [t.total_minor, t.from_currency], paid: [state.amountMinor, state.currency] }]);
        await enqueue(c, 'start_refund', { transferId: t.id, reason: 'Payment amount mismatch', actor: 'system' });
        return;
      }
      const m = await transition(c, t.id, 'paid', { actor: 'webhook:payments', providerEventId: eventId, set: { payment_intent_id: state.paymentIntentId } });
      if (!m) return;
      await postings.paymentReceived(c, m, state.paymentIntentId ?? sessionId);
      const u = await one(c, 'select email from users where id=$1', [t.user_id]);
      await queueMessage(c, { userId: t.user_id, channel: 'email', to: u.email, template: 'payment_received', vars: { t: m } });
      await enqueue(c, 'process_transfer', { transferId: t.id }, { dedupeKey: `process:${t.id}:0` });
    });
  } else if (state.status === 'expired' || state.status === 'failed') {
    await tx(ctx.db, (c) => transition(c, t.id, 'expired', { actor: 'webhook:payments', providerEventId: eventId, reason: `payment ${state.status}` }));
  }
  // 'processing' (delayed methods) and 'open': nothing to do until the provider tells us more.
}

// ---------------------------------------------------------------- screening and payout (FR-6, CR-2)

export async function processTransfer(ctx: Ctx, transferId: string, opts: { released?: boolean } = {}) {
  const t0 = await one(ctx.db, 'select * from transfers where id=$1', [transferId]);
  if (!t0) return;
  if (t0.status === 'paid') {
    await tx(ctx.db, (c) => transition(c, transferId, 'screening', { actor: 'system' }));
  } else if (t0.status !== 'screening') {
    return; // already moved on (replay)
  }
  const t = (await one(ctx.db, 'select * from transfers where id=$1', [transferId]))!;
  const user = (await one(ctx.db, 'select * from users where id=$1', [t.user_id]))!;

  // A payout attempt left in flight by a crash: resolve it instead of paying twice.
  const inflight = await one(ctx.db, `select * from payout_attempts where transfer_id=$1 and attempt=$2 and status='unknown'`, [t.id, t.payout_attempt]);
  if (inflight) {
    await tx(ctx.db, async (c) => {
      const m = await transition(c, t.id, 'payout_unknown', { actor: 'system', reason: 'payout attempt interrupted' });
      if (m) await postings.payoutSent(c, m, inflight.reference);
      await enqueue(c, 'check_payout', { reference: inflight.reference }, { delayMs: 30_000 });
    });
    return;
  }

  if (!opts.released) {
    if (user.status !== 'active') {
      await hold(ctx, t, 'Customer account is restricted', []);
      return;
    }
    const subjects = [
      { subject: 'recipient' as const, name: t.recipient.name, country: t.country },
      ...(t.recipient.resolved_name && t.recipient.resolved_name !== t.recipient.name ? [{ subject: 'recipient' as const, name: t.recipient.resolved_name, country: t.country }] : []),
      { subject: 'sender' as const, name: user.legal_name, country: user.country, dob: user.date_of_birth },
    ];
    const results = [];
    for (const s of subjects) {
      const r = await ctx.providers.screening.screen({ name: s.name, country: s.country, dateOfBirth: (s as any).dob, kind: 'person' });
      await ctx.db.query(
        `insert into screening_results(user_id, transfer_id, subject, name, country, result, provider_ref, matches) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [t.user_id, t.id, s.subject, s.name, s.country, r.result, r.reference, JSON.stringify(r.matches)],
      );
      results.push({ ...s, ...r });
    }
    const confirmed = results.find((r) => r.result === 'confirmed');
    if (confirmed) {
      await tx(ctx.db, async (c) => {
        const m = await transition(c, t.id, 'frozen', { actor: 'system', reason: 'confirmed sanctions match' });
        if (!m) return;
        await c.query(`update users set status='frozen', updated_at=now() where id=$1`, [t.user_id]);
        await c.query(`insert into cases(type, severity, user_id, transfer_id, subject, summary, details) values ('screening','high',$1,$2,$3,$4,$5)`,
          [t.user_id, t.id, confirmed.subject, `Confirmed sanctions match on ${confirmed.subject}: report to the regulator`, { matches: confirmed.matches }]);
        await audit(c, 'system', 'transfer.frozen', `transfer:${t.id}`, { subject: confirmed.subject });
        // No customer message explaining why: avoid tipping off (CR-2.7).
        const u = await one(c, 'select email from users where id=$1', [t.user_id]);
        await queueMessage(c, { userId: t.user_id, channel: 'email', to: u.email, template: 'on_hold', vars: { t: m } });
      });
      return;
    }
    const possible = results.filter((r) => r.result === 'possible');
    const alerts = await evaluate(ctx.db, t, user);
    if (possible.length || shouldHold(alerts)) {
      await hold(ctx, t, possible.length ? 'Possible screening match' : 'Transaction monitoring alert', alerts, possible);
      return;
    }
    if (alerts.length) {
      for (const a of alerts) {
        await ctx.db.query(`insert into cases(type, severity, user_id, transfer_id, subject, summary) values ('monitoring','low',$1,$2,$3,$4)`, [t.user_id, t.id, a.rule, a.summary]);
      }
    }
  }

  await sendPayout(ctx, t);
}

async function hold(ctx: Ctx, t: any, reason: string, alerts: { rule: string; severity: string; summary: string }[], possible: any[] = []) {
  await tx(ctx.db, async (c) => {
    const m = await transition(c, t.id, 'on_hold', { actor: 'system', reason, set: { hold_reason: reason } });
    if (!m) return;
    for (const p of possible) {
      await c.query(`insert into cases(type, severity, user_id, transfer_id, subject, summary, details) values ('screening','high',$1,$2,$3,$4,$5)`,
        [t.user_id, t.id, p.subject, `Possible screening match on ${p.subject} "${p.name}"`, { matches: p.matches }]);
    }
    for (const a of alerts) {
      await c.query(`insert into cases(type, severity, user_id, transfer_id, subject, summary) values ('monitoring',$1,$2,$3,$4,$5)`,
        [a.severity === 'high' ? 'high' : 'medium', t.user_id, t.id, a.rule, a.summary]);
    }
    if (!possible.length && !alerts.length) {
      await c.query(`insert into cases(type, severity, user_id, transfer_id, summary) values ('monitoring','high',$1,$2,$3)`, [t.user_id, t.id, reason]);
    }
    const u = await one(c, 'select email from users where id=$1', [t.user_id]);
    await queueMessage(c, { userId: t.user_id, channel: 'email', to: u.email, template: 'on_hold', vars: { t: m } });
  });
}

async function sendPayout(ctx: Ctx, t: any) {
  // Treasury check (MR-2.2): never send what the float cannot cover; pause the corridor when low.
  const balance = await ctx.providers.payouts.getBalance(t.to_currency);
  const low = (await setting<Record<string, number>>(ctx.db, 'float_low_balance_minor'))[t.to_currency] ?? 0;
  if (balance - t.receive_minor < low) {
    await tx(ctx.db, async (c) => {
      await c.query(`update corridors set enabled=false, paused_reason='Payout float low', updated_by='system', updated_at=now() where country=$1 and enabled`, [t.country]);
      await c.query(
        `insert into cases(type, severity, summary, details)
         select 'reconciliation','high',$1,$2 where not exists (select 1 from cases where status<>'closed' and summary=$1)`,
        [`Payout float low for ${t.to_currency}`, { balance, needed: t.receive_minor, threshold: low }],
      );
    });
    if (balance < t.receive_minor) throw new RetryLater(5 * 60_000, 'float too low');
  }

  const attempt = t.payout_attempt + 1;
  const reference = `${t.reference}-${attempt}`;
  await tx(ctx.db, async (c) => {
    await c.query(`insert into payout_attempts(transfer_id, attempt, reference, status) values ($1,$2,$3,'unknown')`, [t.id, attempt, reference]);
    await c.query('update transfers set payout_attempt=$2, updated_at=now() where id=$1', [t.id, attempt]);
  });
  const user = (await one(ctx.db, 'select legal_name, country, address from users where id=$1', [t.user_id]))!;
  let result;
  try {
    result = await ctx.providers.payouts.createPayout({
      reference, amountMinor: t.receive_minor, currency: t.to_currency, country: t.country,
      bankCode: t.recipient.bank_code, account: t.recipient.account, beneficiaryName: t.recipient.resolved_name ?? t.recipient.name,
      narration: `Zuri ${t.reference}`, sender: { name: user.legal_name, country: user.country, address: user.address },
    });
  } catch (e) {
    result = { status: 'unknown' as const, message: (e as Error).message };
  }

  await tx(ctx.db, async (c) => {
    if (result.status === 'accepted') {
      await c.query(`update payout_attempts set status='sent', provider_id=$2, updated_at=now() where reference=$1`, [reference, result.providerId ?? null]);
      const m = await transition(c, t.id, 'payout_sent', { actor: 'system', set: { payout_provider_ref: result.providerId ?? null } });
      if (m) await postings.payoutSent(c, m, reference);
      await enqueue(c, 'check_payout', { reference }, { delayMs: 10 * 60_000 });
    } else if (result.status === 'unknown') {
      // Never assume failure (FR-6.3): the money may have left. Book it and check the provider.
      const m = await transition(c, t.id, 'payout_unknown', { actor: 'system', reason: result.message });
      if (m) await postings.payoutSent(c, m, reference);
      await enqueue(c, 'check_payout', { reference }, { delayMs: 60_000 });
    } else {
      await c.query(`update payout_attempts set status='failed', failure_code=$2, updated_at=now() where reference=$1`, [reference, result.code]);
      await failPayout(ctx, c, t.id, result.code, result.message, false);
    }
  });
}

/** Apply the provider's view of a payout (from a webhook or a status check). */
export async function handlePayout(ctx: Ctx, reference: string, eventId?: string) {
  const a = await one(ctx.db, 'select * from payout_attempts where reference=$1', [reference]);
  if (!a) { ctx.log.warn({ reference }, 'payout event for unknown reference'); return; }
  const p = await ctx.providers.payouts.getPayout(reference);
  const actor = eventId ? 'webhook:payouts' : 'system:status_check';

  await tx(ctx.db, async (c) => {
    const t = await one(c, 'select * from transfers where id=$1 for update', [a.transfer_id]);
    const current = t.payout_attempt === a.attempt;
    if (p.status === 'succeeded') {
      await c.query(`update payout_attempts set status='succeeded', provider_id=coalesce($2, provider_id), updated_at=now() where id=$1`, [a.id, p.providerId ?? null]);
      if (!current || !['payout_sent', 'payout_unknown'].includes(t.status)) {
        // A payout we stopped tracking succeeded: money may have gone twice. Escalate.
        await c.query(`insert into cases(type, severity, user_id, transfer_id, summary, details) values ('reconciliation','high',$1,$2,$3,$4)`,
          [t.user_id, t.id, 'Payout succeeded for a transfer that was not expecting it', { reference, status: t.status }]);
        return;
      }
      const m = await transition(c, t.id, 'delivered', { actor, providerEventId: eventId, set: { delivered_at: new Date(), payout_provider_ref: p.providerId ?? t.payout_provider_ref } });
      if (!m) return;
      const u = await one(c, 'select email, legal_name from users where id=$1', [t.user_id]);
      await queueMessage(c, { userId: t.user_id, channel: 'email', to: u.email, template: 'delivered', vars: { t: m } });
      if (m.recipient.method === 'mobile_money') {
        await queueMessage(c, { channel: 'sms', to: m.recipient.account, template: 'recipient_delivered', vars: { t: m, sender: (u.legal_name ?? '').split(' ')[0] } });
      }
    } else if (p.status === 'failed') {
      await c.query(`update payout_attempts set status='failed', failure_code=$2, updated_at=now() where id=$1`, [a.id, p.failureCode ?? 'PROVIDER_FAILED']);
      if (!current) return;
      if (['payout_sent', 'payout_unknown'].includes(t.status)) {
        await reverse(c, t.id, 'payout_sent', reference);
        await failPayout(ctx, c, t.id, p.failureCode ?? 'PROVIDER_FAILED', p.failureMessage ?? 'Payout failed', true, eventId);
      }
    } else if (p.status === 'pending') {
      if (t.status === 'payout_unknown') {
        await c.query(`update payout_attempts set status='sent', updated_at=now() where id=$1`, [a.id]);
        await transition(c, t.id, 'payout_sent', { actor, reason: 'provider has the payout' });
      }
      await enqueue(c, 'check_payout', { reference }, { delayMs: 10 * 60_000 });
    } else if (p.status === 'not_found') {
      const ageMs = Date.now() - new Date(a.created_at).getTime();
      if (t.status === 'payout_unknown' && current && ageMs > 15 * 60_000) {
        // The provider never received it: safe to treat as not sent.
        await c.query(`update payout_attempts set status='failed', failure_code='NOT_RECEIVED', updated_at=now() where id=$1`, [a.id]);
        await reverse(c, t.id, 'payout_sent', reference);
        await failPayout(ctx, c, t.id, 'NOT_RECEIVED', 'Payout provider has no record of the payout', true);
      } else if (t.status === 'payout_unknown') {
        await enqueue(c, 'check_payout', { reference }, { delayMs: 2 * 60_000 });
      }
    }
  });
}

async function failPayout(ctx: Ctx, c: PoolClient, transferId: string, code: string, message: string, _wasSent: boolean, eventId?: string) {
  const m = await transition(c, transferId, 'payout_failed', { actor: 'system', providerEventId: eventId, reason: message, set: { failure_code: code, failure_message: message } });
  if (!m) return;
  const u = await one(c, 'select email from users where id=$1', [m.user_id]);
  if (FIXABLE.has(code)) {
    await queueMessage(c, { userId: m.user_id, channel: 'email', to: u.email, template: 'payout_failed_fix', vars: { t: m, reason: FAILURE_TEXT[code] } });
    await enqueue(c, 'auto_refund', { transferId, attempt: m.payout_attempt }, { runAt: new Date(Date.now() + ctx.cfg.payoutFixDays * 86_400_000), dedupeKey: `auto_refund:${transferId}:${m.payout_attempt}` });
  } else {
    await enqueue(c, 'start_refund', { transferId, reason: `Payout failed: ${message}`, actor: 'system' });
  }
}

/** Customer corrects the recipient after a fixable failure (FR-6.4). */
export async function retryWithRecipient(ctx: Ctx, user: any, transferId: string, recipientId: string) {
  await tx(ctx.db, async (c) => {
    const t = await one(c, 'select * from transfers where id=$1 and user_id=$2 for update', [transferId, user.id]);
    if (!t) throw new AppError(404, 'Transfer not found.');
    if (t.status !== 'payout_failed' || !FIXABLE.has(t.failure_code)) throw new AppError(409, 'This transfer cannot be retried.');
    const r = await one(c, 'select * from recipients where id=$1 and user_id=$2 and deleted_at is null', [recipientId, user.id]);
    if (!r || r.country !== t.country) throw new AppError(400, 'Choose a recipient in the same country.');
    const snapshot = { id: r.id, name: r.name, resolved_name: r.resolved_name, bank_code: r.bank_code, bank_name: r.bank_name, account: r.account, account_masked: maskAccount(r.account), method: r.method, country: r.country };
    await c.query('update transfers set recipient=$2, recipient_id=$3, updated_at=now() where id=$1', [t.id, snapshot, r.id]);
    await transition(c, t.id, 'screening', { actor: 'customer', reason: 'recipient corrected' });
    await enqueue(c, 'process_transfer', { transferId: t.id }, { dedupeKey: `process:${t.id}:${t.payout_attempt}` });
  });
}

// ---------------------------------------------------------------- refunds (FR-8, MR-4)

export async function requestRefund(ctx: Ctx, transferId: string, reason: string, actor: string): Promise<boolean> {
  return tx(ctx.db, async (c) => {
    const t = await one(c, 'select * from transfers where id=$1 for update', [transferId]);
    if (!t) return false;
    // Refund only when no payout succeeded (MR-4.2).
    const ok = await one(c, `select 1 from payout_attempts where transfer_id=$1 and status in ('succeeded','sent','unknown')`, [transferId]);
    if (ok) return false;
    const m = await transition(c, transferId, 'refund_pending', { actor, reason });
    if (!m) return false;
    await c.query(`insert into refunds(transfer_id, amount_minor, currency, status, reason, requested_by) values ($1,$2,$3,'requested',$4,$5) on conflict do nothing`,
      [transferId, m.total_minor, m.from_currency, reason, actor]);
    await enqueue(c, 'send_refund', { transferId }, { dedupeKey: `refund:${transferId}` });
    return true;
  });
}

export async function sendRefund(ctx: Ctx, transferId: string) {
  const r = await one(ctx.db, 'select r.*, t.payment_intent_id from refunds r join transfers t on t.id=r.transfer_id where r.transfer_id=$1', [transferId]);
  if (!r || r.status !== 'requested' || r.provider_id) return;
  if (!r.payment_intent_id) throw new Error('No payment to refund');
  const res = await ctx.providers.payments.refund({ paymentIntentId: r.payment_intent_id, amountMinor: r.amount_minor, idempotencyKey: `refund-${r.id}` });
  await ctx.db.query('update refunds set provider_id=$2, updated_at=now() where id=$1', [r.id, res.id]);
  if (res.status !== 'pending') await handleRefund(ctx, res.id);
  else await enqueue(ctx.db, 'check_refund', { refundId: res.id }, { delayMs: 60 * 60_000 });
}

export async function handleRefund(ctx: Ctx, providerRefundId: string, eventId?: string) {
  const r = await one(ctx.db, 'select * from refunds where provider_id=$1', [providerRefundId]);
  if (!r) return;
  const s = await ctx.providers.payments.getRefund(providerRefundId);
  if (s.status === 'pending') { await enqueue(ctx.db, 'check_refund', { refundId: providerRefundId }, { delayMs: 60 * 60_000 }); return; }
  await tx(ctx.db, async (c) => {
    if (s.status === 'succeeded') {
      await c.query(`update refunds set status='succeeded', updated_at=now() where id=$1`, [r.id]);
      const m = await transition(c, r.transfer_id, 'refunded', { actor: eventId ? 'webhook:payments' : 'system', providerEventId: eventId });
      if (!m) return;
      await postings.refunded(c, m, providerRefundId);
      const u = await one(c, 'select email from users where id=$1', [m.user_id]);
      await queueMessage(c, { userId: m.user_id, channel: 'email', to: u.email, template: 'refunded', vars: { t: m } });
    } else {
      await c.query(`update refunds set status='failed', updated_at=now() where id=$1`, [r.id]);
      await c.query(`insert into cases(type, severity, transfer_id, summary) values ('reconciliation','high',$1,'Refund failed at the payment provider')`, [r.transfer_id]);
    }
  });
}

// ---------------------------------------------------------------- timers

export async function expireTransfer(ctx: Ctx, transferId: string) {
  const t = await one(ctx.db, 'select * from transfers where id=$1', [transferId]);
  if (!t || t.status !== 'awaiting_payment') return;
  if (t.payment_session_id) {
    const s = await ctx.providers.payments.getCheckout(t.payment_session_id);
    if (s.status === 'paid') return handleCheckout(ctx, t.payment_session_id, 'expiry-check');
    if (s.status === 'processing') { await enqueue(ctx.db, 'expire_transfer', { transferId }, { delayMs: 6 * 3_600_000 }); return; }
    await ctx.providers.payments.expireCheckout(t.payment_session_id);
  }
  await tx(ctx.db, (c) => transition(c, transferId, 'expired', { actor: 'system', reason: 'not paid in time' }));
}

export async function autoRefund(ctx: Ctx, transferId: string, attempt: number) {
  const t = await one(ctx.db, 'select status, payout_attempt from transfers where id=$1', [transferId]);
  if (t?.status === 'payout_failed' && t.payout_attempt === attempt) await requestRefund(ctx, transferId, 'Recipient details not corrected in time', 'system');
}

/** MR-3.4: alert on transfers stuck longer than their time limit. */
export async function stuckSweep(ctx: Ctx) {
  const limits: Partial<Record<Status, string>> = { paid: '30 minutes', screening: '30 minutes', payout_unknown: '15 minutes', payout_sent: '24 hours', refund_pending: '2 days' };
  for (const [status, age] of Object.entries(limits)) {
    const rows = await many(ctx.db, `select id, user_id, reference from transfers where status=$1 and status_changed_at < now() - $2::interval`, [status, age]);
    for (const t of rows) {
      const summary = `Transfer ${t.reference} stuck in ${status} for over ${age}`;
      const r = await ctx.db.query(
        `insert into cases(type, severity, user_id, transfer_id, summary) select 'reconciliation','high',$1,$2,$3
         where not exists (select 1 from cases where transfer_id=$2 and summary=$3) returning id`,
        [t.user_id, t.id, summary],
      );
      if (r.rowCount) ctx.log.error({ transfer: t.id, status }, 'transfer stuck');
    }
  }
  // Payouts with no answer: ask the provider again.
  const unknown = await many(ctx.db, `select pa.reference from payout_attempts pa join transfers t on t.id=pa.transfer_id and t.payout_attempt=pa.attempt where t.status in ('payout_unknown','payout_sent') and pa.updated_at < now() - interval '5 minutes'`);
  for (const u of unknown) await enqueue(ctx.db, 'check_payout', { reference: u.reference }, { dedupeKey: `check:${u.reference}:${Math.floor(Date.now() / 300_000)}` });
}
