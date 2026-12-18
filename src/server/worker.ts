// Job handlers and the recurring schedule.
import type { Ctx } from './context.ts';
import { one } from './db/pool.ts';
import { enqueue, Worker, type JobHandler } from './jobs.ts';
import { checkRateAlerts } from './domain/alerts.ts';
import { expirySweep, handleKyc } from './domain/kyc.ts';
import { refreshRates } from './domain/rates.ts';
import { reconcileDay } from './domain/reconcile.ts';
import { autoRefund, expireTransfer, handleCheckout, handlePayout, handleRefund, processTransfer, requestRefund, sendRefund, stuckSweep } from './domain/transfers.ts';

export function jobHandlers(ctx: Ctx, deliver: (path: string, headers: Record<string, string>, body: string) => Promise<number>): Record<string, JobHandler> {
  return {
    process_webhook: async ({ id }) => {
      const ev = await one(ctx.db, 'select * from webhook_events where id=$1', [id]);
      if (!ev || ev.processed_at) return;
      try {
        await processWebhook(ctx, ev.provider, ev.type, ev.payload.objectId, ev.event_id);
        await ctx.db.query('update webhook_events set processed_at=now(), attempts=attempts+1 where id=$1', [id]);
      } catch (e) {
        await ctx.db.query('update webhook_events set attempts=attempts+1, last_error=$2 where id=$1', [id, (e as Error).message]);
        throw e;
      }
    },
    process_transfer: ({ transferId, released }) => processTransfer(ctx, transferId, { released }),
    check_payout: ({ reference }) => handlePayout(ctx, reference),
    start_refund: async ({ transferId, reason, actor }) => { await requestRefund(ctx, transferId, reason, actor); },
    send_refund: ({ transferId }) => sendRefund(ctx, transferId),
    check_refund: ({ refundId }) => handleRefund(ctx, refundId),
    expire_transfer: ({ transferId }) => expireTransfer(ctx, transferId),
    auto_refund: ({ transferId, attempt }) => autoRefund(ctx, transferId, attempt),
    send_message: async ({ id }) => {
      const m = await one(ctx.db, 'select * from messages where id=$1', [id]);
      if (!m || m.status === 'sent') return;
      const ref = m.channel === 'email'
        ? await ctx.providers.messenger.sendEmail(m.recipient, m.subject ?? 'Zuri', m.body)
        : await ctx.providers.messenger.sendSms(m.recipient, m.body);
      await ctx.db.query(`update messages set status='sent', sent_at=now(), provider_ref=$2 where id=$1`, [id, ref]);
    },
    refresh_rates: () => refreshRates(ctx),
    sweep: () => stuckSweep(ctx),
    rate_alerts: () => checkRateAlerts(ctx),
    kyc_expiry: () => expirySweep(ctx),
    reconcile: async ({ day }) => { await reconcileDay(ctx, day); },
    sandbox_deliver: async ({ path, headers, body }) => {
      const status = await deliver(path, headers, body);
      if (status !== 200) throw new Error(`sandbox webhook ${path} returned ${status}`);
    },
  };
}

export async function processWebhook(ctx: Ctx, provider: string, type: string, objectId: string, eventId: string) {
  if (provider === 'stripe') {
    if (type.startsWith('checkout.session.')) return handleCheckout(ctx, objectId, eventId);
    if (type === 'refund.updated' || type === 'charge.refund.updated' || type === 'refund.created') return handleRefund(ctx, objectId, eventId);
    if (type === 'charge.dispute.created') {
      await ctx.db.query(`insert into cases(type, severity, summary, details) values ('reconciliation','high','Card dispute opened',$1)`, [{ dispute: objectId }]);
    }
    return;
  }
  if (provider === 'flutterwave') return handlePayout(ctx, objectId, eventId);
  if (provider === 'sumsub') return handleKyc(ctx, objectId);
}

/** Enqueue recurring work. Dedupe keys make this safe to run on every instance. */
export async function schedule(ctx: Ctx) {
  const now = new Date();
  const minute = Math.floor(now.getTime() / 60_000);
  await enqueue(ctx.db, 'refresh_rates', {}, { dedupeKey: `rates:${minute}`, maxAttempts: 1 });
  await enqueue(ctx.db, 'sweep', {}, { dedupeKey: `sweep:${minute}`, maxAttempts: 1 });
  await enqueue(ctx.db, 'rate_alerts', {}, { dedupeKey: `alerts:${Math.floor(minute / 5)}`, maxAttempts: 1 });
  const today = now.toISOString().slice(0, 10);
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
  if (now.getUTCHours() >= 2) await enqueue(ctx.db, 'reconcile', { day: yesterday }, { dedupeKey: `reconcile:${yesterday}` });
  await enqueue(ctx.db, 'kyc_expiry', {}, { dedupeKey: `kyc_expiry:${today}` });
}

export function startScheduler(ctx: Ctx, worker: Worker) {
  const run = () => schedule(ctx).catch((e) => ctx.log.error({ err: (e as Error).message }, 'schedule failed'));
  run();
  const timer = setInterval(run, 20_000);
  worker.start();
  return () => { clearInterval(timer); worker.stop(); };
}
