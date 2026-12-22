#!/usr/bin/env node
/**
 * Usage: node scripts/e2e.mjs --base <B> [--password-file <path>] [--keep-grant <path>] [--grant-file <path>] [--cimd-client <url> --cimd-redirect <uri>] [--expect-lark connected|disconnected]
 * Password: LARK_MCP_PASSWORD or --password-file.
 */
import { readFile, writeFile, chmod } from "node:fs/promises";
import { parseArgs, pkceChallenge, randomSecret, randomVerifier, parseConsentRequest } from "./lib/oauth.mjs";

const args = parseArgs(process.argv.slice(2));
if (!args.base) throw new Error("Missing --base");
const base = String(args.base).replace(/\/$/, "");
const expectLark = args["expect-lark"] || "disconnected";
let passed = 0;
let failed = 0;
let writeGrant = null;

async function password() {
  if (process.env.LARK_MCP_PASSWORD) return process.env.LARK_MCP_PASSWORD;
  if (args["password-file"]) return (await readFile(args["password-file"], "utf8")).trim();
  throw new Error("Password missing: set LARK_MCP_PASSWORD or --password-file");
}

async function request(url, options = {}) {
  return fetch(url, { redirect: "manual", ...options, signal: AbortSignal.timeout(30_000) });
}

async function json(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; } catch { throw new Error(`HTTP ${response.status} returned non-JSON: ${text.slice(0, 300)}`); }
}

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

function authHeader(token) { return { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" }; }

async function dcr(redirectUri) {
  const response = await request(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      client_name: "lark-mcp e2e",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (response.status !== 201) throw new Error(`DCR returned ${response.status}: ${await response.text()}`);
  const body = await json(response);
  if (!body.client_id) throw new Error("DCR response missing client_id");
  return body;
}

async function authorize(clientId, redirectUri, allowWrite, pw, deny = false) {
  const verifier = randomVerifier();
  const challenge = pkceChallenge(verifier);
  const state = randomSecret(16);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: allowWrite ? "lark.read lark.write" : "lark.read",
    resource: `${base}/mcp`,
  });
  const page = await request(`${base}/oauth/authorize?${params}`);
  if (page.status !== 200) throw new Error(`Authorize GET returned ${page.status}`);
  const html = await page.text();
  const requestToken = parseConsentRequest(html);

  const form = new URLSearchParams({ request: requestToken, decision: deny ? "deny" : "approve" });
  if (allowWrite) form.set("allow_write", "1");
  if (pw !== null) form.set("password", pw);
  const posted = await request(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  return { verifier, state, page, html, response: posted };
}

async function exchange(clientId, redirectUri, code, verifier) {
  const response = await request(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, client_id: clientId, resource: `${base}/mcp` }),
  });
  const body = await json(response);
  return { response, body };
}

async function mcp(accessToken, message, headers = {}, version = "2025-11-25") {
  const response = await request(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader(accessToken), ...headers, "MCP-Protocol-Version": version },
    body: JSON.stringify(message),
  });
  const body = await json(response);
  return { response, body };
}

function locationCode(location) {
  const url = new URL(location);
  return url.searchParams.get("code");
}

async function fullAuthorization(pw, allowWrite) {
  const redirectUri = `http://127.0.0.1:${30000 + Math.floor(Math.random() * 2000)}/callback`;
  const client = await dcr(redirectUri);
  const flow = await authorize(client.client_id, redirectUri, allowWrite, pw);
  if (flow.response.status !== 303) throw new Error(`Approve returned ${flow.response.status}, expected 303`);
  const location = flow.response.headers.get("location");
  if (!location) throw new Error("Approve 303 missing Location");
  const url = new URL(location);
  if (url.host !== new URL(redirectUri).host) throw new Error(`Redirect host mismatch: ${url.host}`);
  if (url.pathname !== new URL(redirectUri).pathname) throw new Error(`Redirect path mismatch: ${url.pathname}`);
  if (url.searchParams.get("state") !== flow.state) throw new Error("Authorize state was not echoed");
  if (url.searchParams.get("iss") !== base) throw new Error(`Authorize iss mismatch: ${url.searchParams.get("iss")}`);
  const code = locationCode(location);
  const exchanged = await exchange(client.client_id, redirectUri, code, flow.verifier);
  if (exchanged.response.status !== 200) throw new Error(`Token exchange returned ${exchanged.response.status}: ${JSON.stringify(exchanged.body)}`);
  return { client, redirectUri, flow, ...exchanged };
}

await check("metadata documents valid and consistent", async () => {
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]) {
    const response = await request(`${base}${path}`);
    if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  }
  const prm = await json(await request(`${base}/.well-known/oauth-protected-resource/mcp`));
  const as = await json(await request(`${base}/.well-known/oauth-authorization-server`));
  if (prm.resource !== `${base}/mcp`) throw new Error("Protected resource mismatch");
  if (as.issuer !== base || prm.authorization_servers?.[0] !== base) throw new Error("Issuer/authorization server mismatch");
  if (!as.code_challenge_methods_supported?.includes("S256")) throw new Error("S256 not advertised");
  if (as.authorization_response_iss_parameter_supported !== true) throw new Error("iss response support not advertised");
  if (as.client_id_metadata_document_supported !== true) throw new Error("CIMD support not advertised");
});

await check("security headers on setup/website page", async () => {
  const response = await request(`${base}/`);
  const headers = response.headers;
  if (!headers.get("content-security-policy")) throw new Error("Missing CSP");
  if (!headers.get("x-frame-options") && !(headers.get("content-security-policy") || "").includes("frame-ancestors")) throw new Error("Missing frame protection");
  if (headers.get("x-content-type-options") !== "nosniff") throw new Error("Missing nosniff");
  if (headers.get("cache-control") !== "no-store") throw new Error("Missing no-store");
});

await check("unauthenticated MCP is rejected", async () => {
  const response = await request(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
  if (response.status !== 401) throw new Error(`POST returned ${response.status}`);
  const www = response.headers.get("www-authenticate") || "";
  if (!www.includes(`Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`)) throw new Error(`Bad WWW-Authenticate: ${www}`);
});

await check("garbage bearer and GET MCP behavior", async () => {
  const garbage = await request(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer garbage" }, body: "{}" });
  if (garbage.status !== 401 || !(garbage.headers.get("www-authenticate") || "").includes("invalid_token")) throw new Error(`Garbage bearer ${garbage.status}: ${garbage.headers.get("www-authenticate")}`);
  const get = await request(`${base}/mcp`);
  if (![405, 401].includes(get.status)) throw new Error(`GET returned ${get.status}`);
});

let primary = null;
let second = null;
if (args["grant-file"]) {
  const saved = JSON.parse(await readFile(args["grant-file"], "utf8"));
  primary = { client: { client_id: saved.client_id }, body: { access_token: saved.access_token, refresh_token: saved.refresh_token, scope: "lark.read lark.write" } };
  // Revalidate and refresh if necessary.
  let test = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 1, method: "ping" });
  if (test.response.status === 401 && saved.refresh_token) {
    const refresh = await request(`${base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: saved.refresh_token, client_id: saved.client_id }) });
    const refreshed = await json(refresh);
    if (refresh.status !== 200) throw new Error(`Grant refresh failed: ${JSON.stringify(refreshed)}`);
    primary.body = refreshed;
    await writeFile(args["grant-file"], JSON.stringify({ ...saved, access_token: refreshed.access_token, refresh_token: refreshed.refresh_token || saved.refresh_token, obtained_at: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
    await chmod(args["grant-file"], 0o600);
  }
} else {
  const pw = await password();
  await check("DCR and write authorization", async () => {
    primary = await fullAuthorization(pw, true);
    if (!primary.body.access_token?.startsWith("lmcp_at_") || !primary.body.refresh_token?.startsWith("lmcp_rt_")) throw new Error("Token prefixes or shapes are invalid");
  });

  await check("wrong password and deny authorization", async () => {
    const redirectUri = `http://127.0.0.1:${31000 + Math.floor(Math.random() * 2000)}/callback`;
    const client = await dcr(redirectUri);
    const wrong = await authorize(client.client_id, redirectUri, true, "definitely-wrong-password");
    if (wrong.response.status !== 200) throw new Error(`Wrong password returned ${wrong.response.status}`);
    if (/([?&]code=)/.test(wrong.response.headers.get("location") || "")) throw new Error("Wrong password returned an authorization code");
    const denied = await authorize(client.client_id, redirectUri, true, pw, true);
    if (denied.response.status !== 303) throw new Error(`Deny returned ${denied.response.status}`);
    const url = new URL(denied.response.headers.get("location"));
    if (url.searchParams.get("error") !== "access_denied") throw new Error("Deny error was not access_denied");
    if (url.searchParams.get("iss") !== base) throw new Error("Deny iss mismatch");
  });

  await check("read-only authorization", async () => {
    const pw = await password();
    second = await fullAuthorization(pw, false);
  });

  await check("wrong code_verifier and code reuse", async () => {
    const redirectUri = `http://127.0.0.1:${32000 + Math.floor(Math.random() * 2000)}/callback`;
    const client = await dcr(redirectUri);
    const flow = await authorize(client.client_id, redirectUri, true, pw);
    const code = locationCode(flow.response.headers.get("location"));
    const bad = await exchange(client.client_id, redirectUri, code, "wrong-verifier");
    if (bad.response.status !== 400 || bad.body.error !== "invalid_grant") throw new Error(`Wrong verifier: ${bad.response.status} ${JSON.stringify(bad.body)}`);
    // The first failed verifier must not consume the code; consume it correctly, then retry.
    const good = await exchange(client.client_id, redirectUri, code, flow.verifier);
    if (good.response.status !== 200) throw new Error(`Good exchange failed: ${good.response.status} ${JSON.stringify(good.body)}`);
    const reused = await exchange(client.client_id, redirectUri, code, flow.verifier);
    if (reused.response.status !== 400 || reused.body.error !== "invalid_grant") throw new Error(`Code reuse: ${reused.response.status} ${JSON.stringify(reused.body)}`);
  });
}

await check("MCP legacy initialize and notifications", async () => {
  if (!primary) throw new Error("No primary grant");
  const init = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  if (init.response.status !== 200 || init.body.result?.serverInfo?.name !== "lark-mcp") throw new Error(`Initialize: ${init.response.status} ${JSON.stringify(init.body)}`);
  if (init.body.result?.capabilities?.tools?.listChanged !== false) throw new Error("Tools listChanged must be false");
  const notice = await mcp(primary.body.access_token, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  if (notice.response.status !== 202) throw new Error(`Notification returned ${notice.response.status}`);
});

await check("MCP legacy tools and lark_me", async () => {
  const list = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const tools = list.body.result?.tools || [];
  for (const name of ["lark_me", "search", "fetch", "lark_api_read", "lark_api_write"]) {
    if (!tools.some((tool) => tool.name === name)) throw new Error(`Missing tool ${name}`);
  }
  const me = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lark_me", arguments: {} } });
  const text = JSON.stringify(me.body);
  if (expectLark === "connected" && me.body.result?.isError) throw new Error("Expected connected Lark profile");
  if (expectLark === "disconnected" && !text.includes("Lark is not connected yet")) throw new Error(`Expected disconnected result, got ${text.slice(0, 300)}`);
  const unknown = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "unknown_tool", arguments: {} } });
  if (unknown.body.error?.code !== -32602) throw new Error(`Unknown tool error: ${JSON.stringify(unknown.body)}`);
});

await check("MCP modern discovery and tools", async () => {
  const discover = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 5, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }, { "Mcp-Method": "server/discover" }, "2026-07-28");
  if (discover.response.status !== 200 || discover.body.result?.resultType !== "complete") throw new Error(`Discover: ${discover.response.status} ${JSON.stringify(discover.body)}`);
  if (!discover.body.result?.supportedVersions?.includes("2026-07-28") || !discover.body.result?.supportedVersions?.includes("2025-11-25")) throw new Error("Discovery missing supported versions");
  const list = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }, { "Mcp-Method": "tools/list" }, "2026-07-28");
  if (list.response.status !== 200 || list.body.result?.resultType !== "complete") throw new Error(`Modern tools/list: ${list.response.status} ${JSON.stringify(list.body)}`);
  const search = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }, name: "lark_api_search", arguments: { query: "send message" } } }, { "Mcp-Method": "tools/call", "Mcp-Name": "lark_api_search" }, "2026-07-28");
  if (search.response.status !== 200 || search.body.error) throw new Error(`lark_api_search: ${search.response.status} ${JSON.stringify(search.body).slice(0, 500)}`);
});

await check("MCP modern protocol errors", async () => {
  const mismatch = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 8, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }, { "Mcp-Method": "server/discover" }, "2025-11-25");
  if (mismatch.response.status !== 400 || mismatch.body.error?.code !== -32020) throw new Error(`Mismatch: ${mismatch.response.status} ${JSON.stringify(mismatch.body)}`);
  const unsupported = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 9, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} } } }, { "Mcp-Method": "server/discover" }, "2099-01-01");
  if (unsupported.response.status !== 400 || unsupported.body.error?.code !== -32022) throw new Error(`Unsupported: ${unsupported.response.status} ${JSON.stringify(unsupported.body)}`);
  const unknown = await mcp(primary.body.access_token, { jsonrpc: "2.0", id: 10, method: "unknown/method", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }, { "Mcp-Method": "unknown/method" }, "2026-07-28");
  if (unknown.response.status !== 404 || unknown.body.error?.code !== -32601) throw new Error(`Unknown: ${unknown.response.status} ${JSON.stringify(unknown.body)}`);
});

if (second) {
  await check("read-only grant tool filtering", async () => {
    const list = await mcp(second.body.access_token, { jsonrpc: "2.0", id: 11, method: "tools/list", params: {} });
    const tools = list.body.result?.tools || [];
    if (tools.some((tool) => tool.name === "lark_api_write")) throw new Error("Read-only grant contains lark_api_write");
    const call = await mcp(second.body.access_token, { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "lark_api_write", arguments: {} } });
    if (call.body.error?.code !== -32602) throw new Error(`Read-only write call: ${JSON.stringify(call.body)}`);
  });
}

if (!args["grant-file"] && primary) {
  await check("refresh rotation and revoke", async () => {
    const refresh = await request(`${base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: primary.body.refresh_token, client_id: primary.client.client_id }) });
    const rotated = await json(refresh);
    if (refresh.status !== 200 || !rotated.access_token?.startsWith("lmcp_at_")) throw new Error(`Refresh: ${refresh.status} ${JSON.stringify(rotated)}`);
    const newAccess = await mcp(rotated.access_token, { jsonrpc: "2.0", id: 13, method: "ping" });
    if (newAccess.response.status !== 200) throw new Error(`New access token: ${newAccess.response.status}`);
    const grace = await request(`${base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: primary.body.refresh_token, client_id: primary.client.client_id }) });
    const graceBody = await json(grace);
    if (grace.status !== 200) throw new Error(`Refresh grace reuse: ${grace.status} ${JSON.stringify(graceBody)}`);
    const revoke = await request(`${base}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: rotated.access_token, client_id: primary.client.client_id }) });
    if (revoke.status !== 200) throw new Error(`Revoke returned ${revoke.status}`);
    const revoked = await mcp(rotated.access_token, { jsonrpc: "2.0", id: 14, method: "ping" });
    if (revoked.response.status !== 401) throw new Error(`Revoked access returned ${revoked.response.status}`);
    if (args["keep-grant"]) {
      primary = await fullAuthorization(await password(), true);
    }
  });
}

if (args["cimd-client"] && args["cimd-redirect"]) {
  await check("optional CIMD authorization", async () => {
    const redirectUri = args["cimd-redirect"];
    const clientId = args["cimd-client"];
    const pw = await password();
    const flow = await authorize(clientId, redirectUri, true, pw);
    if (flow.response.status !== 303) throw new Error(`CIMD authorize returned ${flow.response.status}`);
    const code = locationCode(flow.response.headers.get("location"));
    const exchanged = await exchange(clientId, redirectUri, code, flow.verifier);
    if (exchanged.response.status !== 200) throw new Error(`CIMD token exchange: ${exchanged.response.status} ${JSON.stringify(exchanged.body)}`);
  });
}

if (args["keep-grant"] && primary?.body?.access_token && primary?.body?.refresh_token) {
  await check("keep grant file", async () => {
    const grant = { base, client_id: primary.client.client_id, access_token: primary.body.access_token, refresh_token: primary.body.refresh_token, obtained_at: new Date().toISOString() };
    await writeFile(args["keep-grant"], JSON.stringify(grant, null, 2) + "\n", { mode: 0o600 });
    await chmod(args["keep-grant"], 0o600);
  });
}

console.log(`SUMMARY PASS=${passed} FAIL=${failed}`);
process.exitCode = failed ? 1 : 0;
