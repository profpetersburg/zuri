// Customer API.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, type Ctx } from '../context.ts';
import { many, one, tx } from '../db/pool.ts';
import { queueMessage } from '../messages.ts';
import { checkCode, loadSession, revokeSession, sendCode, signInUser } from '../domain/auth.ts';
import { setting } from '../domain/config.ts';
import { startKyc } from '../domain/kyc.ts';
import { limitsFor } from '../domain/limits.ts';
import { CURRENCIES, DESTINATIONS, SEND_CURRENCIES, SENDING_COUNTRIES, formatMinor, rateToString } from '../domain/money.ts';
import { rateTable } from '../domain/rates.ts';
import { addRecipient, deleteRecipient, listRecipients, lookupAccount, updateRecipient } from '../domain/recipients.ts';
import { cancelByCustomer, createQuote, createTransfer, customerView, retryWithRecipient } from '../domain/transfers.ts';
import { COOKIE, cookieOpts } from './app.ts';

const email = z.string().trim().toLowerCase().email().max(200);
const uuid = z.string().uuid();
const method = z.enum(['bank', 'mobile_money']);
const country = z.string().refine((c) => !!DESTINATIONS[c], 'unsupported country');

export async function customerRoutes(app: FastifyInstance, ctx: Ctx) {
  const meta = (req: FastifyRequest) => ({ ua: req.headers['user-agent'], ip: req.ip });

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const s = await loadSession(ctx, req.cookies[COOKIE.user], 'user');
    if (!s) return reply.code(401).send({ error: 'Please sign in.', code: 'signed_out' });
    const u = await one(ctx.db, 'select * from users where id=$1', [s.user_id]);
    if (!u || u.status === 'closed') return reply.code(401).send({ error: 'Please sign in.', code: 'signed_out' });
    req.session = s; req.user = u;
  };
  const authed = { preHandler: auth };
  const strict = (max: number) => ({ config: { rateLimit: { max, timeWindow: '15 minutes' } } });

  const setSession = (reply: FastifyReply, token: string) => reply.setCookie(COOKIE.user, token, cookieOpts(ctx));

  // ---------------- public config and rates
  app.get('/api/config', async () => ({
    mode: ctx.cfg.mode,
    oidc: ctx.cfg.mode === 'live' ? { issuer: ctx.cfg.get('OIDC_ISSUER'), clientId: ctx.cfg.get('OIDC_CLIENT_ID'), audience: ctx.cfg.get('OIDC_AUDIENCE') } : null,
    termsVersion: await setting(ctx.db, 'terms_version'),
    destinations: Object.entries(DESTINATIONS).map(([code, d]) => ({ code, ...d, decimals: CURRENCIES[d.currency]!.decimals, payoutDecimals: CURRENCIES[d.currency]!.payoutDecimals })),
    sendingCountries: SENDING_COUNTRIES,
    corridors: await many(ctx.db, 'select country, method, enabled from corridors'),
  }));

  app.get('/api/rates', async (req) => {
    const { from } = z.object({ from: z.enum(SEND_CURRENCIES) }).parse(req.query);
    return rateTable(ctx, from);
  });

  // ---------------- sign-in (FR-1)
  app.post('/api/auth/code', strict(10), async (req) => {
    if (ctx.cfg.mode === 'live') throw new AppError(404, 'Not found');
    const b = z.object({ email }).parse(req.body);
    return { sent: true, ...(await sendCode(ctx, b.email, 'login', 'email')) };
  });

  app.post('/api/auth/verify', strict(20), async (req, reply) => {
    if (ctx.cfg.mode === 'live') throw new AppError(404, 'Not found');
    const b = z.object({ email, code: z.string().trim() }).parse(req.body);
    await checkCode(ctx, b.email, 'login', b.code);
    const { token } = await signInUser(ctx, b.email, meta(req));
    setSession(reply, token);
    return { ok: true };
  });

  app.post('/api/auth/oidc', strict(20), async (req, reply) => {
    if (!ctx.providers.identity) throw new AppError(404, 'Not found');
    const b = z.object({ idToken: z.string().min(20).max(5000) }).parse(req.body);
    let id;
    try { id = await ctx.providers.identity.verifyIdToken(b.idToken); }
    catch { throw new AppError(401, 'Sign-in failed. Please try again.', 'bad_token'); }
    const { token } = await signInUser(ctx, id.email, meta(req));
    setSession(reply, token);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const t = req.cookies[COOKIE.user];
    if (t) await revokeSession(ctx, t);
    reply.clearCookie(COOKIE.user, { path: '/' });
    return { ok: true };
  });

  app.post('/api/auth/logout-all', authed, async (req, reply) => {
    await ctx.db.query('update sessions set revoked_at=now() where user_id=$1 and revoked_at is null', [req.user.id]);
    reply.clearCookie(COOKIE.user, { path: '/' });
    return { ok: true };
  });

  // Step-up: a fresh SMS code to the verified phone before paying or adding a recipient (FR-1.3).
  app.post('/api/auth/step-up/start', { ...authed, ...strict(10) }, async (req) => {
    if (!req.user.phone_verified_at) throw new AppError(409, 'Verify your mobile number first.', 'phone_required');
    return { sent: true, ...(await sendCode(ctx, req.user.phone, 'step_up', 'sms', req.user.id)) };
  });
  app.post('/api/auth/step-up/verify', { ...authed, ...strict(20) }, async (req) => {
    const b = z.object({ code: z.string().trim() }).parse(req.body);
    await checkCode(ctx, req.user.phone, 'step_up', b.code);
    await ctx.db.query('update sessions set stepped_up_at=now() where id=$1', [req.session.id]);
    return { ok: true };
  });

  // ---------------- profile (FR-1.5, FR-1.6)
  const steppedUp = (s: any) => !!s.stepped_up_at && Date.now() - new Date(s.stepped_up_at).getTime() < ctx.cfg.stepUpMinutes * 60_000;

  app.get('/api/me', authed, async (req) => {
    const u = req.user;
    const limits = u.home_currency && u.kyc_status === 'approved' ? await limitsFor(ctx.db, u) : null;
    const termsVersion = await setting(ctx.db, 'terms_version');
    const next = !u.legal_name || u.terms_version !== termsVersion ? 'profile' : !u.phone_verified_at ? 'phone' : u.kyc_status !== 'approved' ? 'kyc' : null;
    return {
      email: u.email, phone: u.phone, phoneVerified: !!u.phone_verified_at,
      legalName: u.legal_name, dateOfBirth: u.date_of_birth, address: u.address, country: u.country, homeCurrency: u.home_currency,
      kycStatus: u.kyc_status, kycTier: u.kyc_tier, status: u.status, limits, next, steppedUp: steppedUp(req.session),
      termsVersion, termsAccepted: u.terms_version === termsVersion,
    };
  });

  app.put('/api/me/profile', authed, async (req) => {
    const b = z.object({
      legalName: z.string().trim().min(3).max(120).regex(/\S+\s+\S+/, 'enter your first and last name'),
      dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      address: z.object({ line1: z.string().trim().min(2).max(120), line2: z.string().trim().max(120).optional(), city: z.string().trim().min(2).max(80), postcode: z.string().trim().min(2).max(20) }),
      country: z.string().refine((c) => !!SENDING_COUNTRIES[c], 'Zuri is not available where you live yet'),
      acceptTerms: z.literal(true),
    }).parse(req.body);
    const dob = new Date(b.dateOfBirth + 'T00:00:00Z');
    const age = (Date.now() - dob.getTime()) / (365.25 * 86_400_000);
    if (!(age >= 18 && age < 120)) throw new AppError(400, 'You must be 18 or older to use Zuri.', 'underage');
    const u = req.user;
    const verified = u.kyc_status === 'approved' || u.kyc_status === 'pending';
    if (verified && (b.legalName !== u.legal_name || b.dateOfBirth !== u.date_of_birth || b.country !== u.country)) {
      throw new AppError(409, 'Your name, date of birth and country are verified. Contact support to change them.', 'locked');
    }
    const termsVersion = await setting(ctx.db, 'terms_version');
    await ctx.db.query(
      `update users set legal_name=$2, date_of_birth=$3, address=$4, country=$5, home_currency=$6, terms_version=$7,
         terms_accepted_at=case when terms_version is distinct from $7 then now() else terms_accepted_at end, updated_at=now() where id=$1`,
      [u.id, b.legalName, b.dateOfBirth, b.address, b.country, SENDING_COUNTRIES[b.country], termsVersion],
    );
    return { ok: true };
  });

  app.post('/api/me/phone/start', { ...authed, ...strict(5) }, async (req) => {
    const b = z.object({ phone: z.string().transform((p) => p.replace(/[\s\-()]/g, '').replace(/^\+/, '')).pipe(z.string().regex(/^[1-9]\d{7,14}$/, 'enter your number in international format, e.g. +44 7700 900123')) }).parse(req.body);
    if (req.user.phone_verified_at && !steppedUp(req.session)) throw new AppError(401, 'Confirm it is you with the code we text you.', 'step_up_required');
    await ctx.db.query('update users set phone=$2, phone_verified_at=null, updated_at=now() where id=$1', [req.user.id, b.phone]);
    return { sent: true, ...(await sendCode(ctx, b.phone, 'phone', 'sms', req.user.id)) };
  });
  app.post('/api/me/phone/verify', { ...authed, ...strict(20) }, async (req) => {
    const b = z.object({ code: z.string().trim() }).parse(req.body);
    if (!req.user.phone) throw new AppError(409, 'Add a phone number first.');
    await checkCode(ctx, req.user.phone, 'phone', b.code);
    await ctx.db.query('update users set phone_verified_at=now(), updated_at=now() where id=$1', [req.user.id]);
    await ctx.db.query('update sessions set stepped_up_at=now() where id=$1', [req.session.id]);
    return { ok: true };
  });

  app.post('/api/kyc/session', authed, async (req) => startKyc(ctx, req.user));

  app.get('/api/me/export', authed, async (req, reply) => {
    const id = req.user.id;
    const data = {
      exportedAt: new Date().toISOString(),
      profile: await one(ctx.db, 'select email, phone, legal_name, date_of_birth, address, country, kyc_status, kyc_tier, created_at, terms_version, terms_accepted_at from users where id=$1', [id]),
      recipients: await many(ctx.db, 'select name, nickname, country, method, bank_name, account, created_at, deleted_at from recipients where user_id=$1', [id]),
      transfers: (await many(ctx.db, 'select * from transfers where user_id=$1 order by created_at', [id])).map(customerView),
      messages: await many(ctx.db, 'select channel, template, subject, body, created_at from messages where user_id=$1 order by created_at', [id]),
      sessions: await many(ctx.db, 'select created_at, last_seen_at, revoked_at, user_agent, ip from sessions where user_id=$1 order by created_at', [id]),
    };
    reply.header('Content-Disposition', 'attachment; filename="zuri-data.json"');
    return data;
  });

  app.post('/api/me/close', authed, async (req, reply) => {
    if (!steppedUp(req.session)) throw new AppError(401, 'Confirm it is you with the code we text you.', 'step_up_required');
    const open = await one(ctx.db, `select count(*)::int n from transfers where user_id=$1 and status not in ('delivered','refunded','expired','cancelled','frozen')`, [req.user.id]);
    if (open.n) throw new AppError(409, 'You have transfers in progress. Close your account once they finish.', 'open_transfers');
    await tx(ctx.db, async (c) => {
      // Records are kept for the legal retention period (CR-5.1); the account is closed and signed out.
      await c.query(`update users set status='closed', closed_at=now(), updated_at=now() where id=$1`, [req.user.id]);
      await c.query('update sessions set revoked_at=now() where user_id=$1 and revoked_at is null', [req.user.id]);
      await c.query('update rate_alerts set triggered_at=now() where user_id=$1 and triggered_at is null', [req.user.id]);
    });
    reply.clearCookie(COOKIE.user, { path: '/' });
    return { ok: true };
  });

  // ---------------- recipients (FR-3)
  app.get('/api/banks', authed, async (req) => {
    const q = z.object({ country }).parse(req.query);
    return ctx.providers.payouts.listBanks(q.country);
  });
  const recipientBody = z.object({ name: z.string().max(120), nickname: z.string().max(40).optional(), country, method, bankCode: z.string().min(1).max(40), account: z.string().min(4).max(40), confirmMismatch: z.boolean().optional() });
  app.post('/api/recipients/lookup', { ...authed, ...strict(30) }, async (req) => {
    const b = recipientBody.omit({ name: true, nickname: true, confirmMismatch: true }).parse(req.body);
    const r = await lookupAccount(ctx, b);
    return { holderName: r.holderName, bankName: r.bankName };
  });
  app.get('/api/recipients', authed, async (req) => listRecipients(ctx, req.user.id));
  app.post('/api/recipients', { ...authed, ...strict(30) }, async (req, reply) => {
    if (!steppedUp(req.session)) throw new AppError(401, 'Confirm it is you with the code we text you.', 'step_up_required');
    const r = await addRecipient(ctx, req.user.id, recipientBody.parse(req.body));
    return reply.code(201).send(r);
  });
  app.patch('/api/recipients/:id', authed, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return updateRecipient(ctx, req.user.id, id, z.object({ nickname: z.string().max(40).nullable().optional() }).parse(req.body));
  });
  app.delete('/api/recipients/:id', authed, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await deleteRecipient(ctx, req.user.id, id);
    return { ok: true };
  });

  // ---------------- quotes and transfers (FR-4, FR-5, FR-7)
  app.post('/api/quotes', { ...authed, ...strict(120) }, async (req) => {
    const b = z.object({ country, method, sendAmount: z.string().max(20).optional(), receiveAmount: z.string().max(20).optional() })
      .refine((x) => (x.sendAmount === undefined) !== (x.receiveAmount === undefined), 'give either sendAmount or receiveAmount').parse(req.body);
    return createQuote(ctx, req.user, b);
  });

  app.post('/api/transfers', { ...authed, ...strict(20) }, async (req, reply) => {
    const b = z.object({ quoteId: uuid, recipientId: uuid }).parse(req.body);
    return reply.code(201).send(await createTransfer(ctx, req.user, req.session, b));
  });

  app.get('/api/transfers', authed, async (req) => {
    const q = z.object({ before: z.string().datetime().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }).parse(req.query);
    const rows = await many(ctx.db, `select * from transfers where user_id=$1 and ($2::timestamptz is null or created_at < $2) order by created_at desc limit $3`, [req.user.id, q.before ?? null, q.limit]);
    return rows.map(customerView);
  });

  app.get('/api/transfers/statement.csv', authed, async (req, reply) => {
    const q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
    const rows = await many(ctx.db, `select * from transfers where user_id=$1 and created_at >= $2::date and created_at < $3::date + 1 order by created_at`, [req.user.id, q.from, q.to]);
    const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""').replace(/^[=+\-@]/, "'$&")}"`;
    const lines = [['Date', 'Reference', 'Recipient', 'Status', 'Sent', 'Fee', 'Total paid', 'Currency', 'Rate', 'Received', 'Receive currency'].map(cell).join(',')];
    for (const t of rows) lines.push([new Date(t.created_at).toISOString(), t.reference, t.recipient.name, t.status, formatMinor(t.send_minor, t.from_currency), formatMinor(t.fee_minor, t.from_currency), formatMinor(t.total_minor, t.from_currency), t.from_currency, rateToString(t.rate_e8), formatMinor(t.receive_minor, t.to_currency), t.to_currency].map(cell).join(','));
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="zuri-statement-${q.from}-to-${q.to}.csv"`);
    return lines.join('\r\n') + '\r\n';
  });

  const ownTransfer = async (req: FastifyRequest) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const t = await one(ctx.db, 'select * from transfers where id=$1 and user_id=$2', [id, req.user.id]);
    if (!t) throw new AppError(404, 'Transfer not found.');
    return t;
  };

  const CUSTOMER_STATUS: Record<string, string> = {
    awaiting_payment: 'Waiting for your payment', paid: 'Payment received', screening: 'Checking and sending', on_hold: 'Being reviewed',
    payout_sent: 'Sent to recipient', payout_unknown: 'Sent to recipient', delivered: 'Delivered', payout_failed: 'Could not deliver',
    refund_pending: 'Refunding', refunded: 'Refunded', expired: 'Expired, not paid', cancelled: 'Cancelled', frozen: 'Being reviewed',
  };

  app.get('/api/transfers/:id', authed, async (req) => {
    const t = await ownTransfer(req);
    const events = await many(ctx.db, 'select to_status, at from transfer_events where transfer_id=$1 order by id', [t.id]);
    const timeline: { label: string; at: string }[] = [];
    for (const e of events) {
      const label = CUSTOMER_STATUS[e.to_status]!;
      if (timeline.at(-1)?.label !== label) timeline.push({ label, at: e.at });
    }
    return { ...customerView(t), timeline, paymentUrl: t.status === 'awaiting_payment' ? t.payment_url : null, payoutReference: t.payout_provider_ref };
  });

  app.get('/api/transfers/:id/receipt', authed, async (req) => {
    const t = await ownTransfer(req);
    const u = req.user;
    return {
      ...customerView(t), sender: { name: u.legal_name, address: u.address, country: u.country },
      recipient: t.recipient.name, recipientBank: t.recipient.bank_name, recipientAccount: t.recipient.account_masked,
      payoutReference: t.payout_provider_ref, provider: 'Zuri', support: 'support@zuri.example',
      rights: 'You can cancel for a full refund until the money is sent to the recipient. If something goes wrong, contact us; we reply to complaints within 15 business days.',
    };
  });

  app.post('/api/transfers/:id/cancel', authed, async (req) => {
    const t = await ownTransfer(req);
    await cancelByCustomer(ctx, req.user, t.id);
    return customerView((await one(ctx.db, 'select * from transfers where id=$1', [t.id]))!);
  });

  app.post('/api/transfers/:id/retry', authed, async (req) => {
    const t = await ownTransfer(req);
    if (!steppedUp(req.session)) throw new AppError(401, 'Confirm it is you with the code we text you.', 'step_up_required');
    const b = z.object({ recipientId: uuid }).parse(req.body);
    await retryWithRecipient(ctx, req.user, t.id, b.recipientId);
    return { ok: true };
  });

  app.post('/api/transfers/:id/complaint', { ...authed, ...strict(5) }, async (req, reply) => {
    const t = await ownTransfer(req);
    const b = z.object({ message: z.string().trim().min(10).max(4000) }).parse(req.body);
    const due = addBusinessDays(new Date(), 15);
    const c = await tx(ctx.db, async (c) => {
      const row = await one(c, 'insert into complaints(user_id, transfer_id, message, due_at) values ($1,$2,$3,$4) returning *', [req.user.id, t.id, b.message, due]);
      await c.query(`insert into cases(type, severity, user_id, transfer_id, summary, details) values ('complaint','medium',$1,$2,$3,$4)`, [req.user.id, t.id, `Complaint about ${t.reference}`, { complaint: row.id }]);
      await queueMessage(c, { userId: req.user.id, channel: 'email', to: req.user.email, template: 'complaint_ack', vars: { ref: row.id.slice(0, 8).toUpperCase(), due: due.toDateString() } });
      return row;
    });
    return reply.code(201).send({ id: c.id, dueAt: c.due_at });
  });

  // ---------------- rate alerts (FR-4.8)
  app.get('/api/rate-alerts', authed, async (req) =>
    (await many(ctx.db, 'select * from rate_alerts where user_id=$1 order by created_at desc limit 20', [req.user.id])).map((a) => ({ id: a.id, fromCurrency: a.from_currency, country: a.country, targetRateE8: String(a.target_rate_e8), triggeredAt: a.triggered_at })));
  app.post('/api/rate-alerts', authed, async (req, reply) => {
    const b = z.object({ country, targetRate: z.string().regex(/^\d{1,7}(\.\d{1,6})?$/) }).parse(req.body);
    if (!req.user.home_currency) throw new AppError(409, 'Complete your profile first.');
    const n = await one(ctx.db, 'select count(*)::int n from rate_alerts where user_id=$1 and triggered_at is null', [req.user.id]);
    if (n.n >= 10) throw new AppError(409, 'You can have up to 10 active alerts.');
    const [whole, frac = ''] = b.targetRate.split('.');
    const e8 = Number(BigInt(whole!) * 100_000_000n + BigInt((frac + '00000000').slice(0, 8)));
    const a = await one(ctx.db, 'insert into rate_alerts(user_id, from_currency, country, target_rate_e8) values ($1,$2,$3,$4) returning id', [req.user.id, req.user.home_currency, b.country, e8]);
    return reply.code(201).send({ id: a.id });
  });
  app.delete('/api/rate-alerts/:id', authed, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await ctx.db.query('delete from rate_alerts where id=$1 and user_id=$2', [id, req.user.id]);
    return { ok: true };
  });
}

export function addBusinessDays(d: Date, n: number) {
  const r = new Date(d);
  while (n > 0) { r.setUTCDate(r.getUTCDate() + 1); const w = r.getUTCDay(); if (w !== 0 && w !== 6) n--; }
  return r;
}
