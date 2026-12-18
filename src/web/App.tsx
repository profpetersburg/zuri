import { useEffect, useState, type ReactElement } from 'react';
import { api, onAuthEvent } from './api.ts';
import { Link, useRouter, match } from './router.tsx';
import { AppProvider, useApp } from './state.tsx';
import { SignIn, OidcCallback } from './pages/auth.tsx';
import { Onboarding } from './pages/onboarding.tsx';
import { SendAmount, ChooseRecipient, Review } from './pages/send.tsx';
import { Recipients, AddRecipientPage } from './pages/recipients.tsx';
import { Activity, TransferDetail, Receipt } from './pages/transfers.tsx';
import { Account, Alerts, Help, Legal } from './pages/account.tsx';
import { SandboxCheckout, Inbox } from './pages/sandbox.tsx';
import { Modal } from './ui.tsx';

export function CustomerApp() {
  return <AppProvider><Shell /></AppProvider>;
}

const ROUTES: [string, (p: Record<string, string>) => ReactElement][] = [
  ['/', () => <SendAmount />],
  ['/send/recipient', () => <ChooseRecipient />],
  ['/send/review', () => <Review />],
  ['/recipients', () => <Recipients />],
  ['/recipients/new', () => <AddRecipientPage />],
  ['/activity', () => <Activity />],
  ['/transfers/:id', (p) => <TransferDetail id={p.id!} />],
  ['/transfers/:id/receipt', (p) => <Receipt id={p.id!} />],
  ['/alerts', () => <Alerts />],
  ['/account', () => <Account />],
  ['/sandbox/checkout/:id', (p) => <SandboxCheckout id={p.id!} />],
];
const PUBLIC: [string, (p: Record<string, string>) => ReactElement][] = [
  ['/help', () => <Help />],
  ['/legal/:doc', (p) => <Legal doc={p.doc!} />],
  ['/auth/callback', () => <OidcCallback />],
];

function Shell() {
  const { config, me, refreshMe } = useApp();
  const { path } = useRouter();
  const [inbox, setInbox] = useState(false);
  // A 401 elsewhere means the session ended: re-check once (not for /api/me itself, which would loop).
  useEffect(() => onAuthEvent((code, path) => { if (code === 'signed_out' && path !== '/api/me') refreshMe(); }), [refreshMe]);

  const pathname = path.split('?')[0]!;
  let page: ReactElement | null = null;
  for (const [pattern, render] of PUBLIC) { const m = match(pattern, pathname); if (m) page = render(m); }
  if (!page) {
    if (me === undefined || !config) page = <p className="muted" style={{ padding: 20 }}>Loading…</p>;
    else if (me === null) page = <SignIn />;
    else if (me.next && !pathname.startsWith('/help') && !pathname.startsWith('/account')) page = <Onboarding />;
    else {
      for (const [pattern, render] of ROUTES) { const m = match(pattern, pathname); if (m) { page = render(m); break; } }
      page ??= <><h1>Page not found</h1><Link to="/">Go home</Link></>;
    }
  }
  const tabs = me && !me.next;
  return (
    <div className="app">
      {config?.mode === 'sandbox' && (
        <div className="banner">Sandbox: no real money moves. {me && <button onClick={() => setInbox(true)}>Messages</button>}</div>
      )}
      <header className="top">
        <Link to="/" className="logo">zuri<i /></Link>
        {me && <div className="row small">{me.kycStatus === 'approved' && <span className="tag ok">Verified</span>}<Link to="/help">Help</Link></div>}
      </header>
      <main id="main">{page}</main>
      {tabs && (
        <nav className="tabs" aria-label="Main">
          {[['/', '↗', 'Send'], ['/activity', '☰', 'Activity'], ['/recipients', '☺', 'Recipients'], ['/account', '⚙', 'Account']].map(([to, icon, label]) => (
            <Link key={to} to={to!} current={to === '/' ? pathname === '/' || pathname.startsWith('/send') : pathname.startsWith(to!)}><span aria-hidden="true">{icon}</span>{label}</Link>
          ))}
        </nav>
      )}
      {inbox && <Modal title="Sandbox messages" onClose={() => setInbox(false)}><Inbox /></Modal>}
    </div>
  );
}

export async function signOut() {
  await api('/api/auth/logout', { body: {} });
  location.href = '/';
}
