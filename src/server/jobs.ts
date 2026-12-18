// Durable job queue on Postgres (FOR UPDATE SKIP LOCKED). Replaces in-memory timers.
import type { Db, Tx } from './db/pool.ts';
import type { Logger } from './log.ts';

export interface EnqueueOpts { runAt?: Date; delayMs?: number; dedupeKey?: string; maxAttempts?: number }

export async function enqueue(c: Tx, kind: string, payload: Record<string, unknown> = {}, o: EnqueueOpts = {}) {
  const runAt = o.runAt ?? new Date(Date.now() + (o.delayMs ?? 0));
  await c.query(
    `insert into jobs(kind, payload, run_at, dedupe_key, max_attempts) values ($1,$2,$3,$4,$5)
     on conflict (dedupe_key) do nothing`,
    [kind, payload, runAt, o.dedupeKey ?? null, o.maxAttempts ?? 10],
  );
}

export type JobHandler = (payload: any, job: { id: number; attempts: number }) => Promise<void>;

/** Error that should retry later without counting as a failure in logs. */
export class RetryLater extends Error {
  constructor(public delayMs: number, msg = 'retry later') { super(msg); }
}

export class Worker {
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  constructor(private db: Db, private handlers: Record<string, JobHandler>, private log: Logger, private pollMs = 500) {}

  /** Claim and run up to `limit` due jobs. Returns how many ran. */
  async runDue(limit = 10): Promise<number> {
    const claimed = await this.db.query(
      `update jobs set locked_until = now() + interval '2 minutes', attempts = attempts + 1
       where id in (select id from jobs where done_at is null and failed_at is null and run_at <= now()
                    and (locked_until is null or locked_until < now())
                    order by run_at limit $1 for update skip locked)
       returning id, kind, payload, attempts, max_attempts`,
      [limit],
    );
    for (const j of claimed.rows) {
      const handler = this.handlers[j.kind];
      try {
        if (!handler) throw new Error(`No handler for job ${j.kind}`);
        await handler(j.payload, { id: j.id, attempts: j.attempts });
        await this.db.query('update jobs set done_at = now(), locked_until = null where id = $1', [j.id]);
      } catch (e) {
        const err = e as Error;
        const retry = e instanceof RetryLater;
        const backoff = retry ? (e as RetryLater).delayMs : Math.min(2 ** j.attempts * 1000, 15 * 60_000);
        const dead = !retry && j.attempts >= j.max_attempts;
        if (!retry) this.log.error({ job: j.id, kind: j.kind, attempts: j.attempts, err: err.message }, dead ? 'job failed permanently' : 'job failed, will retry');
        await this.db.query(
          `update jobs set locked_until = null, last_error = $2,
             run_at = now() + ($3 || ' milliseconds')::interval,
             failed_at = case when $4 then now() else null end,
             attempts = case when $5 then attempts - 1 else attempts end
           where id = $1`,
          [j.id, err.message.slice(0, 1000), String(backoff), dead, retry],
        );
      }
    }
    return claimed.rowCount ?? 0;
  }

  /** Run until no due jobs remain (tests and scripts). */
  async drain(maxRounds = 100) {
    for (let i = 0; i < maxRounds; i++) if ((await this.runDue(50)) === 0) return;
  }

  start() {
    const tick = async () => {
      if (this.stopped) return;
      if (!this.running) {
        this.running = true;
        try { while ((await this.runDue()) > 0 && !this.stopped); } catch (e) { this.log.error({ err: (e as Error).message }, 'worker tick failed'); }
        this.running = false;
      }
      if (!this.stopped) this.timer = setTimeout(tick, this.pollMs);
    };
    this.timer = setTimeout(tick, this.pollMs);
  }

  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); }
}
