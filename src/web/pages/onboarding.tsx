import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { useApp } from '../state.tsx';
import { ErrorText } from '../ui.tsx';
import { Link } from '../router.tsx';
import { signOut } from '../App.tsx';

const COUNTRY_NAMES: Record<string, string> = {
  GB: 'United Kingdom', US: 'United States', AT: 'Austria', BE: 'Belgium', CY: 'Cyprus', DE: 'Germany', EE: 'Estonia', ES: 'Spain', FI: 'Finland',
  FR: 'France', GR: 'Greece', HR: 'Croatia', IE: 'Ireland', IT: 'Italy', LT: 'Lithuania', LU: 'Luxembourg', LV: 'Latvia', MT: 'Malta',
  NL: 'Netherlands', PT: 'Portugal', SI: 'Slovenia', SK: 'Slovakia',
};

export function Onboarding() {
  const { me } = useApp();
  const steps = ['profile', 'phone', 'kyc'] as const;
  const i = steps.indexOf(me!.next!);
  return (
    <>
      <p className="small muted" aria-live="polite">Step {i + 1} of 3</p>
      {me!.next === 'profile' && <Profile />}
      {me!.next === 'phone' && <Phone />}
      {me!.next === 'kyc' && <Kyc />}
      <p className="small muted" style={{ marginTop: 20 }}>Signed in as {me!.email}. <button className="link" onClick={signOut}>Sign out</button></p>
    </>
  );
}

function Profile() {
  const { me, config, refreshMe } = useApp();
  const [f, setF] = useState({
    legalName: me!.legalName ?? '', dateOfBirth: me!.dateOfBirth ?? '', country: me!.country ?? 'GB',
    line1: me!.address?.line1 ?? '', line2: me!.address?.line2 ?? '', city: me!.address?.city ?? '', postcode: me!.address?.postcode ?? '',
  });
  const [terms, setTerms] = useState(false);
  const [err, setErr] = useState('');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr('');
    try {
      await api('/api/me/profile', { method: 'PUT', body: { legalName: f.legalName, dateOfBirth: f.dateOfBirth, country: f.country, address: { line1: f.line1, line2: f.line2 || undefined, city: f.city, postcode: f.postcode }, acceptTerms: terms } });
      await refreshMe();
    } catch (e) { setErr((e as Error).message); }
  };
  const countries = Object.keys(config?.sendingCountries ?? {}).sort((a, b) => COUNTRY_NAMES[a]!.localeCompare(COUNTRY_NAMES[b]!));
  return (
    <form onSubmit={submit}>
      <h1>About you</h1>
      <p className="lead">The law requires us to know who sends money. Use your name exactly as it appears on your ID.</p>
      <div className="card">
        <label htmlFor="ln">Full legal name</label>
        <input id="ln" className="field" autoComplete="name" required value={f.legalName} onChange={set('legalName')} />
        <label htmlFor="dob">Date of birth</label>
        <input id="dob" className="field" type="date" autoComplete="bday" required value={f.dateOfBirth} onChange={set('dateOfBirth')} />
        <label htmlFor="ct">Country you live in</label>
        <select id="ct" value={f.country} onChange={set('country')}>{countries.map((c) => <option key={c} value={c}>{COUNTRY_NAMES[c]} ({config!.sendingCountries[c]})</option>)}</select>
        <label htmlFor="a1">Address</label>
        <input id="a1" className="field" autoComplete="address-line1" required value={f.line1} onChange={set('line1')} />
        <label htmlFor="a2">Address line 2 (optional)</label>
        <input id="a2" className="field" autoComplete="address-line2" value={f.line2} onChange={set('line2')} />
        <div className="row">
          <div style={{ flex: 1 }}><label htmlFor="ci">Town or city</label><input id="ci" className="field" autoComplete="address-level2" required value={f.city} onChange={set('city')} /></div>
          <div style={{ flex: 1 }}><label htmlFor="pc">Postcode</label><input id="pc" className="field" autoComplete="postal-code" required value={f.postcode} onChange={set('postcode')} /></div>
        </div>
        <label className="check"><input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} /> <span>I accept the <Link to="/legal/terms">terms of service</Link> and have read the <Link to="/legal/privacy">privacy notice</Link> and <Link to="/legal/complaints">complaints procedure</Link>.</span></label>
        <ErrorText error={err} />
        <button className="btn" disabled={!terms}>Continue</button>
      </div>
    </form>
  );
}

function Phone() {
  const { refreshMe } = useApp();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<{ devCode?: string } | null>(null);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr('');
    try {
      if (!sent) setSent(await api('/api/me/phone/start', { body: { phone } }));
      else { await api('/api/me/phone/verify', { body: { code } }); await refreshMe(); }
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <form onSubmit={submit}>
      <h1>Your mobile number</h1>
      <p className="lead">We text you a code to confirm payments and changes to your account.</p>
      <div className="card">
        <label htmlFor="ph">Mobile number, with country code</label>
        <input id="ph" className="field" type="tel" autoComplete="tel" placeholder="+44 7700 900123" required value={phone} disabled={!!sent} onChange={(e) => setPhone(e.target.value)} />
        {sent && (
          <>
            <label htmlFor="pcd">6-digit code</label>
            <input id="pcd" className="field code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
            {sent.devCode && <p className="small muted">Sandbox code: {sent.devCode}</p>}
          </>
        )}
        <ErrorText error={err} />
        <button className="btn" disabled={!!sent && code.length !== 6}>{sent ? 'Confirm' : 'Text me a code'}</button>
        {sent && <button type="button" className="link" onClick={() => { setSent(null); setCode(''); }}>Change number</button>}
      </div>
    </form>
  );
}

declare global { interface Window { snsWebSdk?: any } }

function Kyc() {
  const { me, config, refreshMe } = useApp();
  const [err, setErr] = useState('');
  const [started, setStarted] = useState(false);
  const poll = useRef<number>(undefined);

  useEffect(() => {
    if (me!.kycStatus !== 'pending' && !started) return;
    poll.current = window.setInterval(() => refreshMe(), 3000);
    return () => clearInterval(poll.current);
  }, [me, started, refreshMe]);

  const start = async () => {
    setErr('');
    try {
      const s = await api<{ token: string; sdk: string }>('/api/kyc/session', { body: {} });
      setStarted(true);
      if (s.sdk === 'sumsub') {
        await new Promise<void>((res, rej) => {
          if (window.snsWebSdk) return res();
          const sc = document.createElement('script');
          sc.src = 'https://static.sumsub.com/idensic/static/sns-websdk-builder.js';
          sc.onload = () => res(); sc.onerror = () => rej(new Error('Could not load the verification tool. Check your connection.'));
          document.body.appendChild(sc);
        });
        window.snsWebSdk.init(s.token, () => api('/api/kyc/session', { body: {} }).then((x: any) => x.token))
          .withConf({ lang: 'en' }).withOptions({ addViewportTag: false, adaptIframeHeight: true })
          .on('idCheck.onApplicantSubmitted', () => refreshMe())
          .build().launch('#sumsub');
      }
    } catch (e) { setErr((e as Error).message); }
  };

  const status = me!.kycStatus;
  return (
    <>
      <h1>Verify your identity</h1>
      <p className="lead">Required once, by law. You'll photograph your passport, driving licence or national ID, then take a selfie. It takes about two minutes.</p>
      {status === 'retry_required' && <p className="notice warn">We couldn't verify you from what you sent. Please try again with a clear photo of a valid ID.</p>}
      {status === 'on_hold' && <p className="notice">Our team is reviewing your verification. We'll email you, usually within one business day.</p>}
      {status === 'rejected' && <p className="notice bad">We are unable to verify your identity. If you think this is a mistake, contact support@zuri.example.</p>}
      <div id="sumsub" />
      {config?.mode === 'sandbox' && (status === 'pending' || started) && <SandboxKyc onDone={refreshMe} />}
      {status === 'pending' && config?.mode === 'live' && <p className="muted" aria-live="polite">Checking your documents…</p>}
      {!started && ['not_started', 'retry_required', 'pending'].includes(status) && <button className="btn" onClick={start}>{status === 'pending' ? 'Continue verification' : 'Start verification'}</button>}
      <ErrorText error={err} />
      <p className="small muted" style={{ marginTop: 12 }}>Our verification partner checks your documents. Zuri receives the result and keeps the records the law requires.</p>
    </>
  );
}

function SandboxKyc({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const decide = async (answer: string) => { setBusy(true); await api('/api/sandbox/kyc', { body: { answer } }); setTimeout(onDone, 1500); };
  return (
    <div className="card">
      <h2>Sandbox verification</h2>
      <p className="small muted">In live mode the verification partner's ID and selfie check appears here. Pick the result to simulate:</p>
      <div className="stack">
        <button className="btn" disabled={busy} onClick={() => decide('approved')}>Approve</button>
        <button className="btn alt" disabled={busy} onClick={() => decide('retry_required')}>Ask to retry</button>
        <button className="btn alt" disabled={busy} onClick={() => decide('on_hold')}>Send to manual review</button>
        <button className="btn danger" disabled={busy} onClick={() => decide('rejected')}>Reject</button>
      </div>
    </div>
  );
}
