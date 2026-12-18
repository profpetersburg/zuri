import pg from 'pg';
import { bootstrap } from '../src/server/bootstrap.ts';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/zuri_test';
export const BASE = 'http://localhost:3000';

export async function setup() {
  const p = new pg.Pool({ connectionString: TEST_DB });
  await p.query('drop schema if exists public cascade; create schema public;');
  await p.end();
  const env = await bootstrap({ MODE: 'sandbox', DATABASE_URL: TEST_DB, BASE_URL: BASE, SANDBOX_WEBHOOK_SECRET: 'test-secret' }, { logger: false });
  const { ctx, worker } = env;
  /** Run every job due within the next two minutes, repeatedly, as if time passed. */
  const settle = async () => {
    for (let i = 0; i < 30; i++) {
      const r = await ctx.db.query(`update jobs set run_at=now() where done_at is null and failed_at is null and run_at < now() + interval '2 minutes' and run_at > now() returning id`);
      const ran = await worker.runDue(100);
      if (!ran && !r.rowCount) return;
    }
  };
  return { ...env, settle, client: () => new Client(env.app) };
}

export class Client {
  cookies: Record<string, string> = {};
  ip = `10.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}`;
  constructor(private app: any) {}
  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method, url, remoteAddress: this.ip,
      headers: {
        origin: BASE,
        cookie: Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      payload: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    for (const c of res.cookies as { name: string; value: string }[]) this.cookies[c.name] = c.value;
    let json: any;
    try { json = res.json(); } catch { json = res.body; }
    return { status: res.statusCode, body: json };
  }
  get = (u: string) => this.req('GET', u);
  post = (u: string, b: unknown = {}) => this.req('POST', u, b);
}

export function ok<T = any>(r: { status: number; body: any }, status = 200): T {
  if (r.status !== status) throw new Error(`Expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}

let n = 0;
/** A fully onboarded, verified customer with a verified phone and a fresh step-up. */
export async function customer(env: Awaited<ReturnType<typeof setup>>, o: { name?: string; country?: string } = {}) {
  const c = env.client();
  const email = `customer${++n}-${Date.now()}@example.com`;
  const { devCode } = ok(await c.post('/api/auth/code', { email }));
  ok(await c.post('/api/auth/verify', { email, code: devCode }));
  ok(await c.req('PUT', '/api/me/profile', {
    legalName: o.name ?? 'Jane Sender', dateOfBirth: '1990-04-02',
    address: { line1: '1 High Street', city: 'London', postcode: 'E1 6AN' }, country: o.country ?? 'GB', acceptTerms: true,
  }));
  const ph = ok(await c.post('/api/me/phone/start', { phone: `+44770090${String(1000 + n).slice(-4)}` }));
  ok(await c.post('/api/me/phone/verify', { code: ph.devCode }));
  ok(await c.post('/api/kyc/session'));
  ok(await c.post('/api/sandbox/kyc', { answer: 'approved' }));
  await env.settle();
  const me = ok(await c.get('/api/me'));
  if (me.kycStatus !== 'approved') throw new Error(`KYC not approved: ${me.kycStatus}`);
  return { c, email };
}

export async function stepUp(c: Client) {
  const s = ok(await c.post('/api/auth/step-up/start'));
  ok(await c.post('/api/auth/step-up/verify', { code: s.devCode }));
}

export async function recipient(c: Client, o: { name?: string; account?: string; country?: string; method?: string; bankCode?: string } = {}) {
  await stepUp(c);
  return ok(await c.post('/api/recipients', {
    name: o.name ?? 'Amina Wanjiku', country: o.country ?? 'KE', method: o.method ?? 'mobile_money',
    bankCode: o.bankCode ?? 'MPS', account: o.account ?? '254712345600', confirmMismatch: true,
  }), 201);
}

/** Quote, create, pay and settle. Returns the transfer id. */
export async function sendMoney(env: Awaited<ReturnType<typeof setup>>, c: Client, recipientId: string, amount = '100', country = 'KE', method = 'mobile_money') {
  const q = ok(await c.post('/api/quotes', { country, method, sendAmount: amount }));
  await stepUp(c);
  const t = ok(await c.post('/api/transfers', { quoteId: q.id, recipientId }), 201);
  const session = t.checkoutUrl.split('/').pop();
  ok(await c.post(`/api/sandbox/checkout/${session}`, { outcome: 'pay' }));
  await env.settle();
  return t.transfer.id as string;
}
