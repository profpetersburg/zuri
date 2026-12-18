// Back-office API (staff console). Every action is role-checked and written to the audit log.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, type Ctx } from '../context.ts';
import { many, one, tx } from '../db/pool.ts';
import { enqueue } from '../jobs.ts';
import { audit } from '../audit.ts';
import { checkCode, createSession, loadSession, revokeSession, sendCode } from '../domain/auth.ts';
import { setting } from '../domain/config.ts';
import { decideCase } from '../domain/compliance.ts';
import { DESTINATIONS, SEND_CURRENCIES } from '../domain/money.ts';
import { reconcileDay } from '../domain/reconcile.ts';
import { transition } from '../domain/transitions.ts';
import { requestRefund } from '../domain/transfers.ts';
import { COOKIE, cookieOpts } from './app.ts';

type Role = 'support' | 'compliance' | 'mlro' | 'finance' | 'admin';
const READ_CUSTOMERS: Role[] = ['support', 'compliance', 'mlro', 'finance'];
const uuid = z.string().uuid();

const maskEmail = (e: string) => e.replace(/^(.).*(@.*)$/, '$1•••$2');

export async function adminRoutes(app: FastifyInstance, ctx: Ctx) {
  const staffAuth = (roles: Role[]) => async (req: FastifyRequest, reply: FastifyReply) => {
    const s = await loadSession(ctx, req.cookies[COOKIE.staff], 'staff');
    if (!s) return reply.code(401).send({ error: 'Please sign in.', code: 'signed_out' });
    const st = await one(ctx.db, 'select * from staff where id=$1 and active', [s.staff_id]);
    if (!st) return reply.code(401).send({ error: 'Please sign in.', code: 'signed_out' });
    if (!roles.includes(st.role)) return reply.code(403).send({ error: 'Your role cannot do this.', code: 'forbidden' });
    req.staff = st;
  };
  const as = (...roles: Role[]) => ({ preHandler: staffAuth(roles) });
  const actor = (req: FastifyRequest) => `staff:${req.staff.id}`;
  const log = (req: FastifyRequest, action: string, target: string | null, details: Record<string, unknown> = {}) => audit(ctx.db, actor(req), action, target, details, req.ip);
  const ALL: Role[] = ['support', 'compliance', 'mlro', 'finance', 'admin'];

  // ---------------- staff sign-in (SSO via the identity provider in live; email code in sandbox)
  app.post('/api/admin/auth/code', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req) => {
    if (ctx.cfg.mode === 'live') throw new AppError(404, 'Not found');
    const b = z.object({ email: z.string().trim().toLowerCase().email() }).parse(req.body);
    const st = await one(ctx.db, 'select id from staff where email=$1 and active', [b.email]);
    if (!st) return { sent: true }; // do not reveal who is staff
    return { sent: true, ...(await sendCode(ctx, b.email, 'staff_login', 'email')) };
  });
  app.post('/api/admin/auth/verify', { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } }, async (req, reply) => {
    if (ctx.cfg.mode === 'live') throw new AppError(404, 'Not found');
    const b = z.object({ email: z.string().trim().toLowerCase().email(), code: z.string() }).parse(req.body);
    await checkCode(ctx, b.email, 'staff_login', b.code);
    const st = await one(ctx.db, 'select * from staff where email=$1 and active', [b.email]);
    if (!st) throw new AppError(403, 'Not a staff account.');
    reply.setCookie(COOKIE.staff, await createSession(ctx, { staffId: st.id }, { ua: req.headers['user-agent'], ip: req.ip }), cookieOpts(ctx));
    await audit(ctx.db, `staff:${st.id}`, 'staff.sign_in', null, {}, req.ip);
    return { ok: true };
  });
  app.post('/api/admin/auth/oidc', async (req, reply) => {
    if (!ctx.providers.identity) throw new AppError(404, 'Not found');
    const b = z.object({ idToken: z.string() }).parse(req.body);
    const id = await ctx.providers.identity.verifyIdToken(b.idToken).catch(() => { throw new AppError(401, 'Sign-in failed.'); });
    const st = await one(ctx.db, 'select * from staff where email=$1 and active', [id.email]);
    if (!st) throw new AppError(403, 'Not a staff account.');
    reply.setCookie(COOKIE.staff, await createSession(ctx, { staffId: st.id }, { ua: req.headers['user-agent'], ip: req.ip }), cookieOpts(ctx));
    await audit(ctx.db, `staff:${st.id}`, 'staff.sign_in', null, {}, req.ip);
    return { ok: true };
  });
  app.post('/api/admin/auth/logout', async (req, reply) => {
    const t = req.cookies[COOKIE.staff];
    if (t) await revokeSession(ctx, t);
    reply.clearCookie(COOKIE.staff, { path: '/' });
    return { ok: true };
  });
  app.get('/api/admin/me', as(...ALL), async (req) => ({ id: req.staff.id, name: req.staff.name, email: req.staff.email, role: req.staff.role }));

  // ---------------- cases
  app.get('/api/admin/cases', as('support', 'compliance', 'mlro', 'finance'), async (req) => {
    const q = z.object({ status: z.enum(['open', 'closed']).default('open'), type: z.string().optional() }).parse(req.query);
    return many(ctx.db,
      `select k.*, t.reference, t.status as transfer_status, t.send_minor, t.from_currency, u.legal_name, u.email,
              f.name as first_decision_by_name
       from cases k left join transfers t on t.id=k.transfer_id left join users u on u.id=k.user_id left join staff f on f.id=k.first_decision_by
       where (case when $1='open' then k.status <> 'closed' else k.status='closed' end) and ($2::text is null or k.type=$2)
       order by case k.severity when 'high' then 0 when 'medium' then 1 else 2 end, k.created_at limit 200`,
      [q.status, q.type ?? null]);
  });
  app.post('/api/admin/cases/:id/decide', as('compliance', 'mlro', 'finance'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ decision: z.enum(['release', 'confirm', 'dismiss', 'reject']), reason: z.string().max(2000) }).parse(req.body);
    return decideCase(ctx, req.staff, id, b.decision, b.reason, req.ip);
  });

  // ---------------- customers
  app.get('/api/admin/customers', as(...READ_CUSTOMERS), async (req) => {
    const q = z.object({ q: z.string().trim().min(2).max(100) }).parse(req.query);
    await log(req, 'customer.search', null, { q: q.q });
    return many(ctx.db,
      `select id, email, legal_name, country, kyc_status, kyc_tier, status, risk_level, created_at from users
       where email ilike $1 or legal_name ilike $1 or id::text = $2 limit 50`, [`%${q.q}%`, q.q]);
  });
  app.get('/api/admin/customers/:id', as(...READ_CUSTOMERS), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const u = await one(ctx.db, 'select * from users where id=$1', [id]);
    if (!u) throw new AppError(404, 'Not found');
    await log(req, 'customer.view', `user:${id}`);
    return {
      user: { ...u, kyc_ref: undefined },
      recipients: await many(ctx.db, 'select id, name, resolved_name, country, method, bank_name, account, deleted_at, created_at from recipients where user_id=$1 order by created_at desc', [id]),
      transfers: await many(ctx.db, 'select id, reference, status, send_minor, from_currency, receive_minor, to_currency, created_at from transfers where user_id=$1 order by created_at desc limit 100', [id]),
      cases: await many(ctx.db, 'select id, type, severity, summary, status, outcome, created_at from cases where user_id=$1 order by created_at desc', [id]),
      screening: await many(ctx.db, 'select subject, name, result, matches, created_at from screening_results where user_id=$1 order by created_at desc limit 50', [id]),
      sessions: await many(ctx.db, 'select created_at, last_seen_at, revoked_at, user_agent, ip from sessions where user_id=$1 order by created_at desc limit 20', [id]),
      messages: await many(ctx.db, 'select channel, template, subject, status, created_at from messages where user_id=$1 order by created_at desc limit 50', [id]),
    };
  });
  app.post('/api/admin/customers/:id/status', as('compliance', 'mlro'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ status: z.enum(['active', 'frozen']), reason: z.string().min(5).max(2000) }).parse(req.body);
    await tx(ctx.db, async (c) => {
      const r = await c.query(`update users set status=$2, updated_at=now() where id=$1 and status <> 'closed'`, [id, b.status]);
      if (!r.rowCount) throw new AppError(404, 'Customer not found or closed.');
      if (b.status === 'frozen') await c.query('update sessions set revoked_at=now() where user_id=$1 and revoked_at is null', [id]);
      await audit(c, actor(req), `customer.${b.status === 'frozen' ? 'freeze' : 'unfreeze'}`, `user:${id}`, { reason: b.reason }, req.ip);
    });
    return { ok: true };
  });
  app.post('/api/admin/customers/:id/tier', as('mlro'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ tier: z.number().int().min(1).max(2), reason: z.string().min(5) }).parse(req.body);
    await ctx.db.query('update users set kyc_tier=$2, updated_at=now() where id=$1', [id, b.tier]);
    await log(req, 'customer.tier', `user:${id}`, b);
    return { ok: true };
  });

  // ---------------- transfers
  app.get('/api/admin/transfers', as(...READ_CUSTOMERS), async (req) => {
    const q = z.object({ q: z.string().trim().max(100).optional(), status: z.string().optional() }).parse(req.query);
    return many(ctx.db,
      `select t.id, t.reference, t.status, t.send_minor, t.total_minor, t.from_currency, t.receive_minor, t.to_currency, t.country,
              t.created_at, t.status_changed_at, u.email, u.legal_name
       from transfers t join users u on u.id=t.user_id
       where ($1::text is null or t.reference ilike $1 or u.email ilike $1 or t.id::text=$2) and ($3::text is null or t.status=$3)
       order by t.created_at desc limit 100`,
      [q.q ? `%${q.q}%` : null, q.q ?? '', q.status ?? null]);
  });
  app.get('/api/admin/transfers/:id', as(...READ_CUSTOMERS), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const t = await one(ctx.db, 'select t.*, u.email, u.legal_name from transfers t join users u on u.id=t.user_id where t.id=$1', [id]);
    if (!t) throw new AppError(404, 'Not found');
    await log(req, 'transfer.view', `transfer:${id}`);
    return {
      transfer: t,
      events: await many(ctx.db, 'select * from transfer_events where transfer_id=$1 order by id', [id]),
      ledger: await many(ctx.db, 'select p.kind, p.external_ref, p.created_at, e.account, e.currency, e.amount_minor from postings p join ledger_entries e on e.posting_id=p.id where p.transfer_id=$1 order by p.created_at, e.id', [id]),
      payoutAttempts: await many(ctx.db, 'select * from payout_attempts where transfer_id=$1 order by attempt', [id]),
      refunds: await many(ctx.db, 'select * from refunds where transfer_id=$1', [id]),
      cases: await many(ctx.db, 'select * from cases where transfer_id=$1 order by created_at', [id]),
      screening: await many(ctx.db, 'select * from screening_results where transfer_id=$1 order by created_at', [id]),
    };
  });
  app.post('/api/admin/transfers/:id/refund', as('support', 'finance', 'mlro'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);
    const t = await one(ctx.db, 'select total_minor, status from transfers where id=$1', [id]);
    if (!t) throw new AppError(404, 'Not found');
    if (t.status === 'on_hold') throw new AppError(409, 'Held transfers are decided in the compliance queue.');
    if (req.staff.role === 'support' && t.total_minor > (await setting<number>(ctx.db, 'support_refund_limit_minor'))) throw new AppError(403, 'Above your refund limit; ask finance.');
    const ok = await requestRefund(ctx, id, b.reason, actor(req));
    if (!ok) throw new AppError(409, 'This transfer cannot be refunded in its current state (a payout may have succeeded).');
    await log(req, 'transfer.refund', `transfer:${id}`, b);
    return { ok: true };
  });
  app.post('/api/admin/transfers/:id/hold', as('compliance', 'mlro'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ reason: z.string().min(5).max(500) }).parse(req.body);
    await tx(ctx.db, async (c) => {
      const t = await one(c, 'select status, user_id from transfers where id=$1', [id]);
      if (!t || t.status !== 'screening') throw new AppError(409, 'Only transfers waiting to be sent can be held.');
      await transition(c, id, 'on_hold', { actor: actor(req), reason: b.reason, set: { hold_reason: b.reason } });
      await c.query(`insert into cases(type, severity, user_id, transfer_id, summary) values ('monitoring','high',$1,$2,$3)`, [t.user_id, id, `Manual hold: ${b.reason}`]);
      await audit(c, actor(req), 'transfer.hold', `transfer:${id}`, b, req.ip);
    });
    return { ok: true };
  });
  app.post('/api/admin/transfers/:id/recheck', as('support', 'finance', 'compliance', 'mlro'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const a = await one(ctx.db, `select pa.reference from payout_attempts pa join transfers t on t.id=pa.transfer_id and t.payout_attempt=pa.attempt where t.id=$1`, [id]);
    if (!a) throw new AppError(409, 'No payout to check.');
    await enqueue(ctx.db, 'check_payout', { reference: a.reference });
    await log(req, 'transfer.recheck', `transfer:${id}`);
    return { ok: true };
  });

  // ---------------- complaints
  app.get('/api/admin/complaints', as('support', 'compliance', 'mlro'), async () =>
    many(ctx.db, `select c.*, t.reference, u.email from complaints c join users u on u.id=c.user_id left join transfers t on t.id=c.transfer_id order by c.status, c.due_at limit 200`));
  app.post('/api/admin/complaints/:id/resolve', as('support', 'compliance', 'mlro'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ resolution: z.string().min(5).max(4000) }).parse(req.body);
    await tx(ctx.db, async (c) => {
      const r = await one(c, `update complaints set status='resolved', resolution=$2, resolved_at=now() where id=$1 and status='open' returning *`, [id, b.resolution]);
      if (!r) throw new AppError(404, 'Not found or already resolved.');
      await c.query(`update cases set status='closed', outcome='resolved', decided_by=$2, decision_reason=$3, closed_at=now() where type='complaint' and details->>'complaint'=$1 and status<>'closed'`, [id, req.staff.id, b.resolution]);
      await audit(c, actor(req), 'complaint.resolve', `complaint:${id}`, b, req.ip);
    });
    return { ok: true };
  });

  // ---------------- finance (MR-2, MR-3)
  app.get('/api/admin/finance/balances', as('finance', 'mlro'), async () => {
    const ledger = await many(ctx.db, 'select account, currency, sum(amount_minor)::bigint as balance from ledger_entries group by account, currency order by account, currency');
    const floats: Record<string, number | null> = {};
    for (const d of Object.values(DESTINATIONS)) floats[d.currency] = await ctx.providers.payouts.getBalance(d.currency).catch(() => null);
    return { ledger, floats, lowThresholds: await setting(ctx.db, 'float_low_balance_minor') };
  });
  app.get('/api/admin/finance/breaks', as('finance', 'mlro'), async () =>
    many(ctx.db, 'select * from reconciliation_breaks order by resolved_at nulls first, run_date desc limit 200'));
  app.post('/api/admin/finance/breaks/:id/resolve', as('finance'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ note: z.string().min(5).max(2000) }).parse(req.body);
    await ctx.db.query('update reconciliation_breaks set resolved_at=now(), resolved_by=$2, note=$3 where id=$1', [id, req.staff.id, b.note]);
    await log(req, 'recon.resolve', `break:${id}`, b);
    return { ok: true };
  });
  app.post('/api/admin/finance/reconcile', as('finance'), async (req) => {
    const b = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    await log(req, 'recon.run', null, b);
    return reconcileDay(ctx, b.day);
  });

  // ---------------- configuration (versioned, effective-dated, audited)
  app.get('/api/admin/config', as(...ALL), async () => ({
    pricing: await many(ctx.db, `select distinct on (from_currency, country) * from pricing where effective_from <= now() order by from_currency, country, effective_from desc, created_at desc`),
    scheduledPricing: await many(ctx.db, 'select * from pricing where effective_from > now() order by effective_from'),
    limits: await many(ctx.db, `select distinct on (tier, currency) * from limit_tiers where effective_from <= now() order by tier, currency, effective_from desc`),
    corridors: await many(ctx.db, 'select * from corridors order by country, method'),
    settings: await many(ctx.db, 'select * from settings order by key'),
  }));
  app.post('/api/admin/config/pricing', as('finance', 'mlro'), async (req) => {
    const b = z.object({
      fromCurrency: z.enum(SEND_CURRENCIES), country: z.string().refine((c) => !!DESTINATIONS[c]),
      feeFixedMinor: z.number().int().min(0).max(10_000), feeBps: z.number().int().min(0).max(1000), marginBps: z.number().int().min(0).max(1000),
      effectiveFrom: z.string().datetime().optional(),
    }).parse(req.body);
    await ctx.db.query('insert into pricing(from_currency, country, fee_fixed_minor, fee_bps, margin_bps, effective_from, created_by) values ($1,$2,$3,$4,$5,$6,$7)',
      [b.fromCurrency, b.country, b.feeFixedMinor, b.feeBps, b.marginBps, b.effectiveFrom ?? new Date().toISOString(), actor(req)]);
    await log(req, 'config.pricing', `pricing:${b.fromCurrency}-${b.country}`, b);
    return { ok: true };
  });
  app.post('/api/admin/config/limits', as('mlro'), async (req) => {
    const b = z.object({ tier: z.number().int().min(1).max(2), currency: z.enum(SEND_CURRENCIES), perTransfer: z.number().int().positive(), daily: z.number().int().positive(), rolling30d: z.number().int().positive(), yearly: z.number().int().positive() }).parse(req.body);
    await ctx.db.query('insert into limit_tiers(tier, currency, per_transfer, daily, rolling_30d, yearly, created_by) values ($1,$2,$3,$4,$5,$6,$7)',
      [b.tier, b.currency, b.perTransfer, b.daily, b.rolling30d, b.yearly, actor(req)]);
    await log(req, 'config.limits', `limits:${b.tier}-${b.currency}`, b);
    return { ok: true };
  });
  app.post('/api/admin/config/corridors', as('mlro', 'admin', 'finance'), async (req) => {
    const b = z.object({ country: z.string().refine((c) => !!DESTINATIONS[c]), method: z.enum(['bank', 'mobile_money']), enabled: z.boolean(), reason: z.string().min(3).max(300) }).parse(req.body);
    await ctx.db.query('update corridors set enabled=$3, paused_reason=$4, updated_by=$5, updated_at=now() where country=$1 and method=$2',
      [b.country, b.method, b.enabled, b.enabled ? null : b.reason, actor(req)]);
    await log(req, 'config.corridor', `corridor:${b.country}-${b.method}`, b);
    return { ok: true };
  });
  app.post('/api/admin/config/settings', as('mlro'), async (req) => {
    const b = z.object({ key: z.enum(['terms_version', 'four_eyes_threshold_minor', 'support_refund_limit_minor', 'float_low_balance_minor']), value: z.unknown() }).parse(req.body);
    await ctx.db.query('update settings set value=$2, updated_by=$3, updated_at=now() where key=$1', [b.key, JSON.stringify(b.value), actor(req)]);
    await log(req, 'config.setting', `setting:${b.key}`, { value: b.value });
    return { ok: true };
  });

  // ---------------- reports
  app.get('/api/admin/reports/summary', as(...ALL), async () => ({
    byCorridor: await many(ctx.db,
      `select from_currency, country, count(*)::int transfers, count(*) filter (where status='delivered')::int delivered,
              coalesce(sum(send_minor) filter (where status='delivered'),0)::bigint volume_minor,
              percentile_cont(0.5) within group (order by extract(epoch from delivered_at - created_at)) filter (where delivered_at is not null) as median_seconds
       from transfers where created_at > now() - interval '30 days' group by from_currency, country order by transfers desc`),
    byStatus: await many(ctx.db, `select status, count(*)::int n from transfers where created_at > now() - interval '30 days' group by status order by n desc`),
    failures: await many(ctx.db, `select failure_code, count(*)::int n from transfers where failure_code is not null and created_at > now() - interval '30 days' group by failure_code order by n desc`),
    openCases: await many(ctx.db, `select type, severity, count(*)::int n from cases where status<>'closed' group by type, severity`),
    jobs: await one(ctx.db, `select count(*) filter (where failed_at is not null)::int failed, count(*) filter (where done_at is null and failed_at is null and run_at < now() - interval '5 minutes')::int overdue from jobs`),
  }));

  app.get('/api/admin/audit', as('mlro', 'admin'), async (req) => {
    const q = z.object({ target: z.string().max(100).optional() }).parse(req.query);
    return many(ctx.db, 'select * from audit_log where ($1::text is null or target=$1) order by id desc limit 200', [q.target ?? null]);
  });

  // ---------------- staff management
  app.get('/api/admin/staff', as('admin', 'mlro'), async () => (await many(ctx.db, 'select * from staff order by created_at')).map((s) => ({ ...s, email: maskEmail(s.email) })));
  app.post('/api/admin/staff', as('admin'), async (req) => {
    const b = z.object({ email: z.string().trim().toLowerCase().email(), name: z.string().min(2), role: z.enum(['support', 'compliance', 'mlro', 'finance', 'admin']) }).parse(req.body);
    await ctx.db.query('insert into staff(email, name, role) values ($1,$2,$3) on conflict (email) do update set name=$2, role=$3, active=true', [b.email, b.name, b.role]);
    await log(req, 'staff.upsert', `staff:${b.email}`, { role: b.role });
    return { ok: true };
  });
  app.post('/api/admin/staff/:id/deactivate', as('admin'), async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    if (id === req.staff.id) throw new AppError(409, 'You cannot deactivate yourself.');
    await ctx.db.query('update staff set active=false where id=$1', [id]);
    await ctx.db.query('update sessions set revoked_at=now() where staff_id=$1 and revoked_at is null', [id]);
    await log(req, 'staff.deactivate', `staff:${id}`);
    return { ok: true };
  });
}
