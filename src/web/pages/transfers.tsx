import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { ErrorText, Loading, Modal, useLoad, useStepUp, useToast } from '../ui.tsx';
import { Link, query } from '../router.tsx';
import { date, dateTime, minutesText, money, rate, initials } from '../format.ts';
import { AddRecipient } from './recipients.tsx';

const LABEL: Record<string, [string, 'good' | 'bad' | 'wait']> = {
  awaiting_payment: ['Waiting for payment', 'wait'], paid: ['Payment received', 'wait'], screening: ['Sending', 'wait'], on_hold: ['Being reviewed', 'wait'],
  payout_sent: ['Sent', 'wait'], payout_unknown: ['Sent', 'wait'], delivered: ['Delivered', 'good'], payout_failed: ['Action needed', 'bad'],
  refund_pending: ['Refunding', 'wait'], refunded: ['Refunded', 'bad'], expired: ['Not paid', 'bad'], cancelled: ['Cancelled', 'bad'], frozen: ['Being reviewed', 'wait'],
};
const FINAL = ['delivered', 'refunded', 'expired', 'cancelled'];

export function Activity() {
  const [items, setItems] = useState<any[] | null>(null);
  const [more, setMore] = useState(true);
  const [err, setErr] = useState('');
  const load = async (before?: string) => {
    try {
      const page = await api<any[]>(`/api/transfers?limit=30${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      setItems((old) => [...(before ? old ?? [] : []), ...page]);
      setMore(page.length === 30);
    } catch (e) { setErr((e as Error).message); }
  };
  useEffect(() => { load(); }, []);
  const year = new Date().getFullYear();
  return (
    <>
      <h1>Activity</h1>
      {!items && <Loading error={err} />}
      {items && !items.length && <p className="notice">No transfers yet. Money you send will show up here.</p>}
      {items && items.length > 0 && (
        <div className="card">
          {items.map((t) => {
            const [label, tone] = LABEL[t.status]!;
            return (
              <Link key={t.id} to={`/transfers/${t.id}`} className="tx">
                <div><b>{t.recipient.name}</b><div className="small muted">{date(t.createdAt)} · {t.reference}</div></div>
                <div style={{ textAlign: 'right' }}><b>{money(t.totalMinor, t.fromCurrency)}</b><div className={`st ${tone}`}>{label}</div></div>
              </Link>
            );
          })}
        </div>
      )}
      {more && items && items.length > 0 && <button className="btn alt" onClick={() => load(items.at(-1).createdAt)}>Load more</button>}
      <div className="card">
        <h2>Statements</h2>
        <p className="small muted">Download a CSV of your transfers.</p>
        <a className="btn alt" href={`/api/transfers/statement.csv?from=${year}-01-01&to=${year}-12-31`}>This year ({year})</a>
        <a className="btn alt" href={`/api/transfers/statement.csv?from=${year - 1}-01-01&to=${year - 1}-12-31`}>Last year ({year - 1})</a>
      </div>
    </>
  );
}

export function TransferDetail({ id }: { id: string }) {
  const [t, setT] = useState<any>(null);
  const [err, setErr] = useState('');
  const [fixing, setFixing] = useState(false);
  const [complaint, setComplaint] = useState(false);
  const toast = useToast();
  const delay = useRef(2000);

  useEffect(() => {
    let stop = false, timer: number | undefined;
    const poll = async () => {
      try {
        const x = await api(`/api/transfers/${id}`);
        if (stop) return;
        setT(x);
        if (!FINAL.includes(x.status) && x.status !== 'payout_failed') {
          timer = window.setTimeout(poll, delay.current);
          delay.current = Math.min(delay.current * 1.5, 30_000); // FR-7.2: backoff
        }
      } catch (e) { setErr((e as Error).message); }
    };
    poll();
    return () => { stop = true; clearTimeout(timer); };
  }, [id]);

  if (!t) return <Loading error={err} />;
  const [label] = LABEL[t.status]!;
  const cancel = async () => {
    if (!confirm(t.status === 'awaiting_payment' ? 'Cancel this transfer?' : `Cancel and refund ${money(t.totalMinor, t.fromCurrency)}?`)) return;
    try { setT({ ...t, ...(await api(`/api/transfers/${id}/cancel`, { body: {} })) }); toast('Transfer cancelled'); }
    catch (e) { setErr((e as Error).message); }
  };
  const steps = ['Payment received', 'Checking and sending', 'Sent to recipient', 'Delivered'];
  const reached = new Set(t.timeline.map((x: any) => x.label));
  const happy = !['payout_failed', 'refund_pending', 'refunded', 'expired', 'cancelled', 'on_hold', 'frozen'].includes(t.status);
  return (
    <>
      <Link to="/activity">‹ Activity</Link>
      <h1>{t.status === 'delivered' ? 'Money delivered' : label}</h1>
      {query('cancelled') && t.status === 'awaiting_payment' && <p className="notice warn">Payment was not completed. You have not been charged.</p>}
      {t.status === 'on_hold' || t.status === 'frozen' ? <p className="notice">Your transfer needs a routine check before we send it. Most checks finish within one business day; we'll email you when it moves.</p> : null}
      {t.status === 'payout_failed' && <p className="notice bad" role="alert">We could not pay {t.recipient.name}: {t.failureMessage}. {t.canFixRecipient ? 'Correct the details within 7 days, or cancel for a full refund. If you do nothing we refund you automatically.' : 'We are refunding you.'}</p>}
      {(t.status === 'refund_pending' || t.status === 'refunded') && <p className="notice">{t.status === 'refunded' ? 'Refunded' : 'Refunding'} {money(t.totalMinor, t.fromCurrency)} to your original payment method. It can take 5 to 10 days to appear.</p>}

      <div className="card row">
        <span className="av" aria-hidden="true">{initials(t.recipient.name)}</span>
        <div><b>{t.recipient.name}</b><div className="small muted">{t.recipient.bankName} · {t.recipient.account}</div></div>
      </div>
      <div className="card hero"><div className="muted small">{t.recipient.name.split(' ')[0]} gets</div><div style={{ fontSize: 30, fontWeight: 800, color: 'var(--pop)' }}>{money(t.receiveMinor, t.toCurrency)}</div></div>

      {happy && (
        <div className="card">
          <ol className="timeline" aria-live="polite">
            {steps.map((s) => {
              const at = t.timeline.find((x: any) => x.label === s)?.at;
              return <li key={s} className={reached.has(s) ? '' : 'next'}><b aria-hidden="true">{reached.has(s) ? '✓' : ''}</b><span>{s}{at && <span className="small muted"> · {dateTime(at)}</span>}</span></li>;
            })}
          </ol>
          {t.status !== 'delivered' && t.estimatedMinutes && <p className="small muted">{minutesText(t.estimatedMinutes)[0]!.toUpperCase() + minutesText(t.estimatedMinutes).slice(1)} after payment.</p>}
        </div>
      )}

      <div className="card brk">
        <div><span>Reference</span><span>{t.reference}</span></div>
        <div><span>You sent</span><span>{money(t.sendMinor, t.fromCurrency)}</span></div>
        <div><span>Fee</span><span>{money(t.feeMinor, t.fromCurrency)}</span></div>
        <div><span>Rate</span><span>1 {t.fromCurrency} = {rate(t.rateE8)} {t.toCurrency}</span></div>
        {t.payoutReference && <div><span>Payout reference</span><span>{t.payoutReference}</span></div>}
        <div className="tot"><span>Total paid</span><span>{money(t.totalMinor, t.fromCurrency)}</span></div>
      </div>

      {t.paymentUrl && <a className="btn" href={t.paymentUrl}>Pay {money(t.totalMinor, t.fromCurrency)}</a>}
      {t.canFixRecipient && <button className="btn" onClick={() => setFixing(true)}>Correct recipient details</button>}
      {t.canCancel && <button className="btn danger" onClick={cancel}>{t.status === 'awaiting_payment' ? 'Cancel transfer' : 'Cancel and refund'}</button>}
      {!['awaiting_payment', 'expired', 'cancelled'].includes(t.status) && <Link to={`/transfers/${id}/receipt`} className="btn alt">View receipt</Link>}
      <button className="link" onClick={() => setComplaint(true)}>Report a problem with this transfer</button>
      <ErrorText error={err} />
      {fixing && <FixRecipient t={t} onClose={() => setFixing(false)} onDone={() => { setFixing(false); delay.current = 2000; location.reload(); }} />}
      {complaint && <Complaint id={id} onClose={() => setComplaint(false)} />}
    </>
  );
}

function FixRecipient({ t, onClose, onDone }: { t: any; onClose: () => void; onDone: () => void }) {
  const stepUp = useStepUp();
  const [err, setErr] = useState('');
  const retry = async (recipientId: string) => {
    try { await stepUp(() => api(`/api/transfers/${t.id}/retry`, { body: { recipientId } })); onDone(); }
    catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal title="Correct the recipient" onClose={onClose}>
      <p className="small muted">Enter the correct details. We'll check them and send the money again at the same rate.</p>
      <AddRecipient country={t.country} method={t.recipient.method} lockCountry onSaved={(r) => retry(r.id)} />
      <ErrorText error={err} />
    </Modal>
  );
}

function Complaint({ id, onClose }: { id: string; onClose: () => void }) {
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState<any>(null);
  const [err, setErr] = useState('');
  const send = async () => {
    try { setDone(await api(`/api/transfers/${id}/complaint`, { body: { message: msg } })); }
    catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal title="Report a problem" onClose={onClose}>
      {done ? <p className="notice good">Thank you. We've emailed you a reference and will reply by {date(done.dueAt)}.</p> : (
        <>
          <label htmlFor="cm">What went wrong?</label>
          <textarea id="cm" rows={5} value={msg} onChange={(e) => setMsg(e.target.value)} />
          <ErrorText error={err} />
          <button className="btn" disabled={msg.trim().length < 10} onClick={send}>Send</button>
          <p className="small muted">We reply to complaints within 15 business days. <Link to="/legal/complaints">Complaints procedure</Link></p>
        </>
      )}
    </Modal>
  );
}

export function Receipt({ id }: { id: string }) {
  const r = useLoad(() => api(`/api/transfers/${id}/receipt`), [id]);
  if (!r.data) return <Loading error={r.error} />;
  const t = r.data;
  return (
    <>
      <Link to={`/transfers/${id}`}>‹ Transfer</Link>
      <h1>Receipt</h1>
      <div className="card brk">
        <div><span>Reference</span><span>{t.reference}</span></div>
        <div><span>Date</span><span>{dateTime(t.createdAt)}</span></div>
        <div><span>Status</span><span>{LABEL[t.status]![0]}</span></div>
        <div><span>Sender</span><span>{t.sender.name}</span></div>
        <div><span>Recipient</span><span>{t.recipient}</span></div>
        <div><span>Paid to</span><span>{t.recipientBank} · {t.recipientAccount}</span></div>
        <div><span>Amount sent</span><span>{money(t.sendMinor, t.fromCurrency)}</span></div>
        <div><span>Transfer fee</span><span>{money(t.feeMinor, t.fromCurrency)}</span></div>
        <div><span>Total paid</span><span>{money(t.totalMinor, t.fromCurrency)}</span></div>
        <div><span>Exchange rate</span><span>1 {t.fromCurrency} = {rate(t.rateE8)} {t.toCurrency}</span></div>
        <div><span>Mid-market rate</span><span>{rate(t.midRateE8)}</span></div>
        <div className="tot"><span>Recipient gets</span><span>{money(t.receiveMinor, t.toCurrency)}</span></div>
        {t.payoutReference && <div><span>Payout reference</span><span>{t.payoutReference}</span></div>}
      </div>
      <p className="small muted">{t.rights} Contact: {t.support}.</p>
      <button className="btn alt" onClick={() => print()}>Print or save as PDF</button>
    </>
  );
}
