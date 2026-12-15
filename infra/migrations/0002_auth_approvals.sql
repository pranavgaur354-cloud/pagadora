-- M3: user sessions (Sign-In With Solana), OAuth 2.1 authorization server, approvals, push.

-- One-time SIWS challenges. The server builds the exact message; the wallet signs it.
CREATE TABLE siws_nonces (
  nonce       text PRIMARY KEY,
  address     text NOT NULL,
  message     text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);

CREATE TABLE user_sessions (
  id_hash     bytea PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id),
  user_agent  text,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_sessions_user_idx ON user_sessions (user_id);

-- Agent clients: registered dynamically (RFC 7591) or by Client ID Metadata Document (URL client_id).
ALTER TABLE agent_clients
  ADD COLUMN registration text NOT NULL DEFAULT 'dcr' CHECK (registration IN ('dcr', 'cimd')),
  ADD COLUMN metadata     jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN fetched_at   timestamptz;

-- A grant is the user's consent for one agent client. Tokens hang off it; revoking it kills them all.
ALTER TABLE oauth_grants
  DROP COLUMN token_hash,
  DROP COLUMN expires_at,
  ADD COLUMN resource text NOT NULL DEFAULT '',
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX oauth_grants_active_uq ON oauth_grants (user_id, agent_client_id) WHERE revoked_at IS NULL;

CREATE TABLE oauth_codes (
  code_hash       bytea PRIMARY KEY,
  grant_id        uuid NOT NULL REFERENCES oauth_grants(id),
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  scopes          text[] NOT NULL,
  resource        text NOT NULL,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

CREATE TABLE oauth_tokens (
  token_hash   bytea PRIMARY KEY,
  grant_id     uuid NOT NULL REFERENCES oauth_grants(id),
  kind         text NOT NULL CHECK (kind IN ('access', 'refresh')),
  scopes       text[] NOT NULL,
  resource     text NOT NULL,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  rotated_at   timestamptz,                 -- refresh tokens: set when exchanged (reuse => revoke grant)
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_grant_idx ON oauth_tokens (grant_id);

ALTER TABLE orders ADD COLUMN oauth_grant_id uuid REFERENCES oauth_grants(id);

-- Approval intents: what the user is shown and signs for. Single-use; never reused across orders.
ALTER TABLE approvals
  ADD COLUMN summary          jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN presented_at     timestamptz,
  ADD COLUMN presented_wallet text,
  ADD COLUMN issued_message_hash bytea,       -- hash of the tx message we handed the wallet
  ADD COLUMN ip               inet,
  ADD COLUMN reason           text;
CREATE INDEX approvals_pending_idx ON approvals (expires_at) WHERE status = 'PENDING';

CREATE TABLE push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id),
  endpoint    text NOT NULL UNIQUE,
  keys        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
