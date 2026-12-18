import type { Config } from './config.ts';
import type { Db } from './db/pool.ts';
import type { Logger } from './log.ts';
import type { Providers } from './providers/types.ts';
import type { SandboxControls } from './providers/sandbox/index.ts';

export interface Ctx {
  cfg: Config;
  db: Db;
  log: Logger;
  providers: Providers;
  sandbox?: SandboxControls;
}

/** An error whose message is safe to show the customer, with an HTTP status. */
export class AppError extends Error {
  constructor(public status: number, message: string, public code = 'error') { super(message); }
}
