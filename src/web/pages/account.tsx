import { useState } from 'react';
import { api } from '../api.ts';
import { useApp } from '../state.tsx';
import { ErrorText, Loading, useLoad, useStepUp, useToast } from '../ui.tsx';
import { Link } from '../router.tsx';
import { FLAGS, money, rate } from '../format.ts';
import { signOut } from '../App.tsx';

export function Account() {
  const { me, refreshMe } = useApp();
  const stepUp = useStepUp();
  const toast = useToast();
  const [err, setErr] = useState('');
  const m = me!;
  const close = async () => {
    if (!confirm('Close your Zuri account? We keep transfer records for 5 years as the law requires.')) return;
    try { await stepUp(() => api('/api/me/close', { body: {} })); location.href = '/'; }
    catch (e) { setErr((e as Error).message); }
  };
  const all = async () => { await api('/api/auth/logout-all', { body: {} }); toast('Signed out everywhere'); refreshMe(); };
  return (
    <>
      <h1>Account</h1>
      <div className="card brk">
        <div><span>Name</span><span>{m.legalName}</span></div>
        <div><span>Email</span><span>{m.email}</span></div>
        <div><span>Mobile</span><span>+{m.phone}</span></div>
        <div><span>Address</span><span style={{ textAlign: 'right' }}>{m.address?.line1}, {m.address?.city} {m.address?.postcode}</span></div>
        <div><span>Verification</span><span>{m.kycStatus === 'approved' ? `Verified (level ${m.kycTier})` : m.kycStatus.replace('_', ' ')}</span></div>
      </div>
      {m.limits && (
        <div className="card brk">
          <h2>Your limits</h2>
          <div><span>Per transfer</span><span>{money(m.limits.perTransfer, m.limits.currency)}</span></div>
          <div><span>Left in the next 24 hours</span><span>{money(m.limits.remaining.daily, m.limits.currency)}</span></div>
          <div><span>Left in 30 days</span><span>{money(m.limits.remaining.rolling30d, m.limits.currency)}</span></div>
          <div><span>Left this year</span><span>{money(m.limits.remaining.yearly, m.limits.currency)}</span></div>
          <p className="small muted" style={{ marginTop: 8 }}>Need higher limits? Contact support; we'll ask for extra documents such as proof of address or source of funds.</p>
        </div>
      )}
      <Link to="/alerts" className="btn alt">Rate alerts</Link>
      <a className="btn alt" href="/api/me/export">Download my data</a>
      <button className="btn alt" onClick={signOut}>Sign out</button>
      <button className="btn alt" onClick={all}>Sign out on all devices</button>
      <button className="btn danger" onClick={close}>Close my account</button>
      <ErrorText error={err} />
      <p className="small muted" style={{ marginTop: 12 }}>To change your name, date of birth or country, contact support@zuri.example. <Link to="/legal/privacy">Privacy notice</Link></p>
    </>
  );
}

export function Alerts() {
  const { config, me } = useApp();
  const list = useLoad(() => api<any[]>('/api/rate-alerts'), []);
  const rates = useLoad(() => api<any>(`/api/rates?from=${me!.homeCurrency}`), []);
  const [country, setCountry] = useState('KE');
  const [target, setTarget] = useState('');
  const [err, setErr] = useState('');
  const current = rates.data?.rates[country];
  const add = async () => {
    setErr('');
    try { await api('/api/rate-alerts', { body: { country, targetRate: target } }); setTarget(''); list.reload(); }
    catch (e) { setErr((e as Error).message); }
  };
  return (
    <>
      <Link to="/account">‹ Account</Link>
      <h1>Rate alerts</h1>
      <p className="lead">We'll email you when our rate reaches your target. You don't need the app open.</p>
      <div className="card">
        <label htmlFor="ac">Currency</label>
        <select id="ac" value={country} onChange={(e) => setCountry(e.target.value)}>
          {config!.destinations.map((d) => <option key={d.code} value={d.code}>{FLAGS[d.code]} {d.currency}</option>)}
        </select>
        <label htmlFor="at">Email me when 1 {me!.homeCurrency} buys at least {current && <span className="muted">(now {rate(current.rateE8)})</span>}</label>
        <input id="at" className="field" inputMode="decimal" value={target} onChange={(e) => setTarget(e.target.value.replace(/[^\d.]/g, ''))} />
        <ErrorText error={err} />
        <button className="btn" disabled={!target} onClick={add}>Set alert</button>
      </div>
      {!list.data ? <Loading error={list.error} /> : list.data.length > 0 && (
        <div className="card">
          {list.data.map((a) => (
            <div className="tx" key={a.id}>
              <span>1 {a.fromCurrency} ≥ {rate(a.targetRateE8)} {config!.destinations.find((d) => d.code === a.country)?.currency}{a.triggeredAt && <span className="small muted"> · sent</span>}</span>
              <button className="link" onClick={async () => { await api(`/api/rate-alerts/${a.id}`, { method: 'DELETE' }); list.reload(); }}>Remove</button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function Help() {
  const { config } = useApp();
  return (
    <>
      <h1>Help</h1>
      <div className="card stack">
        <h2>Fees and rates</h2>
        <p>You pay a transfer fee of 0.99 or 0.5% of the amount, whichever is more. Our exchange rate includes a margin over the mid-market rate, which we always show before you pay. There are no other charges from us.</p>
      </div>
      <div className="card">
        <h2>Delivery times</h2>
        <table className="grid">
          <thead><tr><th>Country</th><th>Mobile money</th><th>Bank</th></tr></thead>
          <tbody>{config?.destinations.map((d) => (
            <tr key={d.code}><td>{FLAGS[d.code]} {d.name}</td><td>{d.deliveryMinutes.mobile_money < 60 ? `${d.deliveryMinutes.mobile_money} min` : `${d.deliveryMinutes.mobile_money / 60} h`}</td><td>{d.deliveryMinutes.bank < 60 ? `${d.deliveryMinutes.bank} min` : d.deliveryMinutes.bank < 1440 ? `${d.deliveryMinutes.bank / 60} h` : '1 business day'}</td></tr>
          ))}</tbody>
        </table>
        <p className="small muted" style={{ marginTop: 8 }}>Typical times after we receive your payment. Some transfers need extra checks that can take up to one business day.</p>
      </div>
      <div className="card stack">
        <h2>Limits</h2>
        <p>Verified customers can send up to 1,000 per transfer, 2,000 per day, 5,000 per 30 days and 15,000 per year in their home currency. Higher limits are available after extra checks.</p>
        <h2>Cancelling and refunds</h2>
        <p>You can cancel for a full refund until we send the money to your recipient. If a payout fails, we'll ask you to correct the details or refund you automatically within 7 days.</p>
        <h2>Complaints</h2>
        <p>Use "Report a problem" on any transfer, or email support@zuri.example. We reply within 15 business days. <Link to="/legal/complaints">Complaints procedure</Link></p>
      </div>
    </>
  );
}

const LEGAL: Record<string, [string, string]> = {
  terms: ['Terms of service', 'These terms must be written by Zuri\'s lawyers before launch. They need to cover: who provides the service (Zuri or its licensed partner), eligibility, how quotes and rate locks work, fees, cancellation and refund rights, delivery times, limits, account suspension, liability, complaints and governing law.'],
  privacy: ['Privacy notice', 'This notice must be written before launch. It needs to cover: the data controller, what personal data we collect (identity, documents, transactions, device data), why (legal obligations under anti-money-laundering law, contract, fraud prevention), who we share it with (KYC, payment, payout and screening providers), international transfers, retention (at least 5 years after the relationship ends), and your rights including access, correction and erasure where the law allows.'],
  complaints: ['Complaints procedure', 'Tell us using "Report a problem" on a transfer or email support@zuri.example. We acknowledge straight away and reply in full within 15 business days (35 in exceptional cases, and we will tell you why). If you are unhappy with our answer, UK customers can refer the complaint to the Financial Ombudsman Service. This text must be confirmed by Zuri\'s compliance team before launch.'],
};

export function Legal({ doc }: { doc: string }) {
  const d = LEGAL[doc];
  if (!d) return <h1>Not found</h1>;
  return (<><button className="link" onClick={() => history.back()}>‹ Back</button><h1>{d[0]}</h1><p className="notice warn">Draft placeholder</p><p>{d[1]}</p></>);
}
