import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, type Db } from './pool.ts';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(db: Db) {
  await db.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  await db.query('select pg_advisory_lock(727274)');
  try {
    const done = new Set((await db.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      const c = await db.connect();
      try {
        await c.query('begin');
        await c.query(readFileSync(join(dir, f), 'utf8'));
        await c.query('insert into schema_migrations(name) values ($1)', [f]);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      } finally {
        c.release();
      }
    }
  } finally {
    await db.query('select pg_advisory_unlock(727274)');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = createPool(process.env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/zuri');
  migrate(db).then(() => { console.log('migrations applied'); return db.end(); }, (e) => { console.error(e); process.exit(1); });
}
