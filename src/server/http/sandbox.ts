// Sandbox-only helpers: simulated KYC and checkout pages, and a dev inbox. Never registered in live mode.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, type Ctx } from '../context.ts';
import { many, one } from '../db/pool.ts';
import { loadSession } from '../domain/auth.ts';
import { COOKIE } from './app.ts';

export async function sandboxRoutes(app: FastifyInstance, ctx: Ctx) {
  const sb = ctx.sandbox!;
  const user = async (req: any) => {
    const s = await loadSession(ctx, req.cookies[COOKIE.user], 'user');
    if (!s) throw new AppError(401, 'Please sign in.', 'signed_out');
    return (await one(ctx.db, 'select * from users where id=$1', [s.user_id]))!;
  };

  app.post('/api/sandbox/kyc', async (req) => {
    const u = await user(req);
    const b = z.object({ answer: z.enum(['approved', 'rejected', 'retry_required', 'on_hold']) }).parse(req.body);
    await sb.completeKyc(u.kyc_ref, b.answer);
    return { ok: true };
  });

  app.get('/api/sandbox/checkout/:id', async (req) => {
    const u = await user(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const s = await sb.checkout(id);
    const t = s && (await one(ctx.db, 'select id, reference, user_id from transfers where id=$1', [s.transferId]));
    if (!t || t.user_id !== u.id) throw new AppError(404, 'Checkout not found');
    return { id, status: s.status, amountMinor: s.amountMinor, currency: s.currency, transferId: t.id, reference: t.reference };
  });

  app.post('/api/sandbox/checkout/:id', async (req) => {
    const u = await user(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const b = z.object({ outcome: z.enum(['pay', 'delayed', 'cancel']) }).parse(req.body);
    const s = await sb.checkout(id);
    const t = s && (await one(ctx.db, 'select user_id from transfers where id=$1', [s.transferId]));
    if (!t || t.user_id !== u.id) throw new AppError(404, 'Checkout not found');
    await sb.pay(id, b.outcome);
    return { ok: true, transferId: s.transferId };
  });

  app.get('/api/sandbox/inbox', async (req) => {
    const u = await user(req);
    return many(ctx.db, `select channel, recipient, subject, body, created_at from messages where user_id=$1 or recipient = any($2) order by created_at desc limit 30`, [u.id, [u.email, u.phone].filter(Boolean)]);
  });

  app.post('/api/sandbox/float', async (req) => {
    await user(req);
    const b = z.object({ currency: z.string().length(3), minor: z.number().int().min(0) }).parse(req.body);
    await sb.setBalance(b.currency, b.minor);
    return { ok: true };
  });
}
