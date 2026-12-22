# Security

## Threat model

`lark-mcp` is a multi-client remote MCP server with access to an owner's Lark account. The main assets are the website password, OAuth tokens, Lark app/user credentials, and the D1 database. The main threats are:

- Unauthorized bearer access to the MCP endpoint
- Password guessing and account-session abuse
- Theft or misuse of OAuth authorization codes or refresh tokens
- Redirect or consent phishing
- Loss or exposure of encrypted Lark credentials
- Client-side script injection or cross-origin abuse
- Cloudflare resource exhaustion

The server assumes Cloudflare is a trusted hosting provider and a committed D1 database plus Worker secrets remain within that account.

## Controls

### OAuth and MCP

- OAuth Protected Resource and Authorization Server discovery metadata
- Dynamic client registration and HTTPS/loopback/private-use redirect validation
- Client ID metadata documents for HTTPS client IDs
- PKCE with the S256 challenge method
- Authorization codes valid for 10 minutes and usable once
- RFC 9207 issuer parameters on authorization responses
- Access tokens valid for one hour
- Refresh tokens valid for 90 days, with rotation (issued to every grant; `offline_access` is advertised for clients that request it)
- 30-second refresh reuse grace; later reuse revokes the grant
- Per-grant read/write scopes
- Read-only grants hide and reject write tools
- Random 256-bit OAuth tokens stored only as SHA-256 hashes
- Bearer-only MCP authentication with JSON responses

### Website sessions

- Password-only owner login
- `__Host-lmcp_session` cookie
- HttpOnly, Secure, SameSite=Lax cookie attributes
- 30-day session lifetime
- Per-session CSRF token
- Origin checks on state-changing browser requests; `Origin: null` (sent by some privacy settings) is accepted only when Fetch Metadata reports `Sec-Fetch-Site: same-origin`
- Strict CSP (no inline script), `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`
- `Referrer-Policy: same-origin`: URLs never leak to other sites
- HSTS, `X-Content-Type-Options: nosniff`, restrictive `Permissions-Policy`

### Password and abuse limits

The password hash is PBKDF2-SHA256 (5,000 iterations, random 16-byte salt) over an HMAC of the password keyed with a 256-bit pepper derived from `MASTER_KEY`. Because the pepper exists only in the Worker secret, a copy of the D1 database alone does not allow offline guessing at any iteration count; the iteration count is a second layer kept small to fit the Workers Free 10 ms CPU budget (hashes using other parameters are upgraded on the next successful sign-in). Online guessing is limited per client network (IPv4 address or IPv6 /64: 10 failures per 15 minutes) and globally (50 per hour). Each attempt is counted atomically in D1 before the password is checked, so concurrent bursts cannot exceed the limits; a Cloudflare rate-limit binding adds a per-location limit in front of D1.

Dynamic client registration is unauthenticated by design (RFC 7591). It is limited to 20 registrations per client network per day, and only 200 never-authorized registrations are kept: older unused ones are evicted rather than refusing new clients, so nobody can lock legitimate clients out.

### Lark credentials

One `MASTER_KEY` secret is the root for:

- AES-256-GCM data-encryption keys
- HMAC password-pepper keys
- HMAC key that signs pending authorization requests carried by the consent page

The implementation uses AES-256-GCM with purpose-bound additional authenticated data for Lark app secrets, user and tenant tokens, and device-flow codes. Lark refresh tokens are single-use and serialized across concurrent refresh attempts.

Lark access is refreshed automatically, with refreshes serialized through a D1 lease and persisted using `waitUntil`. A daily cron runs at `03:17 UTC` and refreshes Lark refresh tokens with less than three days remaining.

## Data inventory

| Data | Location | Protection |
| --- | --- | --- |
| Worker master key | Cloudflare Worker secret | Base64 of at least 32 random bytes |
| Setup token | Cloudflare Worker secret | Random, usable only before password setup |
| Website password | D1 `settings.password_hash` | PBKDF2-SHA256 plus HMAC pepper |
| Web session IDs | D1 `web_sessions.id_hash` | SHA-256 hash only |
| Web session CSRF values | D1 `web_sessions.csrf` | Random, scoped to a session |
| OAuth clients and redirect URIs | D1 `oauth_clients` | Metadata and DCR data; client secrets are hashed |
| OAuth authorization codes | D1 `oauth_codes.code_hash` | SHA-256 hash only |
| OAuth grants | D1 `oauth_grants` | Scope, client, timestamps, revocation state |
| OAuth access/refresh tokens | D1 `oauth_tokens.token_hash` | SHA-256 hash only |
| Lark app secret | D1 `lark_connection.app_secret_enc` | AES-256-GCM |
| Lark user access/refresh tokens | D1 encrypted fields | AES-256-GCM |
| Lark tenant access token | D1 `lark_connection.tat_enc` | AES-256-GCM |
| Device-flow codes | D1 `lark_flow.device_code_enc` | AES-256-GCM |

The database schema is defined in [migrations/0001_init.sql](migrations/0001_init.sql).

## Key management

`MASTER_KEY` must be generated once and kept unchanged while data exists:

- Use at least 32 random bytes, encoded as base64 or base64url.
- Store it in Cloudflare as the `MASTER_KEY` Worker secret.
- Back it up separately from D1.
- Never place it in source, logs, or deployment variables.
- Never casually rotate or overwrite it.

Changing or losing `MASTER_KEY` makes existing encrypted Lark app credentials, user/tenant tokens, and device codes unreadable, and the stored password hash can no longer be verified. Recover with `npm run reset-password` (sets a new setup link), choose a new password, and reconnect Lark from the dashboard.

`SETUP_TOKEN` is a one-time bootstrap secret. It should be random and removed or ignored after the password is set.

## Privacy

The server has no third-party application backend. Lark API calls go directly from the Worker to Lark Open API endpoints. MCP client requests and Lark responses are processed through the Cloudflare Worker and D1.

Cloudflare Workers Logs are enabled, but application code must not log passwords, setup tokens, OAuth bearer tokens, refresh tokens, app secrets, or authorization headers. Deployment and operational logs should be reviewed before sharing.

## Free-tier resource controls

The server is designed for a personal account:

- Cloudflare account limit: 100,000 requests per day
- 10 ms Worker CPU time per request
- 50 subrequests per request
- D1: 5 million reads and 100,000 writes per day
- One cron trigger is used for Lark refresh keep-alive
- Request and authentication rate-limit bindings are applied before expensive database work

## Reporting vulnerabilities

Report vulnerabilities privately through GitHub private vulnerability reporting for this repository. Do not open a public issue containing a secret, reproduction exploit, or live account data.
