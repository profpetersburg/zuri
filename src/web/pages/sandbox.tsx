import { useState } from 'react';
import { api } from '../api.ts';
import { ErrorText, Loading, useLoad } from '../ui.tsx';
import { useRouter } from '../router.tsx';
import { dateTime, money } from '../format.ts';

/** Stands in for the payment provider's hosted checkout in sandbox mode. */
export function SandboxCheckout({ id }: { id: string }) {
  const s = useLoad(() => api(`/api/sandbox/checkout/${id}`), [id]);
  const { go } = useRouter();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!s.data) return <Loading error={s.error} />;
  const act = async (outcome: string) => {
    setBusy(true);
    try {
      await api(`/api/sandbox/checkout/${id}`, { body: { outcome } });
      go(`/transfers/${s.data.transferId}${outcome === 'cancel' ? '?cancelled=1' : ''}`, true);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <>
      <h1>Sandbox checkout</h1>
      <p className="lead">In live mode this is the payment provider's secure page. No card details are entered here.</p>
      <div className="card brk"><div><span>Transfer</span><span>{s.data.reference}</span></div><div className="tot"><span>Amount</span><span>{money(s.data.amountMinor, s.data.currency)}</span></div></div>
      {s.data.status !== 'open' ? <p className="notice">This checkout is {s.data.status}.</p> : (
        <>
          <button className="btn" disabled={busy} onClick={() => act('pay')}>Pay by card</button>
          <button className="btn alt" disabled={busy} onClick={() => act('delayed')}>Pay by bank transfer (settles in a few seconds)</button>
          <button className="btn danger" disabled={busy} onClick={() => act('cancel')}>Go back without paying</button>
        </>
      )}
      <ErrorText error={err} />
      <p className="small muted" style={{ marginTop: 12 }}>Test recipients: a mobile number ending 13 fails (closed account), ending 99 times out then succeeds, ending 000 is not found. Names containing "Possible Match" are held for review.</p>
    </>
  );
}

export function Inbox() {
  const m = useLoad(() => api<any[]>('/api/sandbox/inbox'), []);
  if (!m.data) return <Loading error={m.error} />;
  if (!m.data.length) return <p className="muted">No messages yet.</p>;
  return <>{m.data.map((x, i) => (
    <div key={i} className="card">
      <div className="small muted">{x.channel.toUpperCase()} to {x.recipient} · {dateTime(x.created_at)}</div>
      {x.subject && <b>{x.subject}</b>}
      <pre className="inbox">{x.body}</pre>
    </div>
  ))}</>;
}
