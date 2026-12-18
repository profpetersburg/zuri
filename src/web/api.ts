// API client. Session lives in an HttpOnly cookie; nothing sensitive is stored in the browser.
export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

type Listener = (code: string, path: string) => void;
const listeners = new Set<Listener>();
export const onAuthEvent = (f: Listener) => { listeners.add(f); return () => { listeners.delete(f); }; };

export async function api<T = any>(path: string, o: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers: o.body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    credentials: 'same-origin',
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const code = data?.code;
    if (res.status === 401 && (code === 'signed_out' || code === 'step_up_required')) listeners.forEach((f) => f(code, path));
    throw new ApiError(res.status, data?.error ?? 'Something went wrong. Please try again.', code);
  }
  return data as T;
}
