import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import { useApp } from '../state.tsx';
import { ErrorText, Loading, useLoad, useStepUp } from '../ui.tsx';
import { Link, useRouter } from '../router.tsx';
import { DECIMALS, FLAGS, initials, minutesText, money, rate } from '../format.ts';

interface RateRow { currency: string; midE8: string; rateE8: string; marginBps: number; feeFixedMinor: number; feeBps: number }

/** Indicative maths for the amount screen; the server's locked quote is what the customer pays. */
function estimate(r: RateRow | undefined, from: string, to: string, mode: 'send' | 'receive', amount: string) {
  const v = Number(amount);
  if (!r || !(v > 0)) return null;
  const fd = DECIMALS[from]!, td = DECIMALS[to]!;
  const rt = Number(r.rateE8) / 1e8;
  const send = mode === 'send' ? Math.round(v * 10 ** fd) : Math.ceil((v / rt) * 10 ** fd);
  const receive = mode === 'send' ? Math.floor((send / 10 ** fd) * rt * 10 ** td) : Math.round(v * 10 ** td);
  const fee = Math.max(r.feeFixedMinor, Math.ceil((send * r.feeBps) / 10000));
  return { send, receive, fee, total: send + fee };
}

export function SendAmount() {
  const { me, config, draft, setDraft } = useApp();
  const { go } = useRouter();
  const from = me!.homeCurrency!;
  const rates = useLoad(() => api<{ rates: Record<string, RateRow>; fetchedAt: string }>(`/api/rates?from=${from}`), [from]);
  const [tick, setTick] = useState(0);
  useEffect(() => { const i = setInterval(() => { rates.reload(); setTick((t) => t + 1); }, 60_000); return () => clearInterval(i); }, [rates.reload]); // FR-4.1
  void tick;
  const dest = config!.destinations.find((d) => d.code === draft.country)!;
  const r = rates.data?.rates[draft.country];
  const est = estimate(r, from, dest.currency, draft.mode, draft.amount);
  const enabled = (m: string) => config!.corridors.find((c) => c.country === draft.country && c.method === m)?.enabled;
  const limit = me!.limits;
  const tooBig = !!(est && limit && est.send > Math.min(limit.perTransfer, limit.remaining.daily, limit.remaining.rolling30d, limit.remaining.yearly));
  const recent = useLoad(() => api<any[]>('/api/transfers?limit=3'), []);

  return (
    <>
      <h1>Send money home</h1>
      {recent.data && recent.data.filter((t) => t.status === 'delivered').length > 0 && (
        <div className="row" style={{ flexWrap: 'wrap', marginBottom: 12 }}>
          {recent.data.filter((t) => t.status === 'delivered').slice(0, 3).map((t) => (
            <button key={t.id} className="btn-sm" onClick={() => { setDraft({ country: t.country, method: t.recipient.method, mode: 'send', amount: String(t.sendMinor / 10 ** DECIMALS[t.fromCurrency]!), recipientId: t.recipient.id }); go('/send/review'); }}>
              ↻ {t.recipient.name.split(' ')[0]} · {money(t.sendMinor, t.fromCurrency, { trim: true })}
            </button>
          ))}
        </div>
      )}
      <div className="card hero">
        <label htmlFor="to" className="muted" style={{ color: '#D8D0FF' }}>Send to</label>
        <select id="to" value={draft.country} onChange={(e) => setDraft({ country: e.target.value, recipientId: undefined })}>
          {config!.destinations.map((d) => <option key={d.code} value={d.code}>{FLAGS[d.code]} {d.name} ({d.currency})</option>)}
        </select>
        <div className="seg" role="group" aria-label="How they receive it">
          {(['mobile_money', 'bank'] as const).map((m) => (
            <button key={m} aria-pressed={draft.method === m} disabled={!enabled(m)} onClick={() => setDraft({ method: m, recipientId: undefined })}>{m === 'bank' ? 'Bank account' : 'Mobile money'}{!enabled(m) ? ' (paused)' : ''}</button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="Amount type">
          <button aria-pressed={draft.mode === 'send'} onClick={() => setDraft({ mode: 'send' })}>I send</button>
          <button aria-pressed={draft.mode === 'receive'} onClick={() => setDraft({ mode: 'receive' })}>They get</button>
        </div>
        <label htmlFor="amt" className="muted">{draft.mode === 'send' ? `You send (${from})` : `They get (${dest.currency})`}</label>
        <input id="amt" className="big-input" inputMode="decimal" value={draft.amount} onChange={(e) => setDraft({ amount: e.target.value.replace(/[^\d.]/g, '') })} />
        <p className="muted small" style={{ marginTop: 6 }} aria-live="polite">
          {est ? (draft.mode === 'send' ? `They get about ${money(est.receive, dest.currency)}` : `You send about ${money(est.send, from)}`) : '\u00a0'}
        </p>
      </div>

      {!r && <Loading error={rates.error} />}
      {r && est && (
        <div className="card brk" aria-live="polite">
          <div><span>Our rate</span><span>1 {from} = {rate(r.rateE8)} {dest.currency}</span></div>
          <div><span>Mid-market rate</span><span>{rate(r.midE8)} {dest.currency}</span></div>
          <div><span>Our exchange margin</span><span>{(r.marginBps / 100).toFixed(2)}%</span></div>
          <div><span>Transfer fee</span><span>{money(est.fee, from)}</span></div>
          <div><span>Arrives</span><span>{minutesText(dest.deliveryMinutes[draft.method])}</span></div>
          <div className="tot"><span>Total to pay</span><span>{money(est.total, from)}</span></div>
        </div>
      )}
      {tooBig && limit && <p className="err" role="alert">Over your limit. You can send up to {money(Math.min(limit.perTransfer, limit.remaining.daily, limit.remaining.rolling30d, limit.remaining.yearly), limit.currency)} right now.</p>}
      <button className="btn" disabled={!est || est.send < 100 || tooBig || !enabled(draft.method)} onClick={() => go('/send/recipient')}>Continue</button>
      <p className="small muted" style={{ marginTop: 10 }}>The rate shown is indicative. We lock your exact rate for 10 minutes on the next screens. <Link to="/alerts">Set a rate alert</Link></p>
    </>
  );
}

export function ChooseRecipient() {
  const { draft, setDraft, config } = useApp();
  const { go } = useRouter();
  const list = useLoad(() => api<any[]>('/api/recipients'), []);
  const dest = config!.destinations.find((d) => d.code === draft.country)!;
  const mine = (list.data ?? []).filter((r) => r.country === draft.country && r.method === draft.method);
  return (
    <>
      <button className="link" onClick={() => go('/')}>‹ Back</button>
      <h1>Who gets it?</h1>
      {!list.data && <Loading error={list.error} />}
      {list.data && !mine.length && <p className="notice">No {draft.method === 'bank' ? 'bank' : 'mobile money'} recipients in {dest.name} yet. Add one to continue.</p>}
      {mine.map((r) => (
        <button key={r.id} className="list-item" aria-pressed={draft.recipientId === r.id} onClick={() => setDraft({ recipientId: r.id })}>
          <span className="av" aria-hidden="true">{initials(r.name)}</span>
          <span><b>{r.nickname ?? r.name}</b><br /><span className="small muted">{r.bankName} · {r.account}</span></span>
        </button>
      ))}
      <Link to={`/recipients/new?next=send&country=${draft.country}&method=${draft.method}`} className="btn alt">+ Add a recipient</Link>
      <button className="btn" disabled={!draft.recipientId || !mine.some((r) => r.id === draft.recipientId)} onClick={() => go('/send/review')}>Review transfer</button>
    </>
  );
}

export function Review() {
  const { draft, config, me } = useApp();
  const { go } = useRouter();
  const stepUp = useStepUp();
  const from = me!.homeCurrency!;
  const dest = config!.destinations.find((d) => d.code === draft.country)!;
  const recipients = useLoad(() => api<any[]>('/api/recipients'), []);
  const r = recipients.data?.find((x) => x.id === draft.recipientId);
  const [quote, setQuote] = useState<any>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const lock = useMemo(() => async () => {
    setErr(''); setQuote(null);
    try {
      setQuote(await api('/api/quotes', { body: { country: draft.country, method: draft.method, ...(draft.mode === 'send' ? { sendAmount: draft.amount } : { receiveAmount: draft.amount }) } }));
    } catch (e) { setErr((e as Error).message); }
  }, [draft]);
  useEffect(() => { lock(); }, [lock]);
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(i); }, []);

  if (!recipients.data) return <Loading error={recipients.error} />;
  if (!r) return <><p className="notice">Choose a recipient first.</p><Link to="/send/recipient" className="btn">Choose recipient</Link></>;
  const left = quote ? Math.max(0, Math.floor((Date.parse(quote.expiresAt) - now) / 1000)) : 0;

  const pay = async () => {
    setBusy(true); setErr('');
    try {
      const res = await stepUp(() => api<{ transfer: any; checkoutUrl: string }>('/api/transfers', { body: { quoteId: quote.id, recipientId: r.id } }));
      location.href = res.checkoutUrl;
    } catch (e) {
      const ex = e as any;
      if (ex.code !== 'cancelled') setErr(ex.message);
      if (ex.code === 'quote_expired' || ex.code === 'quote_used') lock();
      setBusy(false);
    }
  };

  return (
    <>
      <button className="link" onClick={() => go('/send/recipient')}>‹ Back</button>
      <h1>Check and pay</h1>
      <div className="card row">
        <span className="av" aria-hidden="true">{initials(r.name)}</span>
        <span><b>{r.name}</b><br /><span className="small muted">{FLAGS[dest.code]} {r.bankName} · {r.account}</span></span>
      </div>
      {!quote && !err && <p className="muted">Locking your rate…</p>}
      {quote && (
        <>
          <div className="card hero">
            <div className="muted small">{r.name.split(' ')[0]} gets</div>
            <div style={{ fontSize: 32, fontWeight: 800, color: 'var(--pop)' }}>{money(quote.receiveMinor, quote.toCurrency)}</div>
          </div>
          <div className="card brk">
            <div><span>You send</span><span>{money(quote.sendMinor, from)}</span></div>
            <div><span>Transfer fee</span><span>{money(quote.feeMinor, from)}</span></div>
            <div><span>Exchange rate</span><span>1 {from} = {rate(quote.rateE8)} {quote.toCurrency}</span></div>
            <div><span>Mid-market rate</span><span>{rate(quote.midRateE8)} (margin {(quote.marginBps / 100).toFixed(2)}%)</span></div>
            <div><span>Arrives</span><span>{minutesText(quote.estimatedMinutes)}</span></div>
            <div className="tot"><span>Total to pay</span><span>{money(quote.totalMinor, from)}</span></div>
          </div>
          <p className="small muted" aria-live="polite">{left > 0 ? `Rate locked for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}.` : 'Rate lock expired.'} You can cancel for a full refund until we send the money.</p>
          {left > 0
            ? <button className="btn" disabled={busy} onClick={pay}>Pay {money(quote.totalMinor, from)}</button>
            : <button className="btn" onClick={lock}>Get a new rate</button>}
        </>
      )}
      <ErrorText error={err} />
    </>
  );
}
