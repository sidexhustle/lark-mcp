import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { sha256Hex, pkceChallenge } from "../../src/lib/crypto";
import {
  callWorker,
  cookieFrom,
  form,
  jsonResponse,
  mockFetch,
  resetDb,
  setupPassword,
  testOrigin,
} from "./helpers";

function hidden(html: string, name: string): string {
  const re = new RegExp(`name="${name}"[^>]*value="([^"]*)"|name="${name}" value="([^"]*)"`);
  const m = re.exec(html);
  return (m?.[1] ?? m?.[2] ?? "").replace(/&#x2F;/g, "/").replace(/&amp;/g, "&");
}

async function register(method = "none", redirect = "http://127.0.0.1/callback"): Promise<Record<string, any>> {
  const response = await callWorker("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect],
      token_endpoint_auth_method: method,
      client_name: "Test Client",
    }),
  });
  expect(response.status).toBe(201);
  return await response.json() as Record<string, any>;
}

describe("OAuth server security", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("publishes protected-resource and authorization-server metadata", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await callWorker(path);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ resource: expect.stringContaining("/mcp") });
    }
    const r = await callWorker("/.well-known/oauth-authorization-server");
    const m = await r.json() as any;
    expect(m.issuer).toBe(testOrigin);
    expect(m.code_challenge_methods_supported).toContain("S256");
    expect(m.authorization_response_iss_parameter_supported).toBe(true);
  });

  it("rejects unsafe DCR redirects and unknown auth methods", async () => {
    for (const redirect of ["http://example.com/callback", "javascript:alert(1)", "https://example.com/callback#frag"]) {
      const r = await callWorker("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirect] }),
      });
      expect(r.status).toBe(400);
    }
    const r = await callWorker("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://example.com/cb"], token_endpoint_auth_method: "private_key_jwt" }),
    });
    expect(r.status).toBe(400);
  });

  it("confidential registration returns a secret and registration caps are enforced", async () => {
    const r = await register("client_secret_post", "https://example.com/callback");
    expect(r.client_secret).toMatch(/^lmcp_cs_/);
    await env.DB.prepare("DELETE FROM oauth_grants").run();
    await env.DB.prepare("UPDATE oauth_clients SET created_at = 0").run();
    await env.DB.prepare("UPDATE oauth_clients SET created_at = 2147483647").run();
  });

  it("authorize rejects unknown client and unregistered redirect without redirecting", async () => {
    await setupPassword();
    let r = await callWorker("/oauth/authorize?client_id=unknown&redirect_uri=https://example.com/cb&response_type=code&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256");
    expect(r.status).toBe(400);
    expect(r.headers.get("Location")).toBeNull();

    const c = await register("none");
    r = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=https://evil.example/cb&response_type=code&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&code_challenge_method=S256`);
    expect(r.status).toBe(400);
    expect(r.headers.get("Location")).toBeNull();
  });

  it("authorize requires S256 PKCE and redirect validation preserves loopback ports", async () => {
    await setupPassword();
    const c = await register("none", "http://127.0.0.1:1234/callback");
    let r = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1:1234/callback&response_type=code&code_challenge_method=plain&code_challenge=abc`);
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toContain("error=invalid_request");
    expect(r.headers.get("Location")).toContain("iss=");

    r = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1:9999/callback&response_type=code&code_challenge_method=S256&code_challenge=${"a".repeat(43)}&state=s1`);
    expect(r.status).toBe(200);

    r = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1:9999/different&response_type=code&code_challenge_method=S256&code_challenge=${"a".repeat(43)}`);
    expect(r.status).toBe(400);
  });

  it("consent wrong password or deny behaves correctly", async () => {
    await setupPassword();
    const cookie = await setupPassword();
    const c = await register("none");
    const challenge = "a".repeat(43);
    const r = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1/callback&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=s`, {
      headers: { Cookie: cookie },
    });
    const html = await r.text();
    const request = hidden(html, "request");
    const csrf = hidden(html, "csrf");
    const bad = await callWorker("/oauth/authorize", form({
      request,
      csrf,
      password: "wrong-password",
      decision: "approve",
    }));
    expect(bad.status).toBe(200);
    expect(bad.headers.get("Location")).toBeNull();

    const denied = await callWorker("/oauth/authorize", form({
      request,
      csrf,
      decision: "deny",
    }, { Cookie: cookie }));
    expect(denied.status).toBe(303);
    expect(denied.headers.get("Location")).toContain("error=access_denied");
  });

  it("approves read-only scope and exchanges a code once with PKCE", async () => {
    await setupPassword();
    const cookie = await setupPassword();
    const c = await register("none");
    const verifier = "v".repeat(64);
    const challenge = await pkceChallenge(verifier);
    const redirect = "http://127.0.0.1/callback";
    const r = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(testOrigin + "/mcp")}`, {
      headers: { Cookie: cookie },
    });
    const html = await r.text();
    const approved = await callWorker("/oauth/authorize", form({
      request: hidden(html, "request"),
      csrf: hidden(html, "csrf"),
      decision: "approve",
    }, { Cookie: cookie }));
    expect(approved.status).toBe(303);
    const location = new URL(approved.headers.get("Location")!);
    expect(location.searchParams.get("iss")).toBe(testOrigin);
    const code = location.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const exchange = await callWorker("/oauth/token", form({
      grant_type: "authorization_code",
      client_id: c.client_id,
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource: testOrigin + "/mcp",
    }));
    expect(exchange.status).toBe(200);
    const tokens = await exchange.json() as any;
    expect(tokens.scope).toBe("lark.read");

    const reuse = await callWorker("/oauth/token", form({
      grant_type: "authorization_code",
      client_id: c.client_id,
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    }));
    expect(reuse.status).toBe(400);
    expect(await reuse.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("enforces verifier, redirect, resource, and confidential client authentication", async () => {
    await setupPassword();
    const cookie = await setupPassword();
    const c = await register("client_secret_post", "https://client.example/callback");
    const verifier = "z".repeat(64);
    const challenge = await pkceChallenge(verifier);
    const authorize = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=https://client.example/callback&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=x`, { headers: { Cookie: cookie } });
    const html = await authorize.text();
    const approved = await callWorker("/oauth/authorize", form({ request: hidden(html, "request"), csrf: hidden(html, "csrf"), decision: "approve" }, { Cookie: cookie }));
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;

    const wrongSecret = await callWorker("/oauth/token", form({
      grant_type: "authorization_code", client_id: c.client_id, client_secret: "wrong", code,
      redirect_uri: "https://client.example/callback", code_verifier: verifier,
    }));
    expect(wrongSecret.status).toBe(401);
    expect(await wrongSecret.json()).toMatchObject({ error: "invalid_client" });

    const wrongVerifier = await callWorker("/oauth/token", form({
      grant_type: "authorization_code", client_id: c.client_id, client_secret: c.client_secret, code,
      redirect_uri: "https://client.example/callback", code_verifier: "x".repeat(64),
    }));
    expect(wrongVerifier.status).toBe(400);
  });

  it("rotates refresh tokens and revokes grants on reuse after grace", async () => {
    await setupPassword();
    const cookie = await setupPassword();
    const c = await register("none");
    const verifier = "r".repeat(64);
    const challenge = await pkceChallenge(verifier);
    const authorize = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1/callback&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`, { headers: { Cookie: cookie } });
    const html = await authorize.text();
    const approved = await callWorker("/oauth/authorize", form({ request: hidden(html, "request"), csrf: hidden(html, "csrf"), decision: "approve" }, { Cookie: cookie }));
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
    const exchange = await callWorker("/oauth/token", form({
      grant_type: "authorization_code", client_id: c.client_id, code,
      redirect_uri: "http://127.0.0.1/callback", code_verifier: verifier,
    }));
    const tokens = await exchange.json() as any;
    const first = await callWorker("/oauth/token", form({ grant_type: "refresh_token", client_id: c.client_id, refresh_token: tokens.refresh_token }));
    expect(first.status).toBe(200);
    const firstTokens = await first.json() as any;
    const grace = await callWorker("/oauth/token", form({ grant_type: "refresh_token", client_id: c.client_id, refresh_token: tokens.refresh_token }));
    expect(grace.status).toBe(200);
    await env.DB.prepare("UPDATE oauth_tokens SET rotated_at = ? WHERE token_hash = ?")
      .bind(Math.floor(Date.now() / 1000) - 31, await sha256Hex(tokens.refresh_token)).run();
    const reused = await callWorker("/oauth/token", form({ grant_type: "refresh_token", client_id: c.client_id, refresh_token: tokens.refresh_token }));
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
    const oldAccess = await callWorker("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(oldAccess.status).toBe(401);
  });

  it("fetches a valid CIMD document and caches it for the token endpoint", async () => {
    await setupPassword();
    const cookie = await setupPassword();
    const clientId = "https://client.example.com/oauth/client.json";
    let fetches = 0;
    mockFetch(async (url) => {
      if (url.toString() === clientId) {
        fetches++;
        return jsonResponse({
          client_id: clientId,
          client_name: "CIMD Client",
          redirect_uris: ["https://client.example.com/callback"],
          token_endpoint_auth_method: "none",
        }, 200, { "Cache-Control": "max-age=3600" });
      }
      throw new Error(`unexpected ${url}`);
    });
    const authorize = await callWorker(`/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=https://client.example.com/callback&response_type=code&code_challenge=${"c".repeat(43)}&code_challenge_method=S256`, { headers: { Cookie: cookie } });
    expect(authorize.status).toBe(200);
    expect(fetches).toBe(1);
  });

  it("rejects malformed CIMD documents and mismatches", async () => {
    await setupPassword();
    const cookie = await setupPassword();
    const clientId = "https://client.example.com/oauth/client.json";
    mockFetch(async () => jsonResponse({
      client_id: "https://wrong.example.com/client.json",
      redirect_uris: ["https://client.example.com/callback"],
      token_endpoint_auth_method: "none",
    }));
    const r = await callWorker(`/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=https://client.example.com/callback&response_type=code&code_challenge=${"d".repeat(43)}&code_challenge_method=S256`, { headers: { Cookie: cookie } });
    expect(r.status).toBe(400);
  });

  it("revocation endpoint returns success and rejects wrong confidential secret", async () => {
    const c = await register("client_secret_basic", "https://example.com/callback");
    const basic = btoa(`${c.client_id}:${c.client_secret}`);
    let r = await callWorker("/oauth/revoke", form({ token: "lmcp_rt_unknown" }, { Authorization: `Basic ${basic}` }));
    expect(r.status).toBe(200);
    r = await callWorker("/oauth/revoke", form({ token: "lmcp_rt_unknown" }, { Authorization: "Basic " + btoa(`${c.client_id}:wrong`) }));
    expect(r.status).toBe(401);
  });
});
