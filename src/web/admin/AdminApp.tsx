// Back-office console (staff). Every screen calls role-gated, audited /api/admin endpoints.
import { useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, onAuthEvent } from '../api.ts';
import { ErrorText, Loading, Modal, useLoad, useToast } from '../ui.tsx';
import { Link, match, useRouter } from '../router.tsx';
import { dateTime, money } from '../format.ts';
import { oidcFinish, oidcStart } from '../pages/auth.tsx';

type Staff = { id: string; name: string; email: string; role: 'support' | 'compliance' | 'mlro' | 'finance' | 'admin' };
type Role = Staff['role'];

const NAV: [string, string, Role[]][] = [
  ['/admin', 'Overview', ['support', 'compliance', 'mlro', 'finance', 'admin']],
  ['/admin/cases', 'Cases', ['support', 'compliance', 'mlro', 'finance']],
  ['/admin/transfers', 'Transfers', ['support', 'compliance', 'mlro', 'finance']],
  ['/admin/customers', 'Customers', ['support', 'compliance', 'mlro', 'finance']],
  ['/admin/complaints', 'Complaints', ['support', 'compliance', 'mlro']],
  ['/admin/finance', 'Finance', ['finance', 'mlro']],
  ['/admin/config', 'Configuration', ['support', 'compliance', 'mlro', 'finance', 'admin']],
  ['/admin/audit', 'Audit log', ['mlro', 'admin']],
  ['/admin/staff', 'Staff', ['mlro', 'admin']],
];

export function AdminApp() {
  const [me, setMe] = useState<Staff | null | undefined>(undefined);
  const { path } = useRouter();
  const load = () => api<Staff>('/api/admin/me').then(setMe).catch(() => setMe(null));
  useEffect(() => { load(); return onAuthEvent(() => setMe(null)); }, []);
  if (path === '/admin/callback') return <StaffCallback />;
  if (me === undefined) return <p className="muted" style={{ padding: 24 }}>Loading…</p>;
  if (!me) return <StaffSignIn onDone={load} />;
  const nav = NAV.filter(([, , roles]) => roles.includes(me.role));
  const signOut = async () => { await api('/api/admin/auth/logout', { body: {} }); setMe(null); };
  return (
    <div className="admin">
      <aside>
        <div className="brand" style={{ marginBottom: 12 }}>zuri <span className="small muted">back office</span></div>
        <nav>{nav.map(([to, label]) => <Link key={to} to={to} current={to === '/admin' ? path === to : path.startsWith(to)}>{label}</Link>)}</nav>
        <p className="small muted" style={{ marginTop: 16 }}>{me.name}<br />{me.role}</p>
        <button className="btn-sm" onClick={signOut}>Sign out</button>
      </aside>
      <main><Screen path={path} me={me} /></main>
    </div>
  );
}

function Screen({ path, me }: { path: string; me: Staff }) {
  let m;
  if (path === '/admin') return <Overview />;
  if (path === '/admin/cases') return <Cases me={me} />;
  if (path === '/admin/transfers') return <Transfers />;
  if ((m = match('/admin/transfers/:id', path))) return <TransferDetail id={m.id!} me={me} />;
  if (path === '/admin/customers') return <Customers />;
  if ((m = match('/admin/customers/:id', path))) return <CustomerDetail id={m.id!} me={me} />;
  if (path === '/admin/complaints') return <Complaints />;
  if (path === '/admin/finance') return <Finance me={me} />;
  if (path === '/admin/config') return <Config me={me} />;
  if (path === '/admin/audit') return <Audit />;
  if (path === '/admin/staff') return <StaffList me={me} />;
  return <h1>Not found</h1>;
}

// ---------------------------------------------------------------- sign-in
function StaffSignIn({ onDone }: { onDone: () => void }) {
  const cfg = useLoad(() => api<any>('/api/config'), []);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<{ devCode?: string } | null>(null);
  const [err, setErr] = useState('');
  if (!cfg.data) return <Loading error={cfg.error} />;
  const o = cfg.data.oidc;
  return (
    <div className="app" style={{ maxWidth: 420, margin: '60px auto' }}>
      <h1>Zuri back office</h1>
      {o ? (
        <button className="btn" onClick={() => oidcStart(o.issuer, o.clientId, o.audience, '/admin/callback').catch((e) => setErr(e.message))}>Sign in with company SSO</button>
      ) : !sent ? (
        <form onSubmit={async (e) => { e.preventDefault(); setErr(''); try { setSent(await api('/api/admin/auth/code', { body: { email } })); } catch (x) { setErr((x as Error).message); } }}>
          <label htmlFor="se">Staff email</label>
          <input id="se" className="field" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="btn">Send code</button>
          <p className="small muted">Sandbox staff: support@, compliance@, compliance2@, mlro@, finance@ and admin@zuri.test</p>
        </form>
      ) : (
        <form onSubmit={async (e) => { e.preventDefault(); setErr(''); try { await api('/api/admin/auth/verify', { body: { email, code } }); onDone(); } catch (x) { setErr((x as Error).message); } }}>
          {sent.devCode && <p className="notice">Sandbox code: <b>{sent.devCode}</b></p>}
          <label htmlFor="sc">Code</label>
          <input id="sc" className="field code-input" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          <button className="btn">Sign in</button>
        </form>
      )}
      <ErrorText error={err} />
    </div>
  );
}

function StaffCallback() {
  const [err, setErr] = useState('');
  useEffect(() => {
    (async () => {
      const cfg = await api<any>('/api/config');
      const idToken = await oidcFinish(cfg.oidc.clientId);
      await api('/api/admin/auth/oidc', { body: { idToken } });
      location.replace('/admin');
    })().catch((e) => setErr(e.message));
  }, []);
  return <div style={{ padding: 24 }}>{err ? <ErrorText error={err} /> : 'Signing you in…'}</div>;
}

// ---------------------------------------------------------------- shared bits
const Status = ({ s }: { s: string }) => <span className={`pill s-${s}`}>{s.replace(/_/g, ' ')}</span>;
const Sev = ({ s }: { s: string }) => <span className={`sev-${s}`}>{s}</span>;
const can = (me: Staff, ...roles: Role[]) => roles.includes(me.role);

function Table({ cols, rows, empty = 'Nothing here.' }: { cols: ReactNode[]; rows: ReactNode[][]; empty?: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  return (
    <table className="grid">
      <thead><tr>{cols.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
    </table>
  );
}

/** Asks for a written reason, then runs the action. */
function useReasonPrompt() {
  const [p, setP] = useState<{ title: string; label: string; run: (reason: string) => Promise<unknown> } | null>(null);
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const ask = (title: string, run: (reason: string) => Promise<unknown>, label = 'Reason (recorded in the audit log)') => { setText(''); setErr(''); setP({ title, label, run }); };
  const ui = p && (
    <Modal title={p.title} onClose={() => setP(null)}>
      <label htmlFor="rp">{p.label}</label>
      <textarea id="rp" className="field" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
      <ErrorText error={err} />
      <button className="btn" disabled={busy || text.trim().length < 5} onClick={async () => {
        setBusy(true); setErr('');
        try { await p.run(text.trim()); setP(null); toast('Done'); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      }}>Confirm</button>
    </Modal>
  );
  return { ask, ui };
}

// ---------------------------------------------------------------- overview
function Overview() {
  const r = useLoad(() => api<any>('/api/admin/reports/summary'), []);
  if (!r.data) return <Loading error={r.error} />;
  const d = r.data;
  return (
    <>
      <h1>Overview (last 30 days)</h1>
      {(d.jobs.failed > 0 || d.jobs.overdue > 0) && <p className="notice warn">Background jobs: {d.jobs.failed} failed, {d.jobs.overdue} overdue. Check the worker.</p>}
      <div className="cols">
        <div>
          <h2>Corridors</h2>
          <Table cols={['Corridor', 'Transfers', 'Delivered', 'Volume', 'Median time']} rows={d.byCorridor.map((c: any) => [
            `${c.from_currency} → ${c.country}`, <span className="num">{c.transfers}</span>, <span className="num">{c.delivered}</span>,
            money(c.volume_minor, c.from_currency), c.median_seconds ? `${Math.round(c.median_seconds / 60)} min` : '–'])} />
        </div>
        <div>
          <h2>By status</h2>
          <Table cols={['Status', 'Count']} rows={d.byStatus.map((s: any) => [<Status s={s.status} />, s.n])} />
          <h2>Failure reasons</h2>
          <Table cols={['Code', 'Count']} rows={d.failures.map((f: any) => [<code>{f.failure_code}</code>, f.n])} empty="No failures." />
          <h2>Open cases</h2>
          <Table cols={['Type', 'Severity', 'Count']} rows={d.openCases.map((c: any) => [c.type, <Sev s={c.severity} />, c.n])} empty="No open cases." />
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- cases
function Cases({ me }: { me: Staff }) {
  const [status, setStatus] = useState<'open' | 'closed'>('open');
  const [type, setType] = useState('');
  const list = useLoad(() => api<any[]>(`/api/admin/cases?status=${status}${type ? `&type=${type}` : ''}`), [status, type]);
  const { ask, ui } = useReasonPrompt();
  const decide = (k: any, decision: string, title: string) => ask(title, async (reason) => { await api(`/api/admin/cases/${k.id}/decide`, { body: { decision, reason } }); list.reload(); });
  return (
    <>
      <h1>Cases</h1>
      <div className="toolbar">
        <select className="field" value={status} onChange={(e) => setStatus(e.target.value as 'open')}><option value="open">Open</option><option value="closed">Closed</option></select>
        <select className="field" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>{['screening', 'monitoring', 'kyc', 'complaint', 'reconciliation'].map((t) => <option key={t}>{t}</option>)}
        </select>
      </div>
      {!list.data ? <Loading error={list.error} /> : (
        <Table cols={['Severity', 'Type', 'Summary', 'Customer', 'Transfer', 'Opened', '']} empty="No cases." rows={list.data.map((k) => [
          <Sev s={k.severity} />, k.type,
          <>{k.summary}{k.status === 'pending_second_approval' && <div className="small sev-medium">Awaiting second approval (first: {k.first_decision_by_name})</div>}{k.outcome && <div className="small muted">Outcome: {k.outcome} – {k.decision_reason}</div>}</>,
          k.user_id ? <Link to={`/admin/customers/${k.user_id}`}>{k.legal_name ?? k.email}</Link> : '–',
          k.transfer_id ? <><Link to={`/admin/transfers/${k.transfer_id}`}>{k.reference}</Link><div className="small">{money(k.send_minor, k.from_currency)} · {k.transfer_status?.replace(/_/g, ' ')}</div></> : '–',
          dateTime(k.created_at),
          k.status !== 'closed' && can(me, 'compliance', 'mlro') ? (
            <div className="toolbar" style={{ margin: 0 }}>
              {k.type === 'kyc' ? <>
                <button className="btn-sm primary" onClick={() => decide(k, 'release', 'Approve customer')}>Approve</button>
                <button className="btn-sm" onClick={() => decide(k, 'reject', 'Reject customer')}>Reject</button>
              </> : <>
                <button className="btn-sm primary" onClick={() => decide(k, 'release', 'Release (false positive)')}>Release</button>
                <button className="btn-sm" onClick={() => decide(k, 'reject', 'Reject and refund')}>Reject &amp; refund</button>
                {can(me, 'mlro') && <button className="btn-sm" onClick={() => decide(k, 'confirm', 'Confirm match (freezes funds and customer)')}>Confirm match</button>}
                {k.severity === 'low' && <button className="btn-sm" onClick={() => decide(k, 'dismiss', 'Dismiss')}>Dismiss</button>}
              </>}
            </div>
          ) : k.status !== 'closed' && can(me, 'finance') && k.type === 'reconciliation' ? (
            <button className="btn-sm" onClick={() => decide(k, 'dismiss', 'Dismiss')}>Dismiss</button>
          ) : null,
        ])} />
      )}
      {ui}
    </>
  );
}

// ---------------------------------------------------------------- transfers
function Transfers() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState({ q: '', status: '' });
  const list = useLoad(() => api<any[]>(`/api/admin/transfers?${new URLSearchParams(Object.entries(search).filter(([, v]) => v))}`), [search]);
  return (
    <>
      <h1>Transfers</h1>
      <form className="toolbar" onSubmit={(e) => { e.preventDefault(); setSearch({ q, status }); }}>
        <input className="field" placeholder="Reference or email" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="field" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {['awaiting_payment', 'paid', 'screening', 'on_hold', 'payout_sent', 'payout_unknown', 'payout_failed', 'delivered', 'refund_pending', 'refunded', 'frozen', 'expired', 'cancelled'].map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
        </select>
        <button className="btn-sm primary">Search</button>
      </form>
      {!list.data ? <Loading error={list.error} /> : (
        <Table cols={['Reference', 'Customer', 'Sent', 'Receives', 'Status', 'Created']} rows={list.data.map((t) => [
          <Link to={`/admin/transfers/${t.id}`}>{t.reference}</Link>, t.legal_name ?? t.email,
          money(t.send_minor, t.from_currency), money(t.receive_minor, t.to_currency), <Status s={t.status} />, dateTime(t.created_at)])} />
      )}
    </>
  );
}

function TransferDetail({ id, me }: { id: string; me: Staff }) {
  const d = useLoad(() => api<any>(`/api/admin/transfers/${id}`), [id]);
  const { ask, ui } = useReasonPrompt();
  const toast = useToast();
  if (!d.data) return <Loading error={d.error} />;
  const { transfer: t, events, ledger, payoutAttempts, refunds, cases, screening } = d.data;
  const act = (path: string, title: string) => ask(title, async (reason) => { await api(`/api/admin/transfers/${id}/${path}`, { body: { reason } }); d.reload(); });
  return (
    <>
      <Link to="/admin/transfers">‹ Transfers</Link>
      <h1>{t.reference} <Status s={t.status} /></h1>
      <div className="toolbar">
        {can(me, 'support', 'finance', 'mlro') && ['paid', 'screening', 'payout_failed'].includes(t.status) && <button className="btn-sm" onClick={() => act('refund', 'Refund this transfer')}>Refund</button>}
        {can(me, 'compliance', 'mlro') && t.status === 'screening' && <button className="btn-sm" onClick={() => act('hold', 'Hold for review')}>Hold</button>}
        {['payout_sent', 'payout_unknown'].includes(t.status) && <button className="btn-sm" onClick={async () => { await api(`/api/admin/transfers/${id}/recheck`, { body: {} }); toast('Status check queued'); setTimeout(d.reload, 1500); }}>Check payout status</button>}
      </div>
      <div className="cols">
        <div className="card brk">
          <div><span>Customer</span><span><Link to={`/admin/customers/${t.user_id}`}>{t.legal_name}</Link></span></div>
          <div><span>Send</span><span>{money(t.send_minor, t.from_currency)}</span></div>
          <div><span>Fee</span><span>{money(t.fee_minor, t.from_currency)}</span></div>
          <div><span>Total charged</span><span>{money(t.total_minor, t.from_currency)}</span></div>
          <div><span>Receives</span><span>{money(t.receive_minor, t.to_currency)}</span></div>
          <div><span>Recipient</span><span>{t.recipient?.name} · {t.recipient?.method === 'bank' ? t.recipient?.bank_name : 'mobile money'} · {t.recipient?.account_masked}</span></div>
          <div><span>Payment</span><span><code>{t.payment_intent_id ?? t.payment_session_id}</code></span></div>
          {t.failure_code && <div><span>Failure</span><span><code>{t.failure_code}</code></span></div>}
          {t.hold_reason && <div><span>Hold reason</span><span>{t.hold_reason}</span></div>}
        </div>
        <div>
          <h2>Timeline</h2>
          <Table cols={['When', 'From', 'To', 'By', 'Reason']} rows={events.map((e: any) => [dateTime(e.at), e.from_status ?? '–', e.to_status, e.actor, e.reason ?? ''])} />
        </div>
      </div>
      <h2>Payout attempts</h2>
      <Table cols={['#', 'Reference', 'Status', 'Provider ref', 'Error', 'Created']} empty="None." rows={payoutAttempts.map((a: any) => [a.attempt, <code>{a.reference}</code>, a.status, a.provider_id ?? '', a.failure_code ?? '', dateTime(a.created_at)])} />
      <h2>Refunds</h2>
      <Table cols={['Amount', 'Status', 'Reason', 'Created']} empty="None." rows={refunds.map((r: any) => [money(r.amount_minor, r.currency), r.status, r.reason, dateTime(r.created_at)])} />
      <h2>Screening</h2>
      <Table cols={['Subject', 'Name', 'Result', 'When']} empty="Not screened yet." rows={screening.map((s: any) => [s.subject, s.name, s.result, dateTime(s.created_at)])} />
      <h2>Cases</h2>
      <Table cols={['Type', 'Severity', 'Summary', 'Status']} empty="None." rows={cases.map((k: any) => [k.type, <Sev s={k.severity} />, k.summary, `${k.status}${k.outcome ? ` (${k.outcome})` : ''}`])} />
      <h2>Ledger</h2>
      <Table cols={['Posting', 'Account', 'Currency', 'Amount']} empty="No entries." rows={ledger.map((l: any) => [l.kind, <code>{l.account}</code>, l.currency, <span className="num">{money(l.amount_minor, l.currency, { symbol: false })}</span>])} />
      {ui}
    </>
  );
}

// ---------------------------------------------------------------- customers
function Customers() {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<any[] | null>(null);
  const [err, setErr] = useState('');
  return (
    <>
      <h1>Customers</h1>
      <form className="toolbar" onSubmit={async (e) => { e.preventDefault(); setErr(''); try { setRows(await api(`/api/admin/customers?q=${encodeURIComponent(q)}`)); } catch (x) { setErr((x as Error).message); } }}>
        <input className="field" placeholder="Name, email or ID (min 2 characters)" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn-sm primary">Search</button>
      </form>
      <p className="small muted">Searches and views are recorded in the audit log.</p>
      <ErrorText error={err} />
      {rows && <Table cols={['Name', 'Email', 'Country', 'Verification', 'Status', 'Joined']} empty="No matches." rows={rows.map((u) => [
        <Link to={`/admin/customers/${u.id}`}>{u.legal_name ?? '(no name)'}</Link>, u.email, u.country ?? '', `${u.kyc_status} (tier ${u.kyc_tier})`, u.status, dateTime(u.created_at)])} />}
    </>
  );
}

function CustomerDetail({ id, me }: { id: string; me: Staff }) {
  const d = useLoad(() => api<any>(`/api/admin/customers/${id}`), [id]);
  const { ask, ui } = useReasonPrompt();
  if (!d.data) return <Loading error={d.error} />;
  const { user: u, recipients, transfers, cases, screening, sessions, messages } = d.data;
  return (
    <>
      <Link to="/admin/customers">‹ Customers</Link>
      <h1>{u.legal_name ?? u.email} <span className={`pill s-${u.status === 'active' ? 'delivered' : 'frozen'}`}>{u.status}</span></h1>
      <div className="toolbar">
        {can(me, 'compliance', 'mlro') && u.status === 'active' && <button className="btn-sm" onClick={() => ask('Freeze customer', async (reason) => { await api(`/api/admin/customers/${id}/status`, { body: { status: 'frozen', reason } }); d.reload(); })}>Freeze</button>}
        {can(me, 'compliance', 'mlro') && u.status === 'frozen' && <button className="btn-sm" onClick={() => ask('Unfreeze customer', async (reason) => { await api(`/api/admin/customers/${id}/status`, { body: { status: 'active', reason } }); d.reload(); })}>Unfreeze</button>}
        {can(me, 'mlro') && <button className="btn-sm" onClick={() => ask(`Set limits tier to ${u.kyc_tier === 1 ? 2 : 1}`, async (reason) => { await api(`/api/admin/customers/${id}/tier`, { body: { tier: u.kyc_tier === 1 ? 2 : 1, reason } }); d.reload(); })}>Change tier</button>}
      </div>
      <div className="cols">
        <div className="card brk">
          <div><span>Email</span><span>{u.email}</span></div>
          <div><span>Mobile</span><span>{u.phone ? `+${u.phone}` : '–'}</span></div>
          <div><span>Date of birth</span><span>{u.date_of_birth ?? '–'}</span></div>
          <div><span>Country</span><span>{u.country ?? '–'}</span></div>
          <div><span>Verification</span><span>{u.kyc_status}, tier {u.kyc_tier}</span></div>
          <div><span>Risk</span><span>{u.risk_level}</span></div>
          <div><span>Joined</span><span>{dateTime(u.created_at)}</span></div>
        </div>
        <div>
          <h2>Cases</h2>
          <Table cols={['Type', 'Severity', 'Summary', 'Status']} empty="None." rows={cases.map((k: any) => [k.type, <Sev s={k.severity} />, k.summary, k.status])} />
        </div>
      </div>
      <h2>Transfers</h2>
      <Table cols={['Reference', 'Sent', 'Receives', 'Status', 'Created']} empty="None." rows={transfers.map((t: any) => [<Link to={`/admin/transfers/${t.id}`}>{t.reference}</Link>, money(t.send_minor, t.from_currency), money(t.receive_minor, t.to_currency), <Status s={t.status} />, dateTime(t.created_at)])} />
      <h2>Recipients</h2>
      <Table cols={['Name', 'Verified name', 'Where', 'Account', '']} empty="None." rows={recipients.map((r: any) => [r.name, r.resolved_name ?? '–', `${r.country} ${r.method}${r.bank_name ? ` · ${r.bank_name}` : ''}`, r.account, r.deleted_at ? 'deleted' : ''])} />
      <div className="cols">
        <div><h2>Screening</h2><Table cols={['Subject', 'Name', 'Result', 'When']} empty="None." rows={screening.map((s: any) => [s.subject, s.name, s.result, dateTime(s.created_at)])} /></div>
        <div><h2>Sessions</h2><Table cols={['Started', 'Last seen', 'Device', 'Ended']} empty="None." rows={sessions.map((s: any) => [dateTime(s.created_at), dateTime(s.last_seen_at), <span className="small">{s.user_agent}</span>, s.revoked_at ? dateTime(s.revoked_at) : 'active'])} /></div>
      </div>
      <h2>Messages</h2>
      <Table cols={['When', 'Channel', 'Template', 'Status']} empty="None." rows={messages.map((m: any) => [dateTime(m.created_at), m.channel, m.template, m.status])} />
      {ui}
    </>
  );
}

// ---------------------------------------------------------------- complaints
function Complaints() {
  const list = useLoad(() => api<any[]>('/api/admin/complaints'), []);
  const { ask, ui } = useReasonPrompt();
  return (
    <>
      <h1>Complaints</h1>
      {!list.data ? <Loading error={list.error} /> : (
        <Table cols={['Due', 'Customer', 'Transfer', 'Complaint', 'Status', '']} empty="No complaints." rows={list.data.map((c) => [
          <span className={c.status === 'open' && new Date(c.due_at) < new Date() ? 'sev-high' : ''}>{dateTime(c.due_at)}</span>,
          <Link to={`/admin/customers/${c.user_id}`}>{c.email}</Link>,
          c.transfer_id ? <Link to={`/admin/transfers/${c.transfer_id}`}>{c.reference}</Link> : '–',
          <>{c.message}{c.resolution && <div className="small muted">Resolution: {c.resolution}</div>}</>,
          c.status,
          c.status === 'open' ? <button className="btn-sm" onClick={() => ask('Resolve complaint', async (resolution) => { await api(`/api/admin/complaints/${c.id}/resolve`, { body: { resolution } }); list.reload(); }, 'Final response sent to the customer')}>Resolve</button> : null,
        ])} />
      )}
      {ui}
    </>
  );
}

// ---------------------------------------------------------------- finance
function Finance({ me }: { me: Staff }) {
  const bal = useLoad(() => api<any>('/api/admin/finance/balances'), []);
  const breaks = useLoad(() => api<any[]>('/api/admin/finance/breaks'), []);
  const [day, setDay] = useState(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
  const [result, setResult] = useState<any>(null);
  const [err, setErr] = useState('');
  const { ask, ui } = useReasonPrompt();
  return (
    <>
      <h1>Finance</h1>
      <div className="cols">
        <div>
          <h2>Payout float (provider balances)</h2>
          {!bal.data ? <Loading error={bal.error} /> : (
            <Table cols={['Currency', 'Balance', 'Low threshold']} rows={Object.entries(bal.data.floats).map(([ccy, b]) => {
              const low = bal.data.lowThresholds?.[ccy] ?? 0;
              return [ccy, b == null ? <span className="sev-high">unavailable</span> : <span className={(b as number) < low ? 'sev-high' : ''}>{money(b as number, ccy)}</span>, money(low, ccy)];
            })} />
          )}
        </div>
        <div>
          <h2>Ledger balances</h2>
          {bal.data && <Table cols={['Account', 'Currency', 'Balance']} empty="No entries yet." rows={bal.data.ledger.map((l: any) => [<code>{l.account}</code>, l.currency, <span className="num">{money(l.balance, l.currency, { symbol: false })}</span>])} />}
          <p className="small muted">Debits are positive and credits negative; every posting sums to zero per currency.</p>
        </div>
      </div>
      <h2>Reconciliation</h2>
      {can(me, 'finance') && (
        <div className="toolbar">
          <input className="field" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          <button className="btn-sm primary" onClick={async () => { setErr(''); try { setResult(await api('/api/admin/finance/reconcile', { body: { day } })); breaks.reload(); } catch (e) { setErr((e as Error).message); } }}>Run for this day</button>
          {result && <span className="small">{result.day}: checked {result.charges} payments and {result.payouts} payouts; {result.openBreaks} open break(s).</span>}
        </div>
      )}
      <ErrorText error={err} />
      {!breaks.data ? <Loading error={breaks.error} /> : (
        <Table cols={['Day', 'Kind', 'Reference', 'Details', 'Resolved', '']} empty="No breaks. Our records match the providers'." rows={breaks.data.map((b) => [
          b.run_date, b.kind, <code>{b.reference}</code>, <code className="small">{JSON.stringify(b.details)}</code>,
          b.resolved_at ? `${dateTime(b.resolved_at)}: ${b.note}` : '',
          !b.resolved_at && can(me, 'finance') ? <button className="btn-sm" onClick={() => ask('Resolve break', async (note) => { await api(`/api/admin/finance/breaks/${b.id}/resolve`, { body: { note } }); breaks.reload(); }, 'What was wrong and what you did')}>Resolve</button> : null,
        ])} />
      )}
      {ui}
    </>
  );
}

// ---------------------------------------------------------------- configuration
function Config({ me }: { me: Staff }) {
  const c = useLoad(() => api<any>('/api/admin/config'), []);
  const { ask, ui } = useReasonPrompt();
  const [edit, setEdit] = useState<any>(null);
  const [err, setErr] = useState('');
  const toast = useToast();
  if (!c.data) return <Loading error={c.error} />;
  const save = async (path: string, body: unknown) => {
    setErr('');
    try { await api(`/api/admin/config/${path}`, { body }); setEdit(null); toast('Saved'); c.reload(); } catch (e) { setErr(e instanceof ApiError ? e.message : String(e)); }
  };
  const num = (k: string) => ({ value: edit?.[k] ?? '', onChange: (e: any) => setEdit({ ...edit, [k]: e.target.value }) });
  return (
    <>
      <h1>Configuration</h1>
      <p className="small muted">Every change is versioned and recorded in the audit log.</p>
      <h2>Corridors</h2>
      <Table cols={['Country', 'Method', 'Status', '']} rows={c.data.corridors.map((k: any) => [k.country, k.method,
        k.enabled ? 'open' : <span className="sev-high">paused: {k.paused_reason}</span>,
        can(me, 'mlro', 'admin', 'finance') ? (k.enabled
          ? <button className="btn-sm" onClick={() => ask(`Pause ${k.country} ${k.method}`, (reason) => api('/api/admin/config/corridors', { body: { country: k.country, method: k.method, enabled: false, reason } }).then(c.reload))}>Pause</button>
          : <button className="btn-sm" onClick={() => ask(`Reopen ${k.country} ${k.method}`, (reason) => api('/api/admin/config/corridors', { body: { country: k.country, method: k.method, enabled: true, reason } }).then(c.reload))}>Reopen</button>) : null])} />
      <h2>Pricing</h2>
      <Table cols={['Corridor', 'Fixed fee', 'Fee %', 'FX margin', 'Since', '']} rows={c.data.pricing.map((p: any) => [`${p.from_currency} → ${p.country}`, money(p.fee_fixed_minor, p.from_currency), `${p.fee_bps / 100}%`, `${p.margin_bps / 100}%`, dateTime(p.effective_from),
        can(me, 'finance', 'mlro') ? <button className="btn-sm" onClick={() => setEdit({ kind: 'pricing', fromCurrency: p.from_currency, country: p.country, feeFixedMinor: p.fee_fixed_minor, feeBps: p.fee_bps, marginBps: p.margin_bps, effectiveFrom: '' })}>Change</button> : null])} />
      {c.data.scheduledPricing.length > 0 && <p className="small">Scheduled: {c.data.scheduledPricing.map((p: any) => `${p.from_currency}→${p.country} from ${dateTime(p.effective_from)}`).join('; ')}</p>}
      <h2>Limits</h2>
      <Table cols={['Tier', 'Currency', 'Per transfer', '24 hours', '30 days', 'Year', '']} rows={c.data.limits.map((l: any) => [l.tier, l.currency, money(l.per_transfer, l.currency), money(l.daily, l.currency), money(l.rolling_30d, l.currency), money(l.yearly, l.currency),
        can(me, 'mlro') ? <button className="btn-sm" onClick={() => setEdit({ kind: 'limits', tier: l.tier, currency: l.currency, perTransfer: l.per_transfer, daily: l.daily, rolling30d: l.rolling_30d, yearly: l.yearly })}>Change</button> : null])} />
      <h2>Settings</h2>
      <Table cols={['Key', 'Value', '']} rows={c.data.settings.map((s: any) => [<code>{s.key}</code>, <code>{JSON.stringify(s.value)}</code>,
        can(me, 'mlro') ? <button className="btn-sm" onClick={() => setEdit({ kind: 'setting', key: s.key, value: JSON.stringify(s.value) })}>Change</button> : null])} />
      {edit && (
        <Modal title={edit.kind === 'pricing' ? `Pricing ${edit.fromCurrency} → ${edit.country}` : edit.kind === 'limits' ? `Limits tier ${edit.tier} ${edit.currency}` : edit.key} onClose={() => setEdit(null)}>
          {edit.kind === 'pricing' && <>
            <label>Fixed fee (minor units)</label><input className="field" inputMode="numeric" {...num('feeFixedMinor')} />
            <label>Fee (basis points)</label><input className="field" inputMode="numeric" {...num('feeBps')} />
            <label>FX margin (basis points)</label><input className="field" inputMode="numeric" {...num('marginBps')} />
            <label>Effective from (blank for now)</label><input className="field" type="datetime-local" {...num('effectiveFrom')} />
            <button className="btn" onClick={() => save('pricing', { fromCurrency: edit.fromCurrency, country: edit.country, feeFixedMinor: +edit.feeFixedMinor, feeBps: +edit.feeBps, marginBps: +edit.marginBps, ...(edit.effectiveFrom ? { effectiveFrom: new Date(edit.effectiveFrom).toISOString() } : {}) })}>Save</button>
          </>}
          {edit.kind === 'limits' && <>
            {['perTransfer', 'daily', 'rolling30d', 'yearly'].map((k) => <div key={k}><label>{k} (minor units)</label><input className="field" inputMode="numeric" {...num(k)} /></div>)}
            <button className="btn" onClick={() => save('limits', { tier: edit.tier, currency: edit.currency, perTransfer: +edit.perTransfer, daily: +edit.daily, rolling30d: +edit.rolling30d, yearly: +edit.yearly })}>Save</button>
          </>}
          {edit.kind === 'setting' && <>
            <label>Value (JSON)</label><textarea className="field" rows={3} {...num('value')} />
            <button className="btn" onClick={() => { let v; try { v = JSON.parse(edit.value); } catch { setErr('Not valid JSON.'); return; } save('settings', { key: edit.key, value: v }); }}>Save</button>
          </>}
          <ErrorText error={err} />
        </Modal>
      )}
      {ui}
    </>
  );
}

// ---------------------------------------------------------------- audit and staff
function Audit() {
  const [target, setTarget] = useState('');
  const [t, setT] = useState('');
  const list = useLoad(() => api<any[]>(`/api/admin/audit${t ? `?target=${encodeURIComponent(t)}` : ''}`), [t]);
  return (
    <>
      <h1>Audit log</h1>
      <form className="toolbar" onSubmit={(e) => { e.preventDefault(); setT(target); }}>
        <input className="field" placeholder="Target, e.g. transfer:<id> or user:<id>" value={target} onChange={(e) => setTarget(e.target.value)} />
        <button className="btn-sm primary">Filter</button>
      </form>
      {!list.data ? <Loading error={list.error} /> : <Table cols={['When', 'Actor', 'Action', 'Target', 'Details']} rows={list.data.map((a) => [dateTime(a.at), <code>{a.actor}</code>, a.action, <code>{a.target}</code>, <code className="small">{JSON.stringify(a.details)}</code>])} />}
    </>
  );
}

function StaffList({ me }: { me: Staff }) {
  const list = useLoad(() => api<any[]>('/api/admin/staff'), []);
  const [f, setF] = useState({ email: '', name: '', role: 'support' });
  const [err, setErr] = useState('');
  return (
    <>
      <h1>Staff</h1>
      {!list.data ? <Loading error={list.error} /> : <Table cols={['Name', 'Email', 'Role', 'Active', '']} rows={list.data.map((s) => [s.name, s.email, s.role, s.active ? 'yes' : 'no',
        can(me, 'admin') && s.active && s.id !== me.id ? <button className="btn-sm" onClick={async () => { if (confirm(`Deactivate ${s.name}?`)) { await api(`/api/admin/staff/${s.id}/deactivate`, { body: {} }); list.reload(); } }}>Deactivate</button> : null])} />}
      {can(me, 'admin') && (
        <form className="toolbar" style={{ marginTop: 16 }} onSubmit={async (e) => { e.preventDefault(); setErr(''); try { await api('/api/admin/staff', { body: f }); setF({ email: '', name: '', role: 'support' }); list.reload(); } catch (x) { setErr((x as Error).message); } }}>
          <input className="field" placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <input className="field" placeholder="Email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <select className="field" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{['support', 'compliance', 'mlro', 'finance', 'admin'].map((r) => <option key={r}>{r}</option>)}</select>
          <button className="btn-sm primary">Add or update</button>
        </form>
      )}
      <ErrorText error={err} />
    </>
  );
}
