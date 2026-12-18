# Launch checklist

Work through this before setting `MODE=live` with real money. Each item says how to check it.

## 1. Legal and partners

- [ ] Licence or regulated partner in place for every sending country (UK, US states, eurozone). Record who holds customer funds.
- [ ] Safeguarding account opened; `customer_funds_in_transit` in the ledger reconciles to it daily.
- [ ] MLRO appointed and named in the back office (`mlro` role).
- [ ] Terms of service, privacy notice and complaints procedure written by counsel; replace the drafts in `src/web/pages/account.tsx` and bump `terms_version` in Configuration so customers accept the new version.
- [ ] Risk assessment signed off for each corridor; adjust limits and monitoring thresholds in Configuration if it calls for different values.

## 2. Providers (each in its own test mode first)

For each provider: create test-mode keys, run the matching scenario below on a staging deploy with `MODE=live`, then switch to production keys.

- [ ] **Identity (OIDC)**: sign in and out as customer and staff; an unverified email is refused; the id_token audience matches `OIDC_AUDIENCE`; staff emails exist in the Staff screen.
- [ ] **Open Exchange Rates**: `/api/rates` shows fresh rates for every destination currency; stop the key and confirm quotes fail with "rates are out of date" within 5 minutes rather than using old rates.
- [ ] **Sumsub**: complete a test applicant; the webhook arrives at `/webhooks/sumsub`, the signature passes, and the customer becomes verified. A rejected applicant shows the reject reason. The level name in `providers/live/index.ts` matches the level configured in Sumsub.
- [ ] **Stripe**: pay with a test card through Checkout; `/webhooks/stripe` is registered for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired` and `charge.refunded`; a refund from the back office appears in Stripe. Confirm the statement descriptor and that 3-D Secure is triggered.
- [ ] **Flutterwave**: send a test payout to each corridor and method you will launch; register `/webhooks/flutterwave` with the secret hash; force a failure and a timeout and check the transfer moves to "Action needed" and "Sent" (then resolves) respectively. Confirm which countries support account-name lookup and that bank and network codes match `providers/catalog.ts`.
- [ ] **ComplyAdvantage**: search a known test name and confirm a hit creates a case and holds the transfer. Live hits are never confirmed automatically; check that matches above your chosen fuzziness reach the queue.
- [ ] **Postmark and Twilio**: sign-in codes, receipts and delivery messages arrive; sender domain has SPF, DKIM and DMARC; Twilio sender is registered for the countries you text.

## 3. Security

- [ ] `SESSION_SECRET` is at least 64 random characters and stored only in the host's secret store.
- [ ] `BASE_URL` is the public https address; cookies are Secure and SameSite=Strict (automatic when it starts with https).
- [ ] Database is private to the app, encrypted at rest, with daily backups and a tested restore.
- [ ] Back-office access limited to staff SSO; review the Staff screen and remove anyone who should not be there.
- [ ] External penetration test done and findings fixed.
- [ ] Dependency audit: `npm audit --omit=dev` shows nothing high or critical.

## 4. Money checks on staging

- [ ] Ledger balanced: Finance → Ledger balances, every posting sums to zero (the database refuses anything else).
- [ ] Run reconciliation for a day with test traffic: no breaks.
- [ ] Payout float alerts: set a float threshold above the test balance and confirm the corridor pauses and a send fails safely.
- [ ] Refund of a paid-but-not-sent transfer reaches the card; the ledger shows the refund posting.

## 5. Operations

- [ ] Alerts on `/readyz` failing, on 5xx rate, and on failed or overdue jobs (Overview shows both).
- [ ] Log retention set; logs contain no card numbers, codes or tokens (they are redacted, spot-check anyway).
- [ ] Support, compliance and finance staff trained on their screens; the four-eyes threshold agreed.
- [ ] Incident runbook: how to pause a corridor (Configuration → Corridors), freeze a customer, and contact each provider.
