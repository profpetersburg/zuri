import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { useApp } from '../state.tsx';
import { ErrorText } from '../ui.tsx';
import { Link } from '../router.tsx';

// Live mode: OpenID Connect authorization code flow with PKCE against the identity provider.
export async function oidcStart(issuer: string, clientId: string, audience: string, callback = '/auth/callback') {
  const disc = await (await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`)).json();
  const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const state = b64(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('oidc', JSON.stringify({ verifier, state, tokenEndpoint: disc.token_endpoint, callback }));
  const u = new URL(disc.authorization_endpoint);
  Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: `${location.origin}${callback}`, scope: 'openid email', code_challenge: challenge, code_challenge_method: 'S256', state, audience })
    .forEach(([k, v]) => u.searchParams.set(k, v));
  location.href = u.toString();
}
const b64 = (a: Uint8Array) => btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Exchanges the authorization code for an id_token; returns it for the server to verify. */
export async function oidcFinish(clientId: string): Promise<string> {
  const saved = JSON.parse(sessionStorage.getItem('oidc') ?? '{}');
  const q = new URLSearchParams(location.search);
  if (!q.get('code') || q.get('state') !== saved.state) throw new Error('Sign-in was interrupted. Please try again.');
  const res = await fetch(saved.tokenEndpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: q.get('code')!, redirect_uri: `${location.origin}${saved.callback}`, client_id: clientId, code_verifier: saved.verifier }),
  });
  const tok = await res.json();
  sessionStorage.removeItem('oidc');
  if (!tok.id_token) throw new Error('Sign-in failed. Please try again.');
  return tok.id_token;
}

export function OidcCallback() {
  const { config } = useApp();
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!config?.oidc) return;
    (async () => {
      const idToken = await oidcFinish(config.oidc!.clientId);
      await api('/api/auth/oidc', { body: { idToken } });
      location.replace('/');
    })().catch((e) => setErr(e.message));
  }, [config]);
  return <>{err ? <><ErrorText error={err} /><Link to="/">Back</Link></> : <p className="muted">Signing you in…</p>}</>;
}

export function SignIn() {
  const { config, refreshMe } = useApp();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<{ devCode?: string } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  if (config?.oidc) {
    return (
      <>
        <h1>Send money home, fee-light.</h1>
        <p className="lead">Fast transfers to bank accounts and mobile wallets in Kenya, Nigeria, Ghana, Uganda, Tanzania, Rwanda, Senegal and Ethiopia.</p>
        <button className="btn" onClick={() => oidcStart(config.oidc!.issuer, config.oidc!.clientId, config.oidc!.audience).catch((e) => setErr(e.message))}>Sign in or create an account</button>
        <ErrorText error={err} />
        <Footer />
      </>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      if (!sent) setSent(await api('/api/auth/code', { body: { email } }));
      else { await api('/api/auth/verify', { body: { email, code } }); await refreshMe(); }
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  return (
    <form onSubmit={submit}>
      <h1>Send money home, fee-light.</h1>
      <p className="lead">Sign in or create an account with your email. We'll send you a code; there's no password to remember.</p>
      <div className="card">
        <label htmlFor="em">Email</label>
        <input id="em" className="field" type="email" autoComplete="email" required value={email} disabled={!!sent} onChange={(e) => setEmail(e.target.value)} />
        {sent && (
          <>
            <label htmlFor="cd">6-digit code from your email</label>
            <input id="cd" className="field code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
            {sent.devCode && <p className="small muted">Sandbox code: {sent.devCode}</p>}
          </>
        )}
        <ErrorText error={err} />
        <button className="btn" disabled={busy || (!!sent && code.length !== 6)}>{sent ? 'Sign in' : 'Email me a code'}</button>
        {sent && <button type="button" className="link" onClick={() => { setSent(null); setCode(''); }}>Use a different email</button>}
      </div>
      <Footer />
    </form>
  );
}

function Footer() {
  return <p className="small muted" style={{ marginTop: 16 }}>By continuing you agree to our <Link to="/legal/terms">terms</Link> and <Link to="/legal/privacy">privacy notice</Link>.</p>;
}
