import type { ConnectionView, FlowView } from "../lark/connection";
import { layout, esc } from "./html";

export interface ClientView {
  clientId: string;
  name: string;
  kind: "dcr" | "cimd";
  host?: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt?: number;
}

export interface Notice {
  kind: "ok" | "error";
  text: string;
}

export function setupPage(o: { error?: string; tokenConfigured: boolean }): string {
  const error = o.error ? `<div class="notice error">${esc(o.error)}</div>` : "";
  const body = o.tokenConfigured
    ? `<main class="shell narrow">
  <h1>Set up lark-mcp</h1>
  ${error}
  <form method="post" action="/setup" class="card">
    <label for="setup_token">Setup token</label>
    <input id="setup_token" name="setup_token" type="password" autocomplete="off" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" required>
    <label for="confirm">Confirm password</label>
    <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="12" required>
    <button type="submit" class="primary">Set password</button>
  </form>
</main>`
    : `<main class="shell narrow">
  <h1>Set up lark-mcp</h1>
  ${error}
  <div class="notice error">The SETUP_TOKEN secret must be configured before setup can continue.</div>
</main>`;
  return layout("Set up lark-mcp", body, { bodyClass: "centered" });
}

export function loginPage(o: { error?: string; next?: string }): string {
  const error = o.error ? `<div class="notice error">${esc(o.error)}</div>` : "";
  const next = o.next !== undefined
    ? `\n    <input type="hidden" name="next" value="${esc(o.next)}">`
    : "";
  const body = `<main class="shell narrow">
  <h1>Sign in</h1>
  ${error}
  <form method="post" action="/login" class="card">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>${next}
    <button type="submit" class="primary">Sign in</button>
  </form>
</main>`;
  return layout("Sign in", body, { bodyClass: "centered" });
}

function statusPill(connection: ConnectionView): string {
  const labels: Record<ConnectionView["status"], string> = {
    connected: "Connected",
    disconnected: "Not connected",
    app_only: "App created – authorization pending",
    reauth_required: "Reauthorization required",
  };
  return `<span class="status ${esc(connection.status)}">${esc(labels[connection.status])}</span>`;
}

function flowMarkup(flow: FlowView | null): string {
  // The panel is always rendered so the script can fill it in when a flow starts.
  const step = !flow ? "" : flow.kind === "register" ? "Step 1 of 2: create the Lark app" : "Step 2 of 2: authorize access";
  const url = flow && flow.verificationUrl.startsWith("https://") ? flow.verificationUrl : "";
  const link = `<a class="button primary" id="flow-link" href="${esc(url || "#")}" target="_blank" rel="noopener noreferrer"${url ? "" : " hidden"}>Open Lark</a>`;
  const code = `<div class="user-code" id="flow-code-wrap"${flow?.userCode ? "" : " hidden"}><span>User code</span><strong id="flow-code">${esc(flow?.userCode ?? "")}</strong></div>`;
  const data = flow ? ` data-flow="${esc(JSON.stringify(flow))}"` : " hidden";
  return `<section id="flow" class="flow"${data}>
  <h3 id="flow-step">${esc(step)}</h3>
  ${link}
  ${code}
  <p id="flow-status" class="muted" aria-live="polite">Waiting for approval in Lark…</p>
  <button type="button" id="cancel" class="secondary">Cancel</button>
</section>`;
}

export function dashboardPage(m: {
  origin: string;
  mcpUrl: string;
  csrf: string;
  connection: ConnectionView;
  flow: FlowView | null;
  clients: ClientView[];
  addScopes: string[];
  notice?: Notice;
}): string {
  void m.origin;
  const notice = m.notice
    ? `<div class="notice ${esc(m.notice.kind)}">${esc(m.notice.text)}</div>`
    : "";
  const user = m.connection.user;
  const avatar = user?.avatarUrl?.startsWith("https://")
    ? `<img class="avatar" src="${esc(user.avatarUrl)}" alt="" referrerpolicy="no-referrer">`
    : "";
  const connectedDetails = user
    ? `<div class="identity">${avatar}<div><strong>${esc(user.name || "Lark account")}</strong>${user.email ? `<div class="muted">${esc(user.email)}</div>` : ""}</div></div>`
    : "";
  const brandLabel = m.connection.brandLabel;
  const appId = m.connection.appId ? `<div><span class="label">App ID</span><code>${esc(m.connection.appId)}</code></div>` : "";
  const lastRefresh = m.connection.lastRefreshAt
    ? `<div><span class="label">Last refresh</span><span data-ts="${String(m.connection.lastRefreshAt)}"></span></div>`
    : `<div><span class="label">Last refresh</span><span>Never</span></div>`;
  const consent = m.connection.consentExpiresAt
    ? `<div><span class="label">Consent valid until</span><span data-ts="${String(m.connection.consentExpiresAt)}"></span></div>`
    : `<div><span class="label">Consent valid until</span><span>Unknown</span></div>`;
  const refreshExpires = m.connection.refreshExpiresAt
    ? `<div><span class="label">Token auto-refresh</span><span>Active; refresh expires <span data-ts="${String(m.connection.refreshExpiresAt)}"></span></span></div>`
    : `<div><span class="label">Token auto-refresh</span><span>Not available</span></div>`;
  const lastError = m.connection.lastError
    ? `<div class="notice error"><span class="label">Last error</span>${esc(m.connection.lastError)}</div>`
    : "";

  const disconnected = m.connection.status === "disconnected";
  const connectControls = disconnected
    ? `<div class="action-group">
  <label for="brand">Lark brand</label>
  <select id="brand" name="brand">
    <option value="lark"${m.connection.brand === "lark" ? " selected" : ""}>Lark (larksuite.com)</option>
    <option value="feishu"${m.connection.brand === "feishu" ? " selected" : ""}>Feishu (feishu.cn)</option>
  </select>
  <label class="check"><input id="opt-in" type="checkbox"> Also allow sending messages as me (some organisations require admin approval)</label>
  <button type="button" id="connect" class="primary">Connect Lark</button>
</div>`
    : `<div class="action-group">
  <label class="check"><input id="opt-in" type="checkbox"> Also allow sending messages as me (some organisations require admin approval)</label>
  <button type="button" id="reauthorize" class="primary">Reauthorize</button>
  <button type="button" id="disconnect" class="danger">Disconnect</button>
</div>`;
  const addScopes = m.addScopes.length
    ? `<div class="notice warn">Reauthorize to grant: ${m.addScopes.map(esc).join(", ")}
  <button type="button" id="reauthorize" class="secondary" data-add-scopes="${esc(m.addScopes.join(" "))}">Reauthorize</button>
</div>`
    : "";

  const clients = m.clients.length
    ? `<p class="muted">Applications you authorized to use this server. Revoke any you no longer use.</p>
<div class="table-wrap"><table class="clients"><thead><tr><th>Application</th><th>Access</th><th>Authorized</th><th>Last used</th><th></th></tr></thead><tbody>${m.clients.map((client) => {
      const access = client.scopes.includes("lark.write") ? "Read & write" : "Read-only";
      const lastUsed = client.lastUsedAt
        ? `<span data-ts="${String(client.lastUsedAt)}" data-ts-style="relative"></span>`
        : "Never";
      return `<tr>
        <td class="client-name">${esc(client.name)}${client.host ? `<span class="label">${esc(client.host)}</span>` : ""}</td>
        <td>${esc(access)}</td>
        <td><span data-ts="${String(client.createdAt)}" data-ts-style="relative"></span></td>
        <td>${lastUsed}</td>
        <td><button type="button" class="secondary" data-revoke="${esc(client.clientId)}">Revoke</button></td>
      </tr>`;
    }).join("")}</tbody></table></div>`
    : `<p class="muted">No connected clients.</p>`;

  const body = `<main class="shell">
  <header class="topbar">
    <h1>Lark MCP</h1>
    <form method="post" action="/logout">
      <input type="hidden" name="csrf" value="${esc(m.csrf)}">
      <button type="submit" class="secondary">Log out</button>
    </form>
  </header>
  ${notice}
  <section class="card">
    <h2>Lark connection</h2>
    ${statusPill(m.connection)}
    ${connectedDetails}
    <div class="details-grid">
      ${brandLabel ? `<div><span class="label">Brand</span><span>${esc(brandLabel)}</span></div>` : ""}
      ${appId}
      <div><span class="label">Granted permissions</span><span>${String(m.connection.scopeCount)}</span></div>
      <div><span class="label">Messages as you</span><span>${m.connection.canSendAsUser ? "Allowed" : "Not granted"}</span></div>
      ${refreshExpires}
      ${lastRefresh}
      ${consent}
    </div>
    ${lastError}
    ${addScopes}
    ${connectControls}
    ${flowMarkup(m.flow)}
  </section>
  <section class="card">
    <h2>MCP endpoint</h2>
    <div class="copy-row">
      <input id="mcp-url" readonly value="${esc(m.mcpUrl)}">
      <button type="button" data-copy="#mcp-url" class="secondary">Copy</button>
    </div>
    <details>
      <summary>Client setup</summary>
      <h3>ChatGPT</h3>
      <p>On chatgpt.com open <strong>Plugins → + → Add custom MCP server</strong> (older accounts: Settings → Apps → Create with Developer mode). Paste the URL above, choose OAuth, then approve on this server's consent page.</p>
      <h3>GitHub Copilot CLI</h3>
      <div class="snippet"><pre><code>copilot mcp add --transport http lark ${esc(m.mcpUrl)}</code></pre><button type="button" data-copy="next" class="secondary">Copy</button></div>
      <p>Sign in when prompted.</p>
      <h3>OpenCode</h3>
      <p>Add to <code>opencode.json</code>, then sign in:</p>
      <div class="snippet"><pre><code>{&quot;mcp&quot;:{&quot;lark&quot;:{&quot;type&quot;:&quot;remote&quot;,&quot;url&quot;:&quot;${esc(m.mcpUrl)}&quot;}}}</code></pre><button type="button" data-copy="next" class="secondary">Copy</button></div>
      <div class="snippet"><pre><code>opencode mcp auth lark</code></pre><button type="button" data-copy="next" class="secondary">Copy</button></div>
      <h3>Other clients</h3>
      <p>Use Streamable HTTP + OAuth 2.1, dynamic client registration, or client ID metadata documents.</p>
    </details>
  </section>
  <section class="card">
    <h2>Connected clients</h2>
    ${clients}
  </section>
  <section class="card">
    <h2>Change password</h2>
    <form method="post" action="/password">
      <input type="hidden" name="csrf" value="${esc(m.csrf)}">
      <label for="current">Current password</label>
      <input id="current" name="current" type="password" autocomplete="current-password" required>
      <label for="password">New password</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" required>
      <label for="confirm">Confirm password</label>
      <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="12" required>
      <button type="submit" class="primary">Change password</button>
    </form>
  </section>
</main>`;
  return layout("Lark MCP", body, { csrf: m.csrf, bodyClass: "dashboard" });
}

export function consentPage(m: {
  clientName: string;
  clientId: string;
  clientKind: "dcr" | "cimd";
  clientHost?: string;
  redirectUri: string;
  redirectHost: string;
  requestToken: string;
  csrf?: string;
  needsPassword: boolean;
  writeRequested: boolean;
  error?: string;
}): string {
  const error = m.error ? `<div class="notice error">${esc(m.error)}</div>` : "";
  const host = m.clientKind === "cimd"
    ? `<p><span class="label">verified client domain</span><strong>${esc(m.clientHost || "Unknown")}</strong></p>`
    : "";
  const password = m.needsPassword
    ? `<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>`
    : "";
  const csrf = m.csrf !== undefined
    ? `<input type="hidden" name="csrf" value="${esc(m.csrf)}">`
    : "";
  const write = m.writeRequested
    ? `<label class="check"><input type="checkbox" name="allow_write" value="1" checked> Also allow changes (send messages, create and edit content)</label>`
    : `<p class="muted">The application asked for read-only access.</p>`;
  const body = `<main class="shell narrow">
  <h1>Authorize ${esc(m.clientName)}</h1>
  ${error}
  <section class="card">
    <p><span class="label">Client</span><strong>${esc(m.clientName)}</strong></p>
    <p><span class="label">Client ID</span><code>${esc(m.clientId)}</code></p>
    ${host}
    <p><span class="label">Redirect host</span><strong>${esc(m.redirectHost)}</strong></p>
    <p>Approving lets this application use the owner's Lark account through this server. <span class="muted">Redirect: ${esc(m.redirectUri)}</span></p>
    <p><strong>Access: read Lark data</strong></p>
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="request" value="${esc(m.requestToken)}">
      ${csrf}
      ${write}
      ${password}
      <div class="actions">
        <button type="submit" name="decision" value="approve" class="primary">Approve</button>
        <button type="submit" name="decision" value="deny" class="secondary" formnovalidate>Deny</button>
      </div>
    </form>
  </section>
</main>`;
  return layout(`Authorize ${m.clientName}`, body, { csrf: m.csrf, bodyClass: "centered" });
}

export function errorPage(title: string, message: string): string {
  const body = `<main class="shell narrow">
  <section class="card">
    <h1>${esc(title)}</h1>
    <p>${esc(message)}</p>
  </section>
</main>`;
  return layout(title, body, { bodyClass: "centered" });
}
