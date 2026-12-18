import { useEffect, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { useApp } from '../state.tsx';
import { ErrorText, Loading, useLoad, useStepUp, useToast } from '../ui.tsx';
import { Link, query, useRouter } from '../router.tsx';
import { FLAGS, initials } from '../format.ts';

const HINTS: Record<string, { mobile: string; bank: string }> = {
  KE: { mobile: '2547XXXXXXXX', bank: '6 to 16 digits' }, NG: { mobile: '10-digit wallet number', bank: '10-digit NUBAN' },
  GH: { mobile: '233XXXXXXXXX', bank: '10 to 16 digits' }, UG: { mobile: '256XXXXXXXXX', bank: '9 to 16 digits' },
  TZ: { mobile: '255XXXXXXXXX', bank: '10 to 16 digits' }, RW: { mobile: '250XXXXXXXXX', bank: '10 to 16 digits' },
  SN: { mobile: '221XXXXXXXXX', bank: 'account number or IBAN' }, ET: { mobile: '2519XXXXXXXX', bank: '10 to 16 digits' },
};

export function Recipients() {
  const { config } = useApp();
  const list = useLoad(() => api<any[]>('/api/recipients'), []);
  const toast = useToast();
  const remove = async (r: any) => {
    if (!confirm(`Remove ${r.name}? Past transfers stay in your activity.`)) return;
    await api(`/api/recipients/${r.id}`, { method: 'DELETE' });
    toast(`${r.name} removed`); list.reload();
  };
  const rename = async (r: any) => {
    const n = prompt('Nickname (leave empty to clear)', r.nickname ?? '');
    if (n === null) return;
    await api(`/api/recipients/${r.id}`, { method: 'PATCH', body: { nickname: n || null } });
    list.reload();
  };
  return (
    <>
      <h1>Recipients</h1>
      {!list.data && <Loading error={list.error} />}
      {list.data && !list.data.length && <p className="notice">No saved recipients yet.</p>}
      {list.data && list.data.length > 0 && (
        <div className="card">
          {list.data.map((r) => (
            <div key={r.id} className="tx">
              <div className="row">
                <span className="av" aria-hidden="true">{initials(r.name)}</span>
                <div><b>{r.nickname ?? r.name}</b><div className="small muted">{FLAGS[r.country]} {config!.destinations.find((d) => d.code === r.country)?.name} · {r.bankName} · {r.account}</div>
                  {r.resolvedName && r.resolvedName !== r.name && <div className="small muted">Account holder: {r.resolvedName}</div>}</div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <button className="link" onClick={() => rename(r)} aria-label={`Nickname for ${r.name}`}>Nickname</button><br />
                <button className="link" style={{ color: 'var(--err)' }} onClick={() => remove(r)} aria-label={`Remove ${r.name}`}>Remove</button>
              </div>
            </div>
          ))}
        </div>
      )}
      <Link to="/recipients/new" className="btn">+ Add a recipient</Link>
    </>
  );
}

export function AddRecipientPage() {
  const { go } = useRouter();
  const { setDraft } = useApp();
  const next = query('next');
  return (
    <>
      <button className="link" onClick={() => history.back()}>‹ Back</button>
      <h1>New recipient</h1>
      <AddRecipient
        country={query('country') ?? undefined}
        method={(query('method') as any) ?? undefined}
        onSaved={(r) => { if (next === 'send') { setDraft({ recipientId: r.id }); go('/send/review', true); } else go('/recipients', true); }}
      />
    </>
  );
}

export function AddRecipient({ country: c0, method: m0, onSaved, lockCountry }: { country?: string; method?: 'bank' | 'mobile_money'; onSaved: (r: any) => void; lockCountry?: boolean }) {
  const { config } = useApp();
  const stepUp = useStepUp();
  const [country, setCountry] = useState(c0 ?? 'KE');
  const [method, setMethod] = useState<'bank' | 'mobile_money'>(m0 ?? 'mobile_money');
  const [banks, setBanks] = useState<{ code: string; name: string; method: string }[] | null>(null);
  const [bankCode, setBankCode] = useState('');
  const [account, setAccount] = useState('');
  const [name, setName] = useState('');
  const [holder, setHolder] = useState<{ holderName: string | null } | null>(null);
  const [mismatch, setMismatch] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setBanks(null); setBankCode(''); setHolder(null);
    api(`/api/banks?country=${country}`).then(setBanks).catch((e) => setErr(e.message));
  }, [country]);
  const options = (banks ?? []).filter((b) => b.method === method);
  useEffect(() => { setBankCode(options[0]?.code ?? ''); setHolder(null); }, [banks, method]); // eslint-disable-line react-hooks/exhaustive-deps

  const lookup = async () => {
    setErr(''); setBusy(true); setMismatch(null);
    try { setHolder(await api('/api/recipients/lookup', { body: { country, method, bankCode, account } })); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const save = async (confirmMismatch = false) => {
    setErr(''); setBusy(true);
    try {
      const r = await stepUp(() => api('/api/recipients', { body: { name, country, method, bankCode, account, confirmMismatch } }));
      onSaved(r);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'name_mismatch') setMismatch(e.message);
      else if ((e as ApiError).code !== 'cancelled') setErr((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <div className="card">
      <label htmlFor="rc">Country</label>
      <select id="rc" value={country} disabled={lockCountry} onChange={(e) => setCountry(e.target.value)}>
        {config!.destinations.map((d) => <option key={d.code} value={d.code}>{FLAGS[d.code]} {d.name}</option>)}
      </select>
      <div className="seg" role="group" aria-label="Payout method">
        {(['mobile_money', 'bank'] as const).map((m) => <button key={m} type="button" aria-pressed={method === m} onClick={() => setMethod(m)}>{m === 'bank' ? 'Bank account' : 'Mobile money'}</button>)}
      </div>
      <label htmlFor="rb">{method === 'bank' ? 'Bank' : 'Network'}</label>
      <select id="rb" value={bankCode} onChange={(e) => { setBankCode(e.target.value); setHolder(null); }} disabled={!banks}>
        {options.map((b) => <option key={b.code} value={b.code}>{b.name}</option>)}
      </select>
      <label htmlFor="ra">{method === 'bank' ? 'Account number' : 'Mobile number'} <span className="muted">({HINTS[country]?.[method === 'bank' ? 'bank' : 'mobile']})</span></label>
      <input id="ra" className="field" inputMode={method === 'bank' ? 'text' : 'tel'} autoComplete="off" value={account} onChange={(e) => { setAccount(e.target.value); setHolder(null); }} />
      {!holder && <button type="button" className="btn alt" disabled={busy || account.length < 6 || !bankCode} onClick={lookup}>Check account</button>}
      {holder && (
        <>
          <p className="notice good" role="status">{holder.holderName ? <>Account holder: <b>{holder.holderName}</b></> : 'This network does not confirm names before payment. Double-check the number.'}</p>
          <label htmlFor="rn">Recipient's full name</label>
          <input id="rn" className="field" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} placeholder={holder.holderName ?? ''} />
          {mismatch ? (
            <>
              <p className="notice warn" role="alert">{mismatch}</p>
              <button type="button" className="btn" disabled={busy} onClick={() => save(true)}>Yes, this is who I mean to pay</button>
              <button type="button" className="btn alt" onClick={() => { setMismatch(null); setHolder(null); }}>Change details</button>
            </>
          ) : (
            <button type="button" className="btn" disabled={busy || name.trim().length < 3} onClick={() => save(false)}>Save recipient</button>
          )}
        </>
      )}
      <ErrorText error={err} />
    </div>
  );
}
