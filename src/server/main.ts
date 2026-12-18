import { bootstrap } from './bootstrap.ts';
import { startScheduler } from './worker.ts';

const { ctx, app, worker } = await bootstrap();
const stop = ctx.cfg.runWorker ? startScheduler(ctx, worker) : () => {};
await app.listen({ port: ctx.cfg.port, host: '0.0.0.0' });
app.log.info(`Zuri ${ctx.cfg.mode.toUpperCase()} on ${ctx.cfg.baseUrl}`);

const shutdown = async () => {
  stop();
  await app.close();
  await ctx.db.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
