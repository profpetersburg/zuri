import { createContext, useContext, useEffect, useState, type ReactNode, type MouseEvent } from 'react';

const Ctx = createContext<{ path: string; go: (to: string, replace?: boolean) => void }>({ path: '/', go: () => {} });

export function Router({ children }: { children: ReactNode }) {
  const [path, setPath] = useState(location.pathname + location.search);
  useEffect(() => {
    const f = () => setPath(location.pathname + location.search);
    addEventListener('popstate', f);
    return () => removeEventListener('popstate', f);
  }, []);
  const go = (to: string, replace = false) => {
    if (to === path) return;
    history[replace ? 'replaceState' : 'pushState'](null, '', to);
    setPath(to);
    scrollTo(0, 0);
  };
  return <Ctx.Provider value={{ path, go }}>{children}</Ctx.Provider>;
}

export const useRouter = () => useContext(Ctx);

export function useRoute(pattern: string): Record<string, string> | null {
  const { path } = useRouter();
  return match(pattern, path.split('?')[0]!);
}

export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/'), a = path.split('/');
  if (p.length !== a.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i]!.startsWith(':')) out[p[i]!.slice(1)] = decodeURIComponent(a[i]!);
    else if (p[i] !== a[i]) return null;
  }
  return out;
}

export const query = (k: string) => new URLSearchParams(location.search).get(k);

export function Link({ to, children, className, current }: { to: string; children: ReactNode; className?: string; current?: boolean }) {
  const { go } = useRouter();
  return <a href={to} className={className} aria-current={current ? 'page' : undefined} onClick={(e: MouseEvent) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); go(to); }}>{children}</a>;
}
