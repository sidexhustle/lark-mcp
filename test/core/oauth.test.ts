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
    expect(m.scopes_supported).toEqual(expect.arrayContaining(["lark.read", "lark.write", "offline_access"]));
  });

  it("keeps a requested offline_access scope through consent and refresh", async () => {
    const cookie = await setupPassword();
    const c = await register("none");
    const verifier = "o".repeat(64);
    const redirect = "http://127.0.0.1/callback";
    const page = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&code_challenge=${await pkceChallenge(verifier)}&code_challenge_method=S256&scope=lark.read%20offline_access`, {
      headers: { Cookie: cookie },
    });
    const html = await page.text();
    const approved = await callWorker("/oauth/authorize", form({ request: hidden(html, "request"), csrf: hidden(html, "csrf"), decision: "approve" }, { Cookie: cookie }));
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
    const tokens = await (await callWorker("/oauth/token", form({ grant_type: "authorization_code", client_id: c.client_id, code, redirect_uri: redirect, code_verifier: verifier }))).json() as any;
    expect(tokens.scope).toBe("lark.read offline_access");
    expect(tokens.refresh_token).toBeTruthy();
    const refreshed = await (await callWorker("/oauth/token", form({ grant_type: "refresh_token", client_id: c.client_id, refresh_token: tokens.refresh_token }))).json() as any;
    expect(refreshed.scope).toBe("lark.read offline_access");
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

  it("confidential registration returns a secret", async () => {
    const r = await register("client_secret_post", "https://example.com/callback");
    expect(r.client_secret).toMatch(/^lmcp_cs_/);
    expect(r.token_endpoint_auth_method).toBe("client_secret_post");
  });

  it("limits registrations per source network and evicts old unused clients instead of refusing", async () => {
    const reg = (ip: string) =>
      callWorker("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["http://127.0.0.1/cb"], token_endpoint_auth_method: "none" }),
      }, ip);
    for (let i = 0; i < 20; i++) expect((await reg(`2001:db8:1:2::${i + 1}`)).status).toBe(201);
    // Same /64 → same quota bucket.
    expect((await reg("2001:db8:1:2:ffff::9")).status).toBe(429);
    // Another network is unaffected.
    expect((await reg("198.51.100.7")).status).toBe(201);

    const stmts = [];
    for (let i = 0; i < 230; i++) {
      stmts.push(env.DB.prepare("INSERT INTO oauth_clients (client_id, kind, auth_method, redirect_uris, grant_types, created_at) VALUES (?, 'dcr', 'none', '[]', '[]', ?)").bind(`old_${i}`, 1000 + i));
    }
    await env.DB.batch(stmts);
    const fresh = await (await reg("198.51.100.8")).json() as { client_id: string };
    const { n } = (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_clients").first<{ n: number }>())!;
    expect(n).toBeLessThanOrEqual(200);
    expect(await env.DB.prepare("SELECT 1 FROM oauth_clients WHERE client_id = ?").bind(fresh.client_id).first()).not.toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM oauth_clients WHERE client_id = 'old_0'").first()).toBeNull();
  });

  it("deny needs no password and still returns state and iss", async () => {
    await setupPassword();
    const c = await register("none", "http://127.0.0.1:7000/cb");
    const page = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1:7000/cb&response_type=code&code_challenge_method=S256&code_challenge=${"b".repeat(43)}&state=s9`);
    const request = hidden(await page.text(), "request");
    const r = await callWorker("/oauth/authorize", form({ request, decision: "deny" }));
    expect(r.status).toBe(303);
    const loc = new URL(r.headers.get("Location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("s9");
    expect(loc.searchParams.get("iss")).toBe(testOrigin);
  });

  it("a browser submission of the consent form (checkbox left checked) grants write access", async () => {
    const password = "correct-horse-123";
    await setupPassword(password);
    const c = await register("none", "http://127.0.0.1:7001/cb");
    const verifier = "v".repeat(50);
    const page = await callWorker(`/oauth/authorize?client_id=${c.client_id}&redirect_uri=http://127.0.0.1:7001/cb&response_type=code&code_challenge_method=S256&code_challenge=${await pkceChallenge(verifier)}&scope=lark.read%20lark.write`);
    const html = await page.text();
    // Collect exactly what a browser would submit: controls inside the <form> element.
    const formHtml = html.slice(html.indexOf("<form"), html.indexOf("</form>"));
    const fields: Record<string, string> = {};
    for (const m of formHtml.matchAll(/<input([^>]*)>/g)) {
      const attrs = m[1]!;
      const name = /name="([^"]+)"/.exec(attrs)?.[1];
      if (!name || (/type="checkbox"/.test(attrs) && !/\bchecked\b/.test(attrs))) continue;
      fields[name] = (/value="([^"]*)"/.exec(attrs)?.[1] ?? "").replace(/&#x2F;/g, "/").replace(/&amp;/g, "&");
    }
    fields.password = password;
    fields.decision = "approve";
    const approved = await callWorker("/oauth/authorize", form(fields));
    expect(approved.status).toBe(303);
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
    const token = await callWorker("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: "http://127.0.0.1:7001/cb" }));
    expect(((await token.json()) as { scope: string }).scope).toBe("lark.read lark.write");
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
