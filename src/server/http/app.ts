// HTTP app: security headers, CSRF origin check, rate limits, validation, error mapping (SR-6 to SR-9).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fstatic from '@fastify/static';
import { ZodError } from 'zod';
import { AppError, type Ctx } from '../context.ts';
import { REDACT_PATHS } from '../log.ts';
import { customerRoutes } from './customer.ts';
import { adminRoutes } from './admin.ts';
import { webhookRoutes } from './webhooks.ts';
import { sandboxRoutes } from './sandbox.ts';

declare module 'fastify' {
  interface FastifyRequest { rawBody?: Buffer; user?: any; session?: any; staff?: any }
}

export async function buildApp(ctx: Ctx, o: { logger?: boolean | object; webRoot?: string } = {}): Promise<FastifyInstance> {
  const live = ctx.cfg.mode === 'live';
  const app = Fastify({
    logger: o.logger ?? { level: 'info', redact: REDACT_PATHS },
    trustProxy: true,
    bodyLimit: 100_000,
    genReqId: () => crypto.randomUUID(),
  });

  await app.register(helmet, {
    hsts: live ? { maxAge: 63072000, includeSubDomains: true, preload: true } : false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://static.sumsub.com'],
        connectSrc: ["'self'", 'https://*.sumsub.com'],
        frameSrc: ['https://*.sumsub.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.sumsub.com'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: live ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: true, max: 300, timeWindow: '1 minute',
    keyGenerator: (req) => req.ip,
    errorResponseBuilder: () => ({ statusCode: 429, error: 'Too many requests. Please slow down.', code: 'rate_limited' }),
  });

  // Keep the raw body for webhook signatures; reject malformed JSON with 400 (SR-8).
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    if (!(body as Buffer).length) return done(null, {});
    try { done(null, JSON.parse((body as Buffer).toString('utf8'))); }
    catch { done(Object.assign(new Error('Request body is not valid JSON'), { statusCode: 400 }), undefined); }
  });

  // CSRF defence in depth: state-changing API calls must come from our own origin.
  const ownOrigin = new URL(ctx.cfg.baseUrl).origin;
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || !req.url.startsWith('/api/')) return;
    const origin = req.headers.origin ?? (req.headers.referer ? new URL(req.headers.referer).origin : undefined);
    if (origin !== ownOrigin) return reply.code(403).send({ error: 'Cross-site request refused.', code: 'bad_origin' });
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err instanceof ZodError) {
      const i = err.issues[0];
      return reply.code(400).send({ error: i ? `${i.path.join('.') || 'input'}: ${i.message}` : 'Invalid input', code: 'invalid_input' });
    }
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.statusCode === 429 ? 'Too many requests. Please slow down.' : err.message, code: err.code ?? 'bad_request' });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'Something went wrong on our side. Your money is safe; please try again.', code: 'internal' });
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    try { await ctx.db.query('select 1'); return { ok: true }; }
    catch { return reply.code(503).send({ ok: false }); }
  });

  await app.register(async (a) => webhookRoutes(a, ctx));
  await app.register(async (a) => customerRoutes(a, ctx));
  await app.register(async (a) => adminRoutes(a, ctx));
  if (ctx.cfg.mode === 'sandbox') await app.register(async (a) => sandboxRoutes(a, ctx));

  const webRoot = o.webRoot ?? join(process.cwd(), 'dist', 'web');
  if (existsSync(webRoot)) {
    // Hashed build assets never change, so they can be cached for a year; index.html is never cached.
    await app.register(fstatic, {
      root: webRoot, wildcard: false,
      setHeaders: (res, path) => res.header('Cache-Control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'),
    });
    app.setNotFoundHandler((req, reply) => {
      if (/^\/(api|webhooks|assets)\//.test(req.url) || /\.[a-z0-9]+(\?|$)/i.test(req.url)) return reply.code(404).send({ error: 'Not found' });
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
    });
  }
  return app;
}

export const COOKIE = { user: 'zuri_session', staff: 'zuri_staff' } as const;

export function cookieOpts(ctx: Ctx) {
  return { httpOnly: true, secure: ctx.cfg.mode === 'live', sameSite: 'strict' as const, path: '/', maxAge: 12 * 3600 };
}
