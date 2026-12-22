# Deployment

This guide deploys `lark-mcp` to the owner's Cloudflare account.

## Prerequisites

- Node.js 20 or newer
- npm
- A Cloudflare account with Workers and D1 enabled
- A Cloudflare API token or Wrangler login
- A Lark or Feishu account

The project uses:

- Worker name: `lark-mcp`
- D1 database name: `lark-mcp`
- D1 binding: `DB`
- Worker cron: `17 3 * * *`

The `wrangler.jsonc` database ID is already configured for this deployment. A separate deployment should replace it with the ID for its own D1 database.

## Scripted deployment

Install dependencies:

```bash
npm ci
npx wrangler login
```

Run the setup workflow:

```bash
npm run setup
```

The setup command creates the D1 database if missing, applies migrations, generates and stores `MASTER_KEY` and `SETUP_TOKEN`, deploys the Worker, and prints the first-run setup link:

```text
<worker-url>/#token=<SETUP_TOKEN>
```

Open that URL promptly. It is usable only until the owner password is set. The setup page does not expose the setup token through the normal dashboard after setup.

To rerun migrations:

```bash
npm run db:migrate
```

To deploy without migrating:

```bash
npm run deploy
```

## Manual deployment

1. Authenticate Wrangler:

   ```bash
   npx wrangler login
   ```

2. Create the D1 database:

   ```bash
   npx wrangler d1 create lark-mcp
   ```

   Copy the returned database ID into `wrangler.jsonc` under `d1_databases[0].database_id`.

3. Apply the migration:

   ```bash
   npx wrangler d1 migrations apply lark-mcp --remote
   ```

4. Generate a 32-byte base64 master key:

   ```bash
   openssl rand -base64 32
   ```

   Set it as a Worker secret:

   ```bash
   npx wrangler secret put MASTER_KEY
   ```

   Do not rotate this value once D1 contains encrypted Lark credentials.

5. Generate a random setup token and set it as a secret:

   ```bash
   openssl rand -hex 32
   npx wrangler secret put SETUP_TOKEN
   ```

6. Deploy:

   ```bash
   npm run deploy
   ```

7. Open the deployed website. If the setup token is not prefilled, append `/#token=<SETUP_TOKEN>` to the Worker URL and set the password.

## Custom domain

Add a custom domain or route in the Cloudflare Worker settings for the desired hostname. The OAuth issuer, discovery URLs, MCP endpoint, redirect URLs, and cookies derive from the public request origin. The Worker should have only one public hostname to avoid splitting authorization state.

After changing the public hostname, reconnect or reauthorize MCP clients; their OAuth client metadata and grants are not tied to a different hostname automatically.

## Updating

```bash
npm ci
npm run check
npm run docs:tools
npx wrangler d1 migrations apply lark-mcp --remote
npm run deploy
```

Review migration changes before applying them. A deployment is independent of unrelated Cloudflare apps.

## CI deployment

The deploy workflow accepts manual runs and pushes to `main`. It runs tests, applies D1 migrations, and deploys only when both:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

are configured as repository secrets.

Add these under **Repository Settings → Secrets and variables → Actions**.

The API token should have only the permissions needed for:

- Worker scripts
- Worker routes/custom domains if used
- D1 database migrations
- Account access for the target account

Without the secrets, the workflow reports deployment as skipped.

## Password reset

While signed out, use:

```bash
npm run reset-password
```

After confirmation, the script clears the password and all website sessions, revokes every MCP client grant (clients must sign in again), stores a new `SETUP_TOKEN`, and prints a new setup link. The Lark connection is kept. Use `--yes` to skip the prompt.

The dashboard also provides a **Change password** form for users who already know the current password.

## Backup and export

Before key changes or major updates, export D1:

```bash
npx wrangler d1 export lark-mcp --remote --output=lark-mcp-backup.sql
```

Store the SQL backup and `MASTER_KEY` in separate secure locations. The D1 backup does not contain plaintext Lark credentials or OAuth bearer tokens, but `MASTER_KEY` is required to decrypt the remaining Lark credential fields.

Recommended operational notes:

- Back up `MASTER_KEY`; never commit it.
- Do not rotate `MASTER_KEY` while encrypted credentials exist.
- Retain only the data needed for recovery.
- Test a restore in a separate D1 database before relying on a backup.

## Local development

```bash
npm ci
npm run dev
```

Use the local setup URL returned by Wrangler. Configure local secrets in `.dev.vars` or the Wrangler test environment; never commit `.dev.vars`.

## Uninstall

1. Open the dashboard and disconnect Lark to revoke the Lark refresh token.
2. Delete the Worker from the Cloudflare dashboard or with Wrangler.
3. Delete the D1 database `lark-mcp` from the Cloudflare dashboard or Wrangler.
4. Remove custom routes or domains that point to the Worker.
5. In the Lark developer console, remove or revoke the personal `PersonalAgent` app.
