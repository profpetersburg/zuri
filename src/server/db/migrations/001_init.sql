-- Zuri schema. Amounts are integers in ISO minor units. Times are timestamptz.

create extension if not exists pgcrypto;

-- ---------- customers and auth
create table users (
  id               uuid primary key default gen_random_uuid(),
  email            text not null unique,
  phone            text,
  phone_verified_at timestamptz,
  legal_name       text,
  date_of_birth    date,
  address          jsonb,
  country          text,                       -- ISO 3166 alpha-2 of residence
  home_currency    text,                       -- GBP | USD | EUR, from country
  kyc_ref          text not null unique default encode(gen_random_bytes(16), 'hex'), -- random id sent to the KYC provider (SR-4)
  kyc_applicant_id text,
  kyc_status       text not null default 'not_started'
                   check (kyc_status in ('not_started','pending','approved','rejected','retry_required','on_hold')),
  kyc_tier         int not null default 0,
  kyc_document_expires date,
  risk_level       text not null default 'standard' check (risk_level in ('low','standard','high')),
  status           text not null default 'active' check (status in ('active','frozen','closed')),
  terms_version    text,
  terms_accepted_at timestamptz,
  closed_at        timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table otp_codes (
  id          uuid primary key default gen_random_uuid(),
  subject     text not null,                    -- email or phone
  purpose     text not null check (purpose in ('login','step_up','phone','staff_login')),
  code_hash   text not null,
  attempts    int not null default 0,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index otp_codes_subject on otp_codes(subject, purpose, created_at desc);

create table sessions (
  id            uuid primary key default gen_random_uuid(),
  token_hash    text not null unique,
  user_id       uuid references users(id),
  staff_id      uuid,
  stepped_up_at timestamptz,
  last_seen_at  timestamptz not null default now(),
  revoked_at    timestamptz,
  user_agent    text,
  ip            text,
  created_at    timestamptz not null default now(),
  check ((user_id is null) <> (staff_id is null))
);

-- ---------- staff
create table staff (
  id         uuid primary key default gen_random_uuid(),
  email      text not null unique,
  name       text not null,
  role       text not null check (role in ('support','compliance','mlro','finance','admin')),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
alter table sessions add constraint sessions_staff_fk foreign key (staff_id) references staff(id);

-- ---------- recipients
create table recipients (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id),
  name          text not null,
  resolved_name text,                            -- holder name returned by the payout provider
  nickname      text,
  country       text not null,
  method        text not null check (method in ('bank','mobile_money')),
  bank_code     text not null,
  bank_name     text not null,
  account       text not null,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now()
);
create index recipients_user on recipients(user_id) where deleted_at is null;
create index recipients_account on recipients(country, bank_code, account);

-- ---------- configuration (versioned, effective-dated)
create table pricing (
  id              uuid primary key default gen_random_uuid(),
  from_currency   text not null,
  country         text not null,
  fee_fixed_minor bigint not null,
  fee_bps         int not null,
  margin_bps      int not null,
  effective_from  timestamptz not null default now(),
  created_by      text not null,
  created_at      timestamptz not null default now()
);
create index pricing_lookup on pricing(from_currency, country, effective_from desc);

create table limit_tiers (
  tier            int not null,
  currency        text not null,
  per_transfer    bigint not null,
  daily           bigint not null,
  rolling_30d     bigint not null,
  yearly          bigint not null,
  effective_from  timestamptz not null default now(),
  created_by      text not null,
  primary key (tier, currency, effective_from)
);

create table corridors (
  country     text not null,
  method      text not null check (method in ('bank','mobile_money')),
  enabled     boolean not null default true,
  paused_reason text,
  updated_by  text not null default 'seed',
  updated_at  timestamptz not null default now(),
  primary key (country, method)
);

create table settings (
  key        text primary key,
  value      jsonb not null,
  updated_by text not null default 'seed',
  updated_at timestamptz not null default now()
);

-- ---------- rates and quotes
create table rate_snapshots (
  id         bigserial primary key,
  source     text not null,
  base       text not null,
  rates      jsonb not null,
  fetched_at timestamptz not null default now()
);

create table quotes (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  from_currency   text not null,
  to_currency     text not null,
  country         text not null,
  send_minor      bigint not null check (send_minor > 0),
  fee_minor       bigint not null check (fee_minor >= 0),
  total_minor     bigint not null,
  receive_minor   bigint not null check (receive_minor > 0),
  rate_e8         bigint not null,              -- customer rate, scaled by 1e8
  mid_rate_e8     bigint not null,
  margin_bps      int not null,
  pricing_id      uuid not null references pricing(id),
  rate_snapshot_id bigint not null references rate_snapshots(id),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  created_at      timestamptz not null default now()
);

-- ---------- transfers
create table transfers (
  id               uuid primary key default gen_random_uuid(),
  reference        text not null unique,          -- customer-facing, e.g. ZR7K2M9QX
  user_id          uuid not null references users(id),
  quote_id         uuid not null unique references quotes(id),
  recipient_id     uuid not null references recipients(id),
  recipient        jsonb not null,                -- snapshot at time of transfer
  from_currency    text not null,
  to_currency      text not null,
  country          text not null,
  send_minor       bigint not null,
  fee_minor        bigint not null,
  total_minor      bigint not null,
  receive_minor    bigint not null,
  rate_e8          bigint not null,
  mid_rate_e8      bigint not null,
  status           text not null check (status in (
                     'awaiting_payment','paid','screening','on_hold','payout_sent','payout_unknown',
                     'delivered','payout_failed','refund_pending','refunded','expired','cancelled','frozen')),
  payment_session_id text unique,
  payment_url      text,
  payment_intent_id  text unique,
  payout_attempt   int not null default 0,
  failure_code     text,
  failure_message  text,
  hold_reason      text,
  payout_provider_ref text,
  delivered_at     timestamptz,
  status_changed_at timestamptz not null default now(),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index transfers_user on transfers(user_id, created_at desc);
create index transfers_status on transfers(status, status_changed_at);

create table transfer_events (
  id                bigserial primary key,
  transfer_id       uuid not null references transfers(id),
  from_status       text,
  to_status         text not null,
  actor             text not null,               -- 'system', 'webhook:stripe', 'staff:<id>', 'customer'
  reason            text,
  provider_event_id text,
  at                timestamptz not null default now()
);
create index transfer_events_transfer on transfer_events(transfer_id, id);

create table payout_attempts (
  id           uuid primary key default gen_random_uuid(),
  transfer_id  uuid not null references transfers(id),
  attempt      int not null,
  reference    text not null unique,             -- idempotency key sent to the payout provider
  provider_id  text,
  status       text not null check (status in ('sent','unknown','succeeded','failed')),
  failure_code text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (transfer_id, attempt)
);

create table refunds (
  id           uuid primary key default gen_random_uuid(),
  transfer_id  uuid not null unique references transfers(id),
  provider_id  text unique,
  amount_minor bigint not null,
  currency     text not null,
  status       text not null check (status in ('requested','succeeded','failed')),
  reason       text not null,
  requested_by text not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- ---------- double-entry ledger (MR-1). Postings never change; corrections are reversals.
create table postings (
  id           uuid primary key default gen_random_uuid(),
  transfer_id  uuid references transfers(id),
  kind         text not null,
  external_ref text,
  reverses     uuid references postings(id),
  created_at   timestamptz not null default now(),
  unique (transfer_id, kind, external_ref)
);

create table ledger_entries (
  id           bigserial primary key,
  posting_id   uuid not null references postings(id),
  account      text not null,
  currency     text not null,
  amount_minor bigint not null check (amount_minor <> 0),   -- debit positive, credit negative
  created_at   timestamptz not null default now()
);
create index ledger_entries_account on ledger_entries(account, currency);
create index ledger_entries_posting on ledger_entries(posting_id);

-- Every posting must balance to zero in every currency, checked at commit.
create function check_posting_balanced() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from ledger_entries where posting_id = new.posting_id
    group by currency having sum(amount_minor) <> 0
  ) then
    raise exception 'posting % does not balance', new.posting_id;
  end if;
  return null;
end $$;
create constraint trigger ledger_balanced after insert on ledger_entries
  deferrable initially deferred for each row execute function check_posting_balanced();

create function forbid_change() returns trigger language plpgsql as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create trigger ledger_entries_append_only before update or delete on ledger_entries
  for each row execute function forbid_change();
create trigger postings_append_only before update or delete on postings
  for each row execute function forbid_change();

-- ---------- compliance
create table cases (
  id            uuid primary key default gen_random_uuid(),
  type          text not null check (type in ('screening','monitoring','kyc','complaint','reconciliation')),
  severity      text not null check (severity in ('low','medium','high')),
  user_id       uuid references users(id),
  transfer_id   uuid references transfers(id),
  subject       text,                            -- e.g. 'sender', 'recipient', rule name
  summary       text not null,
  details       jsonb not null default '{}',
  status        text not null default 'open' check (status in ('open','pending_second_approval','closed')),
  outcome       text check (outcome in ('released','confirmed','dismissed','resolved')),
  first_decision_by uuid references staff(id),
  first_decision text,
  decided_by    uuid references staff(id),
  decision_reason text,
  created_at    timestamptz not null default now(),
  closed_at     timestamptz
);
create index cases_open on cases(status, created_at) where status <> 'closed';

create table complaints (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users(id),
  transfer_id  uuid references transfers(id),
  message      text not null,
  status       text not null default 'open' check (status in ('open','resolved')),
  due_at       timestamptz not null,
  resolution   text,
  created_at   timestamptz not null default now(),
  resolved_at  timestamptz
);

create table screening_results (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid references users(id),
  transfer_id uuid references transfers(id),
  subject     text not null check (subject in ('sender','recipient')),
  name        text not null,
  country     text,
  result      text not null check (result in ('clear','possible','confirmed')),
  provider_ref text,
  matches     jsonb not null default '[]',
  created_at  timestamptz not null default now()
);

-- ---------- audit (SR-12)
create table audit_log (
  id        bigserial primary key,
  actor     text not null,
  action    text not null,
  target    text,
  details   jsonb not null default '{}',
  ip        text,
  at        timestamptz not null default now()
);
create trigger audit_log_append_only before update or delete on audit_log
  for each row execute function forbid_change();

-- ---------- inbound webhooks (durable inbox, idempotent by provider event id)
create table webhook_events (
  id           uuid primary key default gen_random_uuid(),
  provider     text not null,
  event_id     text not null,
  type         text not null,
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  attempts     int not null default 0,
  last_error   text,
  unique (provider, event_id)
);

-- ---------- durable jobs
create table jobs (
  id           bigserial primary key,
  kind         text not null,
  payload      jsonb not null default '{}',
  dedupe_key   text unique,
  run_at       timestamptz not null default now(),
  attempts     int not null default 0,
  max_attempts int not null default 10,
  locked_until timestamptz,
  done_at      timestamptz,
  failed_at    timestamptz,
  last_error   text,
  created_at   timestamptz not null default now()
);
create index jobs_due on jobs(run_at) where done_at is null and failed_at is null;

-- ---------- outbound messages (email/SMS/push), sent by jobs
create table messages (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid references users(id),
  channel     text not null check (channel in ('email','sms')),
  recipient   text not null,
  template    text not null,
  subject     text,
  body        text not null,
  status      text not null default 'queued' check (status in ('queued','sent','failed')),
  provider_ref text,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);

-- ---------- rate alerts (FR-4.8), checked on the server
create table rate_alerts (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id),
  from_currency text not null,
  country       text not null,
  target_rate_e8 bigint not null,
  triggered_at  timestamptz,
  created_at    timestamptz not null default now()
);

-- ---------- reconciliation (MR-3)
create table reconciliation_breaks (
  id          uuid primary key default gen_random_uuid(),
  run_date    date not null,
  provider    text not null,
  reference   text not null,
  kind        text not null check (kind in ('missing_in_ledger','missing_at_provider','amount_mismatch','status_mismatch')),
  details     jsonb not null default '{}',
  resolved_at timestamptz,
  resolved_by uuid references staff(id),
  note        text,
  created_at  timestamptz not null default now(),
  unique (run_date, provider, reference, kind)
);

-- ---------- sandbox provider state (used only when MODE=sandbox)
create table sandbox_records (
  provider   text not null,
  id         text not null,
  data       jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (provider, id)
);
