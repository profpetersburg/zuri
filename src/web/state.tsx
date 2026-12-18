import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from './api.ts';

export interface Destination { code: string; name: string; currency: string; decimals: number; payoutDecimals: number; deliveryMinutes: { bank: number; mobile_money: number } }
export interface Config { mode: 'sandbox' | 'live'; oidc: { issuer: string; clientId: string; audience: string } | null; termsVersion: string; destinations: Destination[]; sendingCountries: Record<string, string>; corridors: { country: string; method: string; enabled: boolean }[] }
export interface Me {
  email: string; phone: string | null; phoneVerified: boolean; legalName: string | null; dateOfBirth: string | null; address: any; country: string | null; homeCurrency: string | null;
  kycStatus: string; kycTier: number; status: string; next: 'profile' | 'phone' | 'kyc' | null; steppedUp: boolean; termsAccepted: boolean;
  limits: { currency: string; perTransfer: number; remaining: { daily: number; rolling30d: number; yearly: number } } | null;
}
export interface Draft { country: string; method: 'bank' | 'mobile_money'; mode: 'send' | 'receive'; amount: string; recipientId?: string }

interface AppState {
  config: Config | null; me: Me | null | undefined; refreshMe: () => Promise<Me | null>;
  draft: Draft; setDraft: (d: Partial<Draft>) => void;
}
const Ctx = createContext<AppState>(null as any);
export const useApp = () => useContext(Ctx);

const DRAFT_KEY = 'zuri-draft';
const initialDraft = (): Draft => {
  try { const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? ''); if (d?.country) return d; } catch { /* no draft */ }
  return { country: 'KE', method: 'mobile_money', mode: 'send', amount: '100' };
};

export function AppProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [draft, setDraftState] = useState<Draft>(initialDraft);
  const refreshMe = useCallback(() => api<Me>('/api/me').then((m) => { setMe(m); return m; }, () => { setMe(null); return null; }), []);
  useEffect(() => { api<Config>('/api/config').then(setConfig); refreshMe(); }, [refreshMe]);
  const setDraft = useCallback((d: Partial<Draft>) => setDraftState((old) => {
    const n = { ...old, ...d };
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(n));
    return n;
  }), []);
  return <Ctx.Provider value={{ config, me, refreshMe, draft, setDraft }}>{children}</Ctx.Provider>;
}
