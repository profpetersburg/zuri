// One-time codes and server-side sessions (FR-1, SR-5). Tokens live only in HttpOnly cookies.
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { AppError, type Ctx } from '../context.ts';
import { one } from '../db/pool.ts';
import { queueMessage } from '../messages.ts';
import { safeEqual } from '../providers/signatures.ts';

type Purpose = 'login' | 'step_up' | 'phone' | 'staff_login';

const hash = (ctx: Ctx, v: string) => createHmac('sha256', ctx.cfg.sessionSecret).update(v).digest('hex');

export async function sendCode(ctx: Ctx, subject: string, purpose: Purpose, channel: 'email' | 'sms', userId?: string) {
  const recent = await one(ctx.db, `select count(*)::int n from otp_codes where subject=$1 and created_at > now() - interval '1 hour'`, [subject]);
  if (recent.n >= 5) throw new AppError(429, 'Too many codes requested. Try again in an hour.', 'otp_rate');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await ctx.db.query(`insert into otp_codes(subject, purpose, code_hash, expires_at) values ($1,$2,$3, now() + interval '10 minutes')`, [subject, purpose, hash(ctx, `${subject}:${purpose}:${code}`)]);
  await queueMessage(ctx.db, { userId, channel, to: subject, template: 'otp', vars: { code } });
  return ctx.cfg.mode === 'sandbox' ? { devCode: code } : {};
}

export async function checkCode(ctx: Ctx, subject: string, purpose: Purpose, code: string) {
  const row = await one(ctx.db, `select * from otp_codes where subject=$1 and purpose=$2 and used_at is null and expires_at > now() order by created_at desc limit 1`, [subject, purpose]);
  if (!row || row.attempts >= 5) throw new AppError(400, 'That code has expired. Request a new one.', 'otp_expired');
  await ctx.db.query('update otp_codes set attempts = attempts + 1 where id=$1', [row.id]);
  if (!/^\d{6}$/.test(code) || !safeEqual(row.code_hash, hash(ctx, `${subject}:${purpose}:${code}`))) throw new AppError(400, 'That code is not right.', 'otp_wrong');
  await ctx.db.query('update otp_codes set used_at = now() where id=$1', [row.id]);
}

export async function createSession(ctx: Ctx, who: { userId?: string; staffId?: string }, meta: { ua?: string; ip?: string }) {
  const token = randomBytes(32).toString('base64url');
  await ctx.db.query(`insert into sessions(token_hash, user_id, staff_id, user_agent, ip) values ($1,$2,$3,$4,$5)`,
    [hash(ctx, token), who.userId ?? null, who.staffId ?? null, meta.ua?.slice(0, 300) ?? null, meta.ip ?? null]);
  return token;
}

export async function loadSession(ctx: Ctx, token: string | undefined, kind: 'user' | 'staff') {
  if (!token) return null;
  const s = await one(ctx.db, `select * from sessions where token_hash=$1 and revoked_at is null`, [hash(ctx, token)]);
  if (!s || (kind === 'user' ? !s.user_id : !s.staff_id)) return null;
  const idleMs = Date.now() - new Date(s.last_seen_at).getTime();
  if (idleMs > ctx.cfg.sessionIdleMinutes * 60_000) {
    await ctx.db.query('update sessions set revoked_at=now() where id=$1', [s.id]);
    return null;
  }
  if (idleMs > 30_000) await ctx.db.query('update sessions set last_seen_at=now() where id=$1', [s.id]);
  return s;
}

export async function revokeSession(ctx: Ctx, token: string) {
  await ctx.db.query('update sessions set revoked_at=now() where token_hash=$1', [hash(ctx, token)]);
}

/** Sign in a customer by verified email (from an OTP or the identity provider). */
export async function signInUser(ctx: Ctx, email: string, meta: { ua?: string; ip?: string }) {
  const u = await one(ctx.db, `insert into users(email) values ($1) on conflict (email) do update set updated_at=users.updated_at returning *`, [email]);
  if (u.status === 'closed') throw new AppError(403, 'This account is closed. Contact support to reopen it.', 'closed');
  const seen = meta.ua ? await one(ctx.db, 'select 1 from sessions where user_id=$1 and user_agent=$2 limit 1', [u.id, meta.ua.slice(0, 300)]) : true;
  const anyPrior = await one(ctx.db, 'select 1 from sessions where user_id=$1 limit 1', [u.id]);
  const token = await createSession(ctx, { userId: u.id }, meta);
  if (anyPrior && !seen) {
    await queueMessage(ctx.db, { userId: u.id, channel: 'email', to: u.email, template: 'new_device', vars: { device: (meta.ua ?? 'unknown').slice(0, 80), at: new Date().toUTCString() } });
  }
  return { token, user: u };
}
