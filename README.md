# Zuri

Send money from the UK, US and eurozone to bank accounts and mobile wallets in Kenya, Nigeria, Ghana, Uganda, Tanzania, Rwanda, Senegal and Ethiopia.

This is a full rebuild, written against the requirements document (FR, TR, CR, SR, MR numbers in code comments refer to it). It has:

- **Customer web app**: email sign-in, profile, phone check, identity verification, quotes with a locked rate, recipients with account-name lookup, card or bank payment through the payment provider's hosted checkout, live status tracking, receipts, statements, cancellations, fix-and-retry after a failed payout, complaints, rate alerts, data export and account closure.
- **Back office** at `/admin`: compliance case queue (with two-person approval for large releases and MLRO-only confirmation of sanctions matches), transfers, customers, complaints, finance (payout float, ledger, reconciliation), versioned pricing, limits and corridor switches, reports, audit log and staff roles.
- **Server**: Fastify and Postgres. A single state machine moves every transfer; a double-entry ledger records every pound; a durable job queue runs payouts, refunds, retries, reminders and sweeps; webhooks are signature-checked, stored once and confirmed with the provider before anything changes.

## Sandbox and live

`MODE=sandbox` (the default) replaces every outside provider with a local fake that behaves like the real one, including signed webhooks, delays, failures and timeouts. No real money moves, and a yellow banner says so on every page.

`MODE=live` uses real adapters: OIDC sign-in, Open Exchange Rates, Sumsub, Stripe Checkout, Flutterwave, ComplyAdvantage, Postmark and Twilio. The server refuses to start in live mode unless every required secret is set. **The live adapters are written to each provider's documented API but have not been run against those providers.** Work through [docs/LAUNCH-CHECKLIST.md](docs/LAUNCH-CHECKLIST.md) before taking real money.

### Sandbox test data

| To test | Do this |
| --- | --- |
| Account not found | Recipient account ending `000` |
| Payout fails (closed account), then fix and retry | Account ending `13` |
| Payout times out, then succeeds | Account ending `99` |
| Possible sanctions match (held for review) | Recipient name containing `Possible Match` |
| Confirmed sanctions match (frozen) | Recipient name containing `Sanctioned Person` |
| Bank transfer that settles later | "Pay by bank transfer" on the sandbox checkout |
| Back-office staff | `support@`, `compliance@`, `compliance2@`, `mlro@`, `finance@`, `admin@zuri.test` |

Sign-in codes appear on screen in sandbox mode, and every email and text message is shown under **Messages** in the banner.

## Run it locally

You need Node 22 or later and Postgres 16.

```bash
cp .env.example .env
```

```bash
createdb zuri
```

```bash
npm install
```

```bash
npm run migrate
```

```bash
npm run dev
```

The app opens at http://localhost:5173 (Vite) with the API on port 3000. To run the built app as production would:

```bash
npm run build && npm start
```

## Tests

```bash
createdb zuri_test
```

```bash
npm test
```

The end-to-end tests drive the real HTTP API against Postgres with the sandbox providers: payment, screening, payout, timeouts, failures, refunds, holds, four-eyes release, sanctions freeze, limits, step-up, forged webhooks, cross-origin requests, access to other customers' data, ledger balance and reconciliation. Set `TEST_DATABASE_URL` to use a different database.

## Layout

```
src/server/
  config.ts            settings; live mode checks every secret
  db/migrations/       schema, ledger triggers, seed config
  domain/              money maths, state machine, transfers, ledger, limits,
                       monitoring, KYC, compliance, reconciliation
  providers/           interfaces, live adapters, sandbox fakes, signatures
  http/                customer API, back-office API, webhooks
  worker.ts, jobs.ts   job queue, scheduler and job handlers
src/web/               React app (customer app and /admin console)
test/                  unit and end-to-end tests
```

## Deploy

Staging (`render.yaml`, deploys from `main`) and production (`render.production.yaml`, deploys from the protected `production` branch) are separate Render Blueprints. Both wait for CI before deploying. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for how a change reaches production and how to roll back. A `Dockerfile` is included for other hosts. Run one or more instances: the job queue and scheduler are safe to run in parallel.

Health checks: `/healthz` (process up) and `/readyz` (database reachable).

## Not done here

These need people, contracts or licences rather than code:

- A licence or a regulated partner to hold customer money and send it (for example an FCA authorised payment institution in the UK, money transmitter licences in the US).
- Signed contracts and production keys with each provider, and confirmation of the per-country payout coverage they actually offer.
- Final terms, privacy notice and complaints wording (the app shows marked drafts).
- An external penetration test.

See the open questions at the end of the requirements document.
