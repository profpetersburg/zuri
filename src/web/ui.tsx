import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from './api.ts';

// ---------------- toast
const ToastCtx = createContext<(m: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

// ---------------- step-up (FR-1.3): run an action; if the server asks for a fresh code, ask and retry
type StepUpFn = <T>(action: () => Promise<T>) => Promise<T>;
const StepUpCtx = createContext<StepUpFn>((a) => a());
export const useStepUp = () => useContext(StepUpCtx);

export function UiProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<number>(undefined);
  const show = useCallback((m: string) => {
    setToast(m);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(null), 4500);
  }, []);

  const [pending, setPending] = useState<{ resolve: () => void; reject: (e: unknown) => void } | null>(null);
  const stepUp: StepUpFn = useCallback(async (action) => {
    try { return await action(); }
    catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'step_up_required') throw e;
      await new Promise<void>((resolve, reject) => setPending({ resolve, reject }));
      return action();
    }
  }, []);

  return (
    <ToastCtx.Provider value={show}>
      <StepUpCtx.Provider value={stepUp}>
        {children}
        {toast && <div className="toast" role="status">{toast}</div>}
        {pending && <StepUpModal onDone={() => { pending.resolve(); setPending(null); }} onCancel={() => { pending.reject(new ApiError(401, 'Cancelled', 'cancelled')); setPending(null); }} />}
      </StepUpCtx.Provider>
    </ToastCtx.Provider>
  );
}

function StepUpModal({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [code, setCode] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const send = useCallback(() => api('/api/auth/step-up/start', { body: {} }).then((r) => setHint(r.devCode ?? null)).catch((e) => setErr(e.message)), []);
  useEffect(() => { send(); }, [send]);
  const verify = async () => {
    setBusy(true); setErr('');
    try { await api('/api/auth/step-up/verify', { body: { code } }); onDone(); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Modal title="Confirm it's you" onClose={onCancel}>
      <p className="muted">We've texted a 6-digit code to your mobile.</p>
      <label htmlFor="su">Code</label>
      <input id="su" className="field code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus />
      {hint && <p className="small muted">Sandbox code: {hint}</p>}
      {err && <p className="err" role="alert">{err}</p>}
      <button className="btn" disabled={code.length !== 6 || busy} onClick={verify}>Confirm</button>
      <button className="link" onClick={send}>Send a new code</button>
    </Modal>
  );
}

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  useEffect(() => {
    const f = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, [onClose]);
  return (
    <div className="modal-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div className="between"><h2 id="modal-title">{title}</h2><button className="link" onClick={onClose} aria-label="Close">Close</button></div>
        {children}
      </div>
    </div>
  );
}

/** Load data on mount and when deps change. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    fn().then((data) => setState({ data, loading: false }), (e) => setState({ error: (e as Error).message, loading: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

export function Loading({ error }: { error?: string }) {
  return error ? <p className="notice bad" role="alert">{error}</p> : <p className="muted" aria-live="polite">Loading…</p>;
}

export function ErrorText({ error }: { error?: string | null }) {
  return error ? <p className="err" role="alert">{error}</p> : null;
}
