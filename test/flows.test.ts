import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signStripe } from '../src/server/providers/signatures.ts';
import { customer, ok, recipient, sendMoney, setup, stepUp } from './helpers.ts';

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.app.close(); await env.ctx.db.end(); });

const db = () => env.ctx.db;
const transfer = async (id: string) => (await db().query('select * from transfers where id=$1', [id])).rows[0];
const statuses = async (id: string) => (await db().query('select to_status from transfer_events where transfer_id=$1 order by id', [id])).rows.map((r) => r.to_status);
const ledgerFor = async (id: string) => (await db().query(
  `select account, currency, sum(amount_minor)::bigint s from ledger_entries e join postings p on p.id=e.posting_id where p.transfer_id=$1 group by 1,2`, [id])).rows;
const staff = async (email: string) => {
  const c = env.client();
  const { devCode } = ok(await c.post('/api/admin/auth/code', { email }));
  ok(await c.post('/api/admin/auth/verify', { email, code: devCode }));
  return c;
};

describe('happy path', () => {
  it('sends money end to end and books it in the ledger', async () => {
    const { c } = await customer(env);
    const r = await recipient(c);
    expect(r.resolvedName).toBe('Amina Wanjiku');
    expect(r.account).toBe('•••• 5600');

    const q = ok(await c.post('/api/quotes', { country: 'KE', method: 'mobile_money', sendAmount: '100' }));
    expect(q.feeMinor).toBe(99);
    expect(q.totalMinor).toBe(10099);
    expect(q.marginBps).toBe(50);
    expect(BigInt(q.rateE8)).toBeLessThan(BigInt(q.midRateE8));

    const id = await sendMoney(env, c, r.id);
    const t = ok(await c.get(`/api/transfers/${id}`));
    expect(t.status).toBe('delivered');
    expect(t.timeline.map((x: any) => x.label)).toEqual(['Waiting for your payment', 'Payment received', 'Checking and sending', 'Sent to recipient', 'Delivered']);
    expect(await statuses(id)).toEqual(['awaiting_payment', 'paid', 'screening', 'payout_sent', 'delivered']);

    // After delivery the customer's money has left: customer funds net to zero, fee and FX revenue booked.
    const l = Object.fromEntries((await ledgerFor(id)).map((x) => [`${x.account}:${x.currency}`, Number(x.s)]));
    expect(l['customer_funds_in_transit:GBP']).toBe(0);
    expect(l['psp_receivable:GBP']).toBe(10099);
    expect(l['fee_revenue:GBP']).toBe(-99);
    expect(l['fx_revenue:GBP']).toBeLessThan(0);
    expect(l['payout_float:KES']).toBe(-(await transfer(id)).receive_minor);

    const receipt = ok(await c.get(`/api/transfers/${id}/receipt`));
    expect(receipt.rights).toMatch(/cancel/);
    const msgs = (await db().query(`select template from messages where user_id=(select user_id from transfers where id=$1)`, [id])).rows.map((m) => m.template);
    expect(msgs).toEqual(expect.arrayContaining(['payment_received', 'delivered', 'kyc_approved']));
    const sms = (await db().query(`select 1 from messages where template='recipient_delivered' and recipient='254712345600'`)).rowCount;
    expect(sms).toBeGreaterThan(0);

    const csv = await c.get('/api/transfers/statement.csv?from=2000-01-01&to=2100-01-01');
    expect(csv.body).toContain(t.reference);
  });

  it('quotes by receive amount', async () => {
    const { c } = await customer(env);
    const q = ok(await c.post('/api/quotes', { country: 'UG', method: 'mobile_money', receiveAmount: '250000' }));
    expect(q.receiveMinor).toBeGreaterThanOrEqual(250000);
  });

  it('handles a delayed payment that settles later', async () => {
    const { c } = await customer(env);
    const r = await recipient(c);
    const q = ok(await c.post('/api/quotes', { country: 'KE', method: 'mobile_money', sendAmount: '20' }));
    await stepUp(c);
    const t = ok(await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id }), 201);
    ok(await c.post(`/api/sandbox/checkout/${t.checkoutUrl.split('/').pop()}`, { outcome: 'delayed' }));
    await env.worker.runDue(100); // the "completed but unpaid" event only
    expect((await transfer(t.transfer.id)).status).toBe('awaiting_payment');
    await new Promise((r) => setTimeout(r, 3200));
    await env.settle();
    expect((await transfer(t.transfer.id)).status).toBe('delivered');
  });
});

describe('security', () => {
  it('rejects forged or unsigned webhooks', async () => {
    const c = env.client();
    const body = JSON.stringify({ id: 'evt_x', type: 'checkout.session.completed', data: { object: { id: 'cs_x' } } });
    expect((await c.req('POST', '/webhooks/stripe', body)).status).toBe(400);
    expect((await c.req('POST', '/webhooks/stripe', body, { 'stripe-signature': signStripe(body, 'x') })).status).toBe(400);
    expect((await c.req('POST', '/webhooks/stripe', body, { 'stripe-signature': signStripe(body, 'test-secret', Date.now() - 10 * 60_000) })).status).toBe(400);
    expect((await c.req('POST', '/webhooks/flutterwave', '{"data":{"reference":"x"}}', { 'verif-hash': 'x' })).status).toBe(400);
    expect((await c.req('POST', '/webhooks/sumsub', '{"externalUserId":"x"}', { 'x-payload-digest': 'abc' })).status).toBe(400);
  });

  it('does not act on a correctly signed webhook body alone', async () => {
    // A valid signature on a made-up event does nothing: we re-fetch from the provider first.
    const { c } = await customer(env);
    const r = await recipient(c);
    const q = ok(await c.post('/api/quotes', { country: 'KE', method: 'mobile_money', sendAmount: '10' }));
    await stepUp(c);
    const t = ok(await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id }), 201);
    const session = t.checkoutUrl.split('/').pop();
    const body = JSON.stringify({ id: 'evt_fake', type: 'checkout.session.completed', data: { object: { id: session, payment_status: 'paid' } } });
    ok(await c.req('POST', '/webhooks/stripe', body, { 'stripe-signature': signStripe(body, 'test-secret') }));
    await env.settle();
    expect((await transfer(t.transfer.id)).status).toBe('awaiting_payment');
  });

  it('refuses cross-site requests, other people\'s data and bad input', async () => {
    const a = await customer(env);
    const b = await customer(env);
    const r = await recipient(a.c);
    const id = await sendMoney(env, a.c, r.id, '5');
    expect((await b.c.get(`/api/transfers/${id}`)).status).toBe(404);
    expect((await a.c.req('POST', '/api/quotes', { country: 'KE', method: 'bank', sendAmount: '5' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await a.c.req('POST', '/api/quotes', '{not json')).status).toBe(400);
    expect((await a.c.post('/api/quotes', { country: 'KE', method: 'bank', sendAmount: '1.001' })).status).toBe(400);
    expect((await env.client().get('/api/me')).status).toBe(401);
  });

  it('needs a fresh step-up to pay, and quotes are single use', async () => {
    const { c } = await customer(env);
    const r = await recipient(c);
    await env.ctx.db.query(`update sessions set stepped_up_at = now() - interval '10 minutes'`);
    const q = ok(await c.post('/api/quotes', { country: 'KE', method: 'mobile_money', sendAmount: '10' }));
    const no = await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id });
    expect(no.status).toBe(401);
    expect(no.body.code).toBe('step_up_required');
    await stepUp(c);
    ok(await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id }), 201);
    expect((await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id })).body.code).toBe('quote_used');
  });

  it('enforces limits per KYC tier', async () => {
    const { c } = await customer(env);
    const r = await recipient(c);
    const q = ok(await c.post('/api/quotes', { country: 'KE', method: 'mobile_money', sendAmount: '1000.01' }));
    await stepUp(c);
    const res = await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('limit_per_transfer');
  });

  it('blocks unverified and under-age customers', async () => {
    const c = env.client();
    const email = `new-${Date.now()}@example.com`;
    ok(await c.post('/api/auth/verify', { email, code: ok(await c.post('/api/auth/code', { email })).devCode }));
    const young = await c.req('PUT', '/api/me/profile', { legalName: 'Kid Person', dateOfBirth: '2015-01-01', address: { line1: '1 St', city: 'Paris', postcode: '75001' }, country: 'FR', acceptTerms: true });
    expect(young.status).toBe(400);
    const me = ok(await c.get('/api/me'));
    expect(me.next).toBe('profile');
  });
});

describe('payout problems', () => {
  it('lets the customer fix a closed account, then delivers', async () => {
    const { c } = await customer(env);
    const bad = await recipient(c, { account: '254700000013' });
    const id = await sendMoney(env, c, bad.id, '30');
    let t = ok(await c.get(`/api/transfers/${id}`));
    expect(t.status).toBe('payout_failed');
    expect(t.canFixRecipient).toBe(true);
    expect(t.failureMessage).toBe('the account is closed');

    const good = await recipient(c, { account: '254700000001' });
    ok(await c.post(`/api/transfers/${id}/retry`, { recipientId: good.id }));
    await env.settle();
    t = ok(await c.get(`/api/transfers/${id}`));
    expect(t.status).toBe('delivered');
    const l = Object.fromEntries((await ledgerFor(id)).map((x) => [`${x.account}:${x.currency}`, Number(x.s)]));
    expect(l['customer_funds_in_transit:GBP']).toBe(0);
    expect(l['payout_float:KES']).toBe(-(await transfer(id)).receive_minor); // first attempt reversed, second booked
  });

  it('refunds automatically when the customer does not fix it', async () => {
    const { c } = await customer(env);
    const bad = await recipient(c, { account: '254700000013' });
    const id = await sendMoney(env, c, bad.id, '30');
    expect((await transfer(id)).status).toBe('payout_failed');
    await db().query(`update jobs set run_at=now() where kind='auto_refund' and payload->>'transferId'=$1`, [id]);
    await env.settle();
    expect((await transfer(id)).status).toBe('refunded');
    const l = Object.fromEntries((await ledgerFor(id)).map((x) => [`${x.account}:${x.currency}`, Number(x.s)]));
    expect(l['customer_funds_in_transit:GBP']).toBe(0);
    expect(l['psp_receivable:GBP']).toBe(0);
    expect(l['payout_float:KES'] ?? 0).toBe(0);
  });

  it('never treats a timeout as a failure', async () => {
    const { c } = await customer(env);
    const r = await recipient(c, { account: '254700000099' });
    const id = await sendMoney(env, c, r.id, '15');
    expect(await statuses(id)).toEqual(['awaiting_payment', 'paid', 'screening', 'payout_unknown', 'delivered']);
  });

  it('lets the customer cancel before paying', async () => {
    const { c } = await customer(env);
    const r = await recipient(c);
    const q = ok(await c.post('/api/quotes', { country: 'KE', method: 'mobile_money', sendAmount: '10' }));
    await stepUp(c);
    const t = ok(await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id }), 201);
    ok(await c.post(`/api/transfers/${t.transfer.id}/cancel`));
    expect((await transfer(t.transfer.id)).status).toBe('cancelled');
    expect((await c.post(`/api/sandbox/checkout/${t.checkoutUrl.split('/').pop()}`, { outcome: 'pay' })).status).toBe(500);
  });
});

describe('compliance', () => {
  it('holds a possible match and needs two people to release a large transfer', async () => {
    const { c } = await customer(env);
    const r = await recipient(c, { name: 'Possible Match Person', account: '254700000002' });
    const id = await sendMoney(env, c, r.id, '1000');
    expect((await transfer(id)).status).toBe('on_hold');

    const cara = await staff('compliance@zuri.test');
    const colm = await staff('compliance2@zuri.test');
    const cases = ok(await cara.get('/api/admin/cases')).filter((k: any) => k.transfer_id === id);
    expect(cases.length).toBeGreaterThan(0);
    const k = cases.find((x: any) => x.type === 'screening');
    for (const other of cases.filter((x: any) => x.id !== k.id)) ok(await colm.post(`/api/admin/cases/${other.id}/decide`, { decision: 'release', reason: 'Reviewed: expected pattern' }));
    expect((await transfer(id)).status).toBe('on_hold');
    const first = ok(await cara.post(`/api/admin/cases/${k.id}/decide`, { decision: 'release', reason: 'Different date of birth from listed person' }));
    expect(first.pending).toBe(true);
    expect((await cara.post(`/api/admin/cases/${k.id}/decide`, { decision: 'release', reason: 'Approving again' })).status).toBe(409);
    ok(await colm.post(`/api/admin/cases/${k.id}/decide`, { decision: 'release', reason: 'Agree: not the listed person' }));
    await env.settle();
    expect((await transfer(id)).status).toBe('delivered');
    const audits = (await db().query(`select action from audit_log where target=$1`, [`case:${k.id}`])).rows.map((a) => a.action);
    expect(audits).toEqual(['case.first_approval', 'case.release']);
  });

  it('freezes a confirmed sanctions match without telling the customer why', async () => {
    const { c } = await customer(env);
    const r = await recipient(c, { name: 'Sanctioned Person', account: '254700000003' });
    const id = await sendMoney(env, c, r.id, '50');
    expect((await transfer(id)).status).toBe('frozen');
    const u = (await db().query('select u.status from users u join transfers t on t.user_id=u.id where t.id=$1', [id])).rows[0];
    expect(u.status).toBe('frozen');
    const body = (await db().query(`select body from messages where template='on_hold' order by created_at desc limit 1`)).rows[0].body;
    expect(body).not.toMatch(/sanction/i);
    expect(ok(await c.get(`/api/transfers/${id}`)).timeline.at(-1).label).toBe('Being reviewed');
  });

  it('only lets each role do its own job', async () => {
    const support = await staff('support@zuri.test');
    expect((await support.post('/api/admin/config/limits', { tier: 1, currency: 'GBP', perTransfer: 1, daily: 1, rolling30d: 1, yearly: 1 })).status).toBe(403);
    expect((await support.get('/api/admin/finance/balances')).status).toBe(403);
    const mlro = await staff('mlro@zuri.test');
    ok(await mlro.post('/api/admin/config/corridors', { country: 'ET', method: 'bank', enabled: false, reason: 'Launch later' }));
    const { c } = await customer(env);
    const q = await c.post('/api/quotes', { country: 'ET', method: 'bank', sendAmount: '10' });
    expect(q.body.code).toBe('corridor_paused');
    expect((await env.client().post('/api/admin/auth/code', { email: 'nobody@example.com' })).body.devCode).toBeUndefined();
  });
});

describe('finance', () => {
  it('keeps the whole ledger balanced and reconciles cleanly', async () => {
    const totals = (await db().query('select currency, sum(amount_minor)::bigint s from ledger_entries group by currency')).rows;
    for (const t of totals) expect(Number(t.s)).toBe(0);
    await expect(db().query(`insert into postings(kind, external_ref) values ('x','y') returning id`).then(async (r) => {
      const c = await db().connect();
      try { await c.query('begin'); await c.query(`insert into ledger_entries(posting_id, account, currency, amount_minor) values ($1,'a','GBP',5)`, [r.rows[0].id]); await c.query('commit'); }
      finally { c.release(); }
    })).rejects.toThrow(/does not balance/);
    await expect(db().query('update ledger_entries set amount_minor = 1')).rejects.toThrow(/append-only/);

    const fin = await staff('finance@zuri.test');
    const today = new Date().toISOString().slice(0, 10);
    const res = ok(await fin.post('/api/admin/finance/reconcile', { day: today }));
    expect(res.charges).toBeGreaterThan(0);
    const breaks = ok(await fin.get('/api/admin/finance/breaks')).filter((b: any) => !b.resolved_at);
    expect(breaks).toEqual([]);
  });

  it('pauses a corridor when the payout float runs low', async () => {
    const { c } = await customer(env);
    const r = await recipient(c, { country: 'GH', method: 'mobile_money', bankCode: 'MTN', account: '233240000004', name: 'Kwame Mensah' });
    ok(await c.post('/api/sandbox/float', { currency: 'GHS', minor: 100 }));
    const q = ok(await c.post('/api/quotes', { country: 'GH', method: 'mobile_money', sendAmount: '20' }));
    await stepUp(c);
    const t = ok(await c.post('/api/transfers', { quoteId: q.id, recipientId: r.id }), 201);
    ok(await c.post(`/api/sandbox/checkout/${t.checkoutUrl.split('/').pop()}`, { outcome: 'pay' }));
    await env.settle();
    expect((await transfer(t.transfer.id)).status).toBe('screening');
    const corridor = (await db().query(`select enabled from corridors where country='GH' and method='mobile_money'`)).rows[0];
    expect(corridor.enabled).toBe(false);
  });
});
