// Provider interfaces. Each has a live adapter and a sandbox fake with identical behaviour contracts.

export interface RatesProvider {
  name: string;
  /** Rates per 1 USD. */
  fetchUsdRates(): Promise<Record<string, number>>;
}

export type KycAnswer = 'approved' | 'rejected' | 'retry_required' | 'pending' | 'on_hold';

export interface KycProvider {
  name: string;
  /** Short-lived token the web SDK uses. In sandbox, token is 'sandbox'. */
  createSession(user: { kycRef: string; email: string; tier: number }): Promise<{ token: string; sdk: 'sumsub' | 'sandbox' }>;
  /** Verify a webhook and return the event, or null if the signature is wrong. */
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): WebhookEvent | null;
  /** Re-fetch the applicant's current state (SR-3). */
  getApplicant(kycRef: string): Promise<{ applicantId: string; answer: KycAnswer; tier: number; documentExpires?: string; rejectLabels?: string[] }>;
}

export interface CheckoutSession { id: string; url: string }

export interface PaymentState {
  sessionId: string;
  paymentIntentId?: string;
  status: 'open' | 'paid' | 'processing' | 'expired' | 'failed';
  amountMinor: number;
  currency: string;
  transferId: string;
}

export interface PaymentsProvider {
  name: string;
  createCheckout(t: { transferId: string; amountMinor: number; currency: string; description: string; email: string; expiresAt: Date }): Promise<CheckoutSession>;
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): WebhookEvent | null;
  getCheckout(sessionId: string): Promise<PaymentState>;
  expireCheckout(sessionId: string): Promise<void>;
  refund(p: { paymentIntentId: string; amountMinor: number; idempotencyKey: string }): Promise<{ id: string; status: 'pending' | 'succeeded' | 'failed' }>;
  getRefund(id: string): Promise<{ id: string; status: 'pending' | 'succeeded' | 'failed'; transferId?: string }>;
  /** For reconciliation: succeeded charges created on a UTC day. */
  listCharges(day: string): Promise<{ reference: string; amountMinor: number; currency: string; transferId?: string }[]>;
}

export interface Bank { code: string; name: string; method: 'bank' | 'mobile_money' }

export type PayoutStatus = 'pending' | 'succeeded' | 'failed' | 'not_found';

export interface PayoutsProvider {
  name: string;
  listBanks(country: string): Promise<Bank[]>;
  /** Returns the account holder's name, null if not found, or 'unsupported' where the network has no lookup. */
  resolveAccount(country: string, bankCode: string, account: string): Promise<string | null | 'unsupported'>;
  createPayout(p: {
    reference: string; amountMinor: number; currency: string; country: string;
    bankCode: string; account: string; beneficiaryName: string; narration: string;
    sender: { name: string; country: string; address?: unknown };
  }): Promise<{ status: 'accepted'; providerId?: string } | { status: 'rejected'; code: string; message: string } | { status: 'unknown'; message: string }>;
  getPayout(reference: string): Promise<{ status: PayoutStatus; providerId?: string; failureCode?: string; failureMessage?: string }>;
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): WebhookEvent | null;
  /** Balance in minor units of the currency. */
  getBalance(currency: string): Promise<number>;
  listPayouts(day: string): Promise<{ reference: string; amountMinor: number; currency: string; status: PayoutStatus }[]>;
}

export interface ScreeningProvider {
  name: string;
  screen(subject: { name: string; country?: string; dateOfBirth?: string; kind: 'person' }): Promise<{
    result: 'clear' | 'possible' | 'confirmed'; reference: string; matches: { name: string; list: string; score: number }[];
  }>;
}

export interface Messenger {
  name: string;
  sendEmail(to: string, subject: string, body: string): Promise<string>;
  sendSms(to: string, body: string): Promise<string>;
}

export interface IdentityProvider {
  name: string;
  /** Verify an ID token from the identity provider; returns the verified email and auth time. */
  verifyIdToken(token: string): Promise<{ email: string; subject: string; authTime: number }>;
}

/** Normalised webhook event; `objectId` is what we re-fetch from the provider before acting. */
export interface WebhookEvent { id: string; type: string; objectId: string; raw: unknown }

export interface Providers {
  rates: RatesProvider;
  kyc: KycProvider;
  payments: PaymentsProvider;
  payouts: PayoutsProvider;
  screening: ScreeningProvider;
  messenger: Messenger;
  identity?: IdentityProvider;
}
