// Webhooks (SR-2): verify signature on the raw body, store once by event id, process in a job.
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.ts';
import { enqueue } from '../jobs.ts';
import type { WebhookEvent } from '../providers/types.ts';

export async function webhookRoutes(app: FastifyInstance, ctx: Ctx) {
  const route = (path: string, provider: string, verify: (h: any, raw: Buffer) => WebhookEvent | null) => {
    app.post(path, { config: { rateLimit: { max: 1000, timeWindow: '1 minute' } } }, async (req, reply) => {
      const raw = req.rawBody ?? Buffer.alloc(0);
      let ev: WebhookEvent | null = null;
      try { ev = verify(req.headers, raw); } catch { ev = null; }
      if (!ev || !ev.objectId) {
        req.log.warn({ provider }, 'webhook rejected: bad signature or shape');
        return reply.code(400).send({ error: 'invalid signature' });
      }
      const r = await ctx.db.query(
        `insert into webhook_events(provider, event_id, type, payload) values ($1,$2,$3,$4)
         on conflict (provider, event_id) do nothing returning id`,
        [provider, ev.id, ev.type, { objectId: ev.objectId, raw: ev.raw }],
      );
      if (r.rowCount) await enqueue(ctx.db, 'process_webhook', { id: r.rows[0].id }, { maxAttempts: 15 });
      return { received: true };
    });
  };
  route('/webhooks/stripe', 'stripe', (h, raw) => ctx.providers.payments.verifyWebhook(h, raw));
  route('/webhooks/flutterwave', 'flutterwave', (h, raw) => ctx.providers.payouts.verifyWebhook(h, raw));
  route('/webhooks/sumsub', 'sumsub', (h, raw) => ctx.providers.kyc.verifyWebhook(h, raw));
}
