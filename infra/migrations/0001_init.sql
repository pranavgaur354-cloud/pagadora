-- M1 schema. Money is always bigint in minor units:
--   INR  -> paise        (1 INR  = 100 paise)
--   USDC -> micro-USDC   (1 USDC = 1_000_000 micro, matches the SPL mint's 6 decimals)
-- PII columns are bytea and hold application-level ciphertext (DPDP: encrypt at rest).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE order_status AS ENUM (
  'QUOTED', 'PENDING_APPROVAL', 'FUNDED', 'FULFILLING', 'FULFILLED', 'SETTLED',
  'EXPIRED', 'REFUNDING', 'REFUNDED', 'FAILED'
);
CREATE TYPE kyc_status AS ENUM ('NOT_STARTED', 'PENDING', 'VERIFIED', 'REJECTED');
CREATE TYPE currency AS ENUM ('INR', 'USDC');

CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_enc       bytea,
  email_hash      bytea UNIQUE,          -- keyed hash for lookup without decrypting
  phone_enc       bytea,
  pan_enc         bytea,
  pan_present     boolean NOT NULL DEFAULT false,
  kyc_status      kyc_status NOT NULL DEFAULT 'NOT_STARTED',
  consent_version text,
  consent_at      timestamptz,
  deleted_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE kyc_records (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id),
  provider      text NOT NULL,
  provider_ref  text NOT NULL,             -- reference only, never raw documents
  status        kyc_status NOT NULL,
  checks        jsonb NOT NULL DEFAULT '{}', -- e.g. {"pan":true,"aadhaar":true,"liveness":true}
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref)
);
CREATE INDEX kyc_records_user_idx ON kyc_records (user_id, created_at DESC);

CREATE TABLE wallets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id),
  address          text NOT NULL UNIQUE,
  kind             text NOT NULL CHECK (kind IN ('eoa', 'squads')),
  siws_signature   text NOT NULL,
  screening_status text NOT NULL DEFAULT 'PENDING' CHECK (screening_status IN ('PENDING','PASSED','FAILED')),
  screening_ref    text,
  screened_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wallets_user_idx ON wallets (user_id);

CREATE TABLE agent_clients (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     text NOT NULL UNIQUE,
  name          text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_grants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id),
  agent_client_id uuid NOT NULL REFERENCES agent_clients(id),
  scopes          text[] NOT NULL,
  token_hash      bytea NOT NULL UNIQUE,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_grants_user_idx ON oauth_grants (user_id);

CREATE TABLE quotes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id),
  sku              text NOT NULL,
  item_inr         bigint NOT NULL CHECK (item_inr > 0),
  fee_inr          bigint NOT NULL CHECK (fee_inr >= 0),
  gst_inr          bigint NOT NULL CHECK (gst_inr >= 0),
  tds_inr          bigint NOT NULL CHECK (tds_inr >= 0),
  tds_rate_bps     integer NOT NULL CHECK (tds_rate_bps >= 0),
  gross_inr        bigint NOT NULL CHECK (gross_inr = item_inr + fee_inr + gst_inr + tds_inr),
  total_usdc       bigint NOT NULL CHECK (total_usdc > 0),
  rate_paise_per_usdc bigint NOT NULL CHECK (rate_paise_per_usdc > 0),
  tax_config       jsonb NOT NULL,          -- snapshot of the config used, for audit
  quote_hash       bytea NOT NULL UNIQUE,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id),
  quote_id         uuid NOT NULL UNIQUE REFERENCES quotes(id),  -- a quote is used at most once
  agent_client_id  uuid REFERENCES agent_clients(id),
  idempotency_key  text NOT NULL,
  status           order_status NOT NULL DEFAULT 'QUOTED',
  version          integer NOT NULL DEFAULT 0,
  escrow_tx_sig    text,
  settle_tx_sig    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX orders_user_status_idx ON orders (user_id, status, created_at DESC);
CREATE INDEX orders_status_idx ON orders (status, updated_at);

CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  from_status order_status,
  to_status   order_status NOT NULL,
  actor       text NOT NULL,                -- 'system', 'user:<id>', 'admin:<id>', 'chain'
  detail      jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

CREATE TABLE approvals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL UNIQUE REFERENCES orders(id), -- one intent per order, never reused
  intent_hash  bytea NOT NULL UNIQUE,
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','EXPIRED')),
  device       text,
  signature    text,
  expires_at   timestamptz NOT NULL,
  decided_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscriptions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id),
  sku                text NOT NULL,
  amount_inr         bigint NOT NULL CHECK (amount_inr > 0),
  period             text NOT NULL CHECK (period IN ('month')),
  squads_multisig    text,
  spending_limit_pda text,
  status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','CANCELLED')),
  next_charge_at     timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_user_idx ON subscriptions (user_id, status);
CREATE INDEX subscriptions_due_idx ON subscriptions (next_charge_at) WHERE status = 'ACTIVE';

CREATE TABLE vouchers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id       uuid NOT NULL UNIQUE REFERENCES orders(id),
  code_enc       bytea NOT NULL,
  pin_enc        bytea,
  code_last4     text,                       -- only thing safe to show in logs/admin
  valid_until    date,
  delivered_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_accounts (
  id        serial PRIMARY KEY,
  code      text NOT NULL,
  currency  currency NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('asset','liability','revenue','expense','equity','clearing')),
  UNIQUE (code, currency)
);

-- One row per posting; rows sharing txn_id form one balanced transaction.
CREATE TABLE ledger_entries (
  id          bigserial PRIMARY KEY,
  txn_id      uuid NOT NULL,
  account_id  integer NOT NULL REFERENCES ledger_accounts(id),
  order_id    uuid REFERENCES orders(id),
  user_id     uuid REFERENCES users(id),
  currency    currency NOT NULL,
  debit       bigint NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit      bigint NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit = 0) <> (credit = 0))
);
CREATE INDEX ledger_entries_txn_idx ON ledger_entries (txn_id);
CREATE INDEX ledger_entries_order_idx ON ledger_entries (order_id);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id, created_at);

-- Enforce balance per transaction and per currency at COMMIT time.
CREATE FUNCTION ledger_check_balanced() RETURNS trigger AS $$
DECLARE bad record;
BEGIN
  SELECT currency, sum(debit) AS d, sum(credit) AS c INTO bad
  FROM ledger_entries WHERE txn_id = NEW.txn_id
  GROUP BY currency HAVING sum(debit) <> sum(credit) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ledger txn % unbalanced in %: debit % credit %', NEW.txn_id, bad.currency, bad.d, bad.c;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_balanced
  AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

CREATE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE offramp_payouts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider      text NOT NULL,
  provider_ref  text UNIQUE,
  usdc_amount   bigint NOT NULL CHECK (usdc_amount > 0),
  inr_amount    bigint,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE provider_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES orders(id),
  provider      text NOT NULL,
  reference     text NOT NULL UNIQUE,      -- our idempotent reference sent to the provider
  provider_ref  text,
  status        text NOT NULL,
  raw           jsonb,                     -- masked response, never voucher codes
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX provider_orders_order_idx ON provider_orders (order_id);

CREATE TABLE tds_records (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid NOT NULL UNIQUE REFERENCES orders(id),
  user_id          uuid NOT NULL REFERENCES users(id),
  financial_year   text NOT NULL,          -- e.g. '2026-27'
  quarter          smallint NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  consideration_inr bigint NOT NULL,
  tds_inr          bigint NOT NULL,
  rate_bps         integer NOT NULL,
  pan_present      boolean NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tds_records_user_fy_idx ON tds_records (user_id, financial_year);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor       text NOT NULL,
  action      text NOT NULL,
  subject     text,
  detail      jsonb NOT NULL DEFAULT '{}',
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_subject_idx ON audit_log (subject, created_at);
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE limits (
  id               serial PRIMARY KEY,
  user_id          uuid REFERENCES users(id),   -- NULL = platform default
  tier             text NOT NULL DEFAULT 'default' CHECK (tier IN ('first_order','default')),
  per_order_inr    bigint NOT NULL,
  daily_inr        bigint NOT NULL,
  monthly_inr      bigint NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (user_id, tier)
);

INSERT INTO ledger_accounts (code, currency, kind) VALUES
  ('escrow',          'USDC', 'asset'),      -- USDC sitting in the on-chain escrow ATA
  ('user_payable',    'USDC', 'liability'),  -- owed back to users until their order settles
  ('vault',           'USDC', 'asset'),      -- Squads treasury vault
  ('fx_clearing',     'USDC', 'clearing'),   -- USDC side of the USDC->INR conversion
  ('fx_clearing',     'INR',  'clearing'),   -- INR side of the conversion
  ('inr_float',       'INR',  'asset'),      -- prefunded INR used to buy vouchers
  ('voucher_cost',    'INR',  'expense'),
  ('voucher_sales',   'INR',  'revenue'),
  ('fee_revenue',     'INR',  'revenue'),
  ('gst_payable',     'INR',  'liability'),
  ('tds_payable',     'INR',  'liability'),
  ('partner_payable', 'INR',  'liability');
