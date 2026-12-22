-- lark-mcp schema. All timestamps are unix seconds.

-- Small key/value settings (password hash, ...).
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- Website sessions; only a SHA-256 of the cookie value is stored.
CREATE TABLE web_sessions (
  id_hash TEXT PRIMARY KEY,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
) STRICT;
CREATE INDEX web_sessions_expires ON web_sessions (expires_at);

-- Fixed-window counters for login throttling and abuse limits.
CREATE TABLE throttle (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
) STRICT;
CREATE INDEX throttle_reset ON throttle (reset_at);

-- The single Lark connection (app credentials + user tokens, encrypted with AES-GCM).
CREATE TABLE lark_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,               -- disconnected | app_only | connected | reauth_required
  brand TEXT NOT NULL,
  app_id TEXT,
  app_secret_enc TEXT,
  open_id TEXT,
  user_name TEXT,
  email TEXT,
  avatar_url TEXT,
  tenant_key TEXT,
  access_token_enc TEXT,
  access_expires_at INTEGER,
  refresh_token_enc TEXT,
  refresh_expires_at INTEGER,
  scope TEXT,
  authorized_at INTEGER,
  last_refresh_at INTEGER,
  last_error TEXT,
  lease_id TEXT,
  lease_until INTEGER,
  tat_enc TEXT,
  tat_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- The in-progress Lark device flow (app registration or user authorization).
CREATE TABLE lark_flow (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  kind TEXT NOT NULL,                 -- register | authorize
  generation INTEGER NOT NULL,
  brand TEXT NOT NULL,
  poll_brand TEXT NOT NULL,
  switched INTEGER NOT NULL DEFAULT 0,
  device_code_enc TEXT NOT NULL,
  user_code TEXT,
  verification_url TEXT NOT NULL,
  interval_s INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  scope TEXT,
  created_at INTEGER NOT NULL
) STRICT;

-- OAuth clients of this server: dynamically registered (dcr) or metadata-document (cimd) clients.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                 -- dcr | cimd
  secret_hash TEXT,
  auth_method TEXT NOT NULL,          -- none | client_secret_post | client_secret_basic
  client_name TEXT,
  client_uri TEXT,
  redirect_uris TEXT NOT NULL,        -- JSON array
  grant_types TEXT NOT NULL,          -- JSON array
  metadata_expires_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX oauth_codes_expires ON oauth_codes (expires_at);

-- One grant per approved authorization; revoking it invalidates all its tokens.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
) STRICT;
CREATE INDEX oauth_grants_client ON oauth_grants (client_id);

-- Access and refresh tokens (SHA-256 only).
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- access | refresh
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);
