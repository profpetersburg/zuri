import type { Tx } from './db/pool.ts';

export async function audit(c: Tx, actor: string, action: string, target: string | null, details: Record<string, unknown> = {}, ip?: string) {
  await c.query('insert into audit_log(actor, action, target, details, ip) values ($1,$2,$3,$4,$5)', [actor, action, target, details, ip ?? null]);
}
