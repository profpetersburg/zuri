// Wire config, database, providers, HTTP app and worker together.
import { loadConfig, type Config } from './config.ts';
import type { Ctx } from './context.ts';
import { createPool } from './db/pool.ts';
import { migrate } from './db/migrate.ts';
import { buildApp } from './http/app.ts';
import { Worker } from './jobs.ts';
import { liveProviders } from './providers/live/index.ts';
import { sandboxProviders } from './providers/sandbox/index.ts';
import { jobHandlers } from './worker.ts';
import { refreshRates } from './domain/rates.ts';

export const SANDBOX_STAFF = [
  { email: 'support@zuri.test', name: 'Sam Support', role: 'support' },
  { email: 'compliance@zuri.test', name: 'Cara Compliance', role: 'compliance' },
  { email: 'compliance2@zuri.test', name: 'Colm Compliance', role: 'compliance' },
  { email: 'mlro@zuri.test', name: 'Morgan MLRO', role: 'mlro' },
  { email: 'finance@zuri.test', name: 'Fola Finance', role: 'finance' },
  { email: 'admin@zuri.test', name: 'Ade Admin', role: 'admin' },
];

export async function bootstrap(overrides: Partial<Record<string, string>> = {}, o: { logger?: boolean | object; cfg?: Config } = {}) {
  const cfg = o.cfg ?? loadConfig(overrides);
  const db = createPool(cfg.databaseUrl);
  await migrate(db);
  const sb = cfg.mode === 'sandbox' ? sandboxProviders(db, { secret: cfg.sandboxWebhookSecret, baseUrl: cfg.baseUrl }) : undefined;
  const providers = sb ?? liveProviders(cfg);
  const ctx: Ctx = { cfg, db, providers, sandbox: sb?.sandbox, log: undefined as any };
  const app = await buildApp(ctx, { logger: o.logger });
  ctx.log = app.log;
  if (cfg.mode === 'sandbox') {
    for (const s of SANDBOX_STAFF) await db.query('insert into staff(email, name, role) values ($1,$2,$3) on conflict do nothing', [s.email, s.name, s.role]);
  }
  const deliver = async (path: string, headers: Record<string, string>, body: string) =>
    (await app.inject({ method: 'POST', url: path, headers: { ...headers, 'content-type': 'application/json' }, payload: body })).statusCode;
  const worker = new Worker(db, jobHandlers(ctx, deliver), ctx.log, cfg.workerPollMs);
  await refreshRates(ctx).catch((e) => ctx.log.error({ err: (e as Error).message }, 'initial rate refresh failed'));
  return { ctx, app, worker };
}
