// Configuration. Live mode refuses to start unless every secret is present (SR-1).
import { existsSync } from 'node:fs';

// Local development reads .env if present; in production the platform sets real environment variables.
if (!process.env.VITEST && existsSync('.env')) process.loadEnvFile('.env');
const env = process.env;

export type Mode = 'sandbox' | 'live';

const LIVE_REQUIRED = [
  'DATABASE_URL', 'BASE_URL', 'SESSION_SECRET',
  'OIDC_ISSUER', 'OIDC_AUDIENCE', 'OIDC_CLIENT_ID',
  'OXR_APP_ID',
  'SUMSUB_APP_TOKEN', 'SUMSUB_SECRET_KEY', 'SUMSUB_WEBHOOK_SECRET',
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
  'FLW_SECRET_KEY', 'FLW_WEBHOOK_HASH',
  'COMPLYADVANTAGE_API_KEY',
  'POSTMARK_TOKEN', 'EMAIL_FROM', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM',
] as const;

function req(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

export function loadConfig(overrides: Partial<Record<string, string>> = {}) {
  const get = (k: string) => overrides[k] ?? env[k];
  const mode: Mode = get('MODE') === 'live' ? 'live' : 'sandbox';
  if (mode === 'live') {
    const missing = LIVE_REQUIRED.filter((k) => !get(k));
    if (missing.length) throw new Error(`Live mode needs: ${missing.join(', ')}`);
    const secret = get('SESSION_SECRET')!;
    if (secret.length < 64) throw new Error('SESSION_SECRET must be at least 32 random bytes (64 hex characters)');
    if (!get('BASE_URL')!.startsWith('https://')) throw new Error('BASE_URL must be https in live mode');
  }
  const port = Number(get('PORT') ?? 3000);
  const sessionSecret = get('SESSION_SECRET') ?? (mode === 'sandbox' ? 'sandbox-session-secret-not-for-production' : '');
  const sandboxWebhookSecret = get('SANDBOX_WEBHOOK_SECRET') ?? 'sandbox-webhook-secret';
  return {
    mode,
    port,
    baseUrl: get('BASE_URL') ?? `http://localhost:${port}`,
    databaseUrl: get('DATABASE_URL') ?? 'postgres://postgres@localhost:5432/zuri',
    sessionSecret,
    sandboxWebhookSecret,
    sessionIdleMinutes: 15,
    stepUpMinutes: 5,
    quoteTtlSeconds: 600,
    rateStaleSeconds: 300,
    awaitingPaymentHours: 24,
    payoutFixDays: 7,
    workerPollMs: Number(get('WORKER_POLL_MS') ?? 500),
    runWorker: get('RUN_WORKER') !== 'false',
    get: (k: string) => get(k) ?? '',
    req: (k: string) => (get(k) ? get(k)! : req(k)),
  };
}

export type Config = ReturnType<typeof loadConfig>;
