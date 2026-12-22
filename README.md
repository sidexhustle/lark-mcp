# lark-mcp

`lark-mcp` is a personal, hosted MCP server for Lark and Feishu. It connects MCP clients to your Lark account through the direct Lark Open API, without running a local server or keeping a PC on.

The server runs on the owner's Cloudflare account using one Worker and D1. It provides OAuth authorization, a password-protected setup website, persistent Lark credentials, automatic token refresh, and a Streamable HTTP MCP endpoint.

## Features

- Direct Lark Open API access for Lark and Feishu
- OAuth 2.1 authorization for MCP clients, dynamic client registration, and client ID metadata documents
- Read-only and read/write OAuth grants
- Password-only owner login and dashboard
- Official Lark app-registration and user authorization device flows
- Automatic Lark token refresh and reauthorization status
- Curated chat, contact, document, drive, wiki, calendar, task, Base, and Sheets tools
- Generic Lark API search, description, read, and write tools
- Bundled catalog of 1,271 Open APIs and 1,316 server-side documentation pages
- Stateless JSON MCP responses for legacy and modern protocol versions

## Architecture

```mermaid
flowchart LR
  C[MCP clients] -->|Streamable HTTP + OAuth| W[Cloudflare Worker]
  W -->|OAuth AS, MCP endpoint, website| D[D1 database]
  W -->|Direct Open API| L[Lark Open API]
  W -->|Account/device flow| A[Lark accounts]
```

The D1 database stores settings, website sessions, OAuth clients/grants/tokens, login throttles, and the single Lark connection. OAuth token values and web sessions are stored only as hashes. Lark app credentials, user/tenant tokens, and device-flow state are AES-256-GCM encrypted with a purpose-bound key.

## Quick start

Prerequisites:

- Node.js 20 or newer
- npm
- A Cloudflare account
- Wrangler authenticated to that account
- A Lark or Feishu account

For the shortest deployment:

```bash
npm ci
npm run setup
```

`npm run setup` creates `lark-mcp` in D1 if needed, applies migrations, creates `MASTER_KEY` and `SETUP_TOKEN` secrets, deploys the Worker, and prints the first-run setup URL. Open the URL, set a password of at least 12 characters, and keep the setup link private.

For a manual deployment, secrets, custom domains, migration, backup, and uninstall details, see [Deployment](docs/deployment.md).

## Connect Lark

1. Open the deployed website and sign in.
2. Choose Lark or Feishu.
3. Select **Connect Lark**.
4. Complete the first device-flow approval to create the personal `PersonalAgent` app.
5. Complete the second approval to authorize the owner account and its recommended scopes.
6. Optionally enable **sending messages as me**. This scope is opt-in and may require tenant administrator approval.

The dashboard shows connection status, granted scope count, refresh status, consent expiry, and the last refresh result. Lark refresh tokens are rotated and normally last about seven days. A daily cron refreshes them when they have less than three days remaining.

Lark requires re-consent approximately 365 days after authorization. Reauthorize from the dashboard before or after the **Consent valid until** date is reached.

## Client setup

Use the dashboard's MCP endpoint, normally `<https://your-worker.workers.dev/mcp>` or `<http://127.0.0.1:8787/mcp>` for local development.

### ChatGPT

On chatgpt.com (web), open **Plugins**, select **+ → Add custom MCP server**, enter a name and the MCP endpoint URL, choose **OAuth**, accept the risk notice, and create it. Older accounts use **Settings → Apps → Create** with Developer mode enabled. ChatGPT then opens this server's consent page: enter your password and approve read-only or read/write access. Custom MCP servers are subject to your ChatGPT plan and workspace policies (see OpenAI's [Connecting custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)).

ChatGPT can register through a client ID metadata document (`https://chatgpt.com/oauth/client.json`) or dynamic client registration; both are supported. The server advertises `offline_access` and always issues rotating refresh tokens, so the connection stays signed in. The `search` and `fetch` tools follow OpenAI's company-knowledge shape.

### GitHub Copilot CLI

```bash
copilot mcp add --transport http lark <url>
```

Sign in when Copilot requests OAuth authorization.

### OpenCode

Add this to `opencode.json`:

```json
{
  "mcp": {
    "lark": {
      "type": "remote",
      "url": "<url>"
    }
  }
}
```

Then run:

```bash
opencode mcp auth lark
```

### Claude Code

```bash
claude mcp add --transport http lark <url>
```

### VS Code, Cursor, and other clients

Configure a remote MCP server with:

- Transport: Streamable HTTP
- URL: your `/mcp` endpoint
- Authentication: OAuth or Dynamic Client Registration

## Compatibility and verification

- MCP Streamable HTTP, stateless JSON responses. Modern protocol `2026-07-28` (`server/discover`, per-request `_meta`, header validation) and legacy `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05` (`initialize`) on the same endpoint.
- OAuth 2.1 authorization server: protected resource metadata (RFC 9728), authorization server metadata (RFC 8414), PKCE S256, RFC 9207 `iss`, client ID metadata documents, dynamic client registration (RFC 7591), token revocation (RFC 7009), audience-bound tokens.
- Verified against the official MCP conformance suite (`@modelcontextprotocol/conformance`, `scripts/conformance.mjs`): all lifecycle, transport, header-validation, caching, stateless and DNS-rebinding scenarios pass; the remaining scenarios require the reference server's test fixtures (`test_*` tools, sample prompts/resources, sampling, elicitation, logging).
- `scripts/e2e.mjs` exercises discovery, DCR and CIMD (ChatGPT's real metadata document) authorization, consent, PKCE, token rotation and revocation, read-only grants, and both MCP protocol eras against a deployment.

## Tools

The server exposes read and write tools across Lark chat, contacts, documents, drive, wiki, calendar, tasks, Base, Sheets, catalog search, and generic Open API calls. See [Tool reference](docs/tools.md).

Write tools are hidden and rejected for read-only OAuth grants.

## Limits

- Cloudflare account: 100,000 Worker requests per day
- Worker: 10 ms CPU time and 50 subrequests per request
- D1: 5 million reads and 100,000 writes per day
- Cloudflare cron: the server uses one of the account's five cron triggers (daily)
- D1 and Worker usage are account-wide, not per database or Worker
- MCP OAuth access tokens expire after one hour
- OAuth refresh tokens expire after 90 days and rotate when used
- OAuth authorization codes expire after 10 minutes

The cron runs at `03:17 UTC`.

## Troubleshooting

### “Lark is not connected yet”

Open the dashboard and complete **Connect Lark**. If the connection has been authorized before, select **Reauthorize**.

### Missing permissions

Open `/?add_scopes=<scope>` from the dashboard link or use **Reauthorize**. Grant the listed scopes when Lark asks for consent.

### Reauthorization required

Lark may reject a refresh or require consent after approximately 365 days. Reauthorize the account from the dashboard.

### Tool is not listed or is rejected

The client has a read-only grant. Reauthorize it and allow write access at the OAuth consent page.

### Login or OAuth rate limits

Wait for the fixed window to reset. The server applies per-IP and global login throttling and Cloudflare location limits.

### `MASTER_KEY` configuration

Do not replace `MASTER_KEY` once the server is in use: it encrypts the stored Lark credentials and peppers the password hash. If it is ever lost or replaced, run `npm run reset-password` and reconnect Lark from the dashboard; MCP clients must sign in again.

## FAQ

**Does it require a local always-on process?**

No. The deployed Worker and D1 database are independent of a local PC.

**Can it use multiple Lark accounts?**

The current implementation stores one Lark connection for the owner.

**Does it store Lark credentials in plain text?**

No. Lark app and user credential fields are AES-256-GCM encrypted at rest.

**Can clients make write requests?**

Only if the OAuth grant includes `lark.write`. The server hides write tools and blocks write calls from read-only grants.

**Where are OAuth bearer tokens stored?**

Only their SHA-256 hashes are stored in D1. The client receives the token once.

**Does the setup password protect MCP requests?**

MCP requests use OAuth bearer tokens. The website password controls owner setup and dashboard access.

## License

MIT. See [LICENSE](LICENSE).
