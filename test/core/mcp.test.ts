import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { sha256Hex } from "../../src/lib/crypto";
import { READ_SCOPE, WRITE_SCOPE } from "../../src/mcp/registry";
import { callWorker, resetDb } from "./helpers";

async function grant(scopes = READ_SCOPE): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const grantId = "g_test";
  const access = scopes.includes(WRITE_SCOPE) ? "lmcp_at_write_test" : "lmcp_at_read_test";
  await env.DB.batch([
    env.DB.prepare("INSERT INTO oauth_grants (id,client_id,scope,resource,created_at,last_used_at,revoked_at) VALUES (?,?,?,?,?,NULL,NULL)")
      .bind(grantId, "lmcp_c_test", scopes, "https://lark-mcp.test/mcp", now),
    env.DB.prepare("INSERT INTO oauth_tokens (token_hash,grant_id,kind,expires_at,rotated_at,created_at) VALUES (?,?,?,?,NULL,?)")
      .bind(await sha256Hex(access), grantId, "access", now + 3600, now),
  ]);
  return access;
}

async function mcp(access: string | undefined, body: unknown, extra: HeadersInit = {}) {
  const headers = new Headers(extra);
  headers.set("Content-Type", "application/json");
  headers.set("CF-Connecting-IP", "10.0.0.8");
  if (access) headers.set("Authorization", `Bearer ${access}`);
  return callWorker("/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}

describe("MCP endpoint", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("returns 401 and WWW-Authenticate for missing or bad tokens", async () => {
    const missing = await mcp(undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
    expect(missing.headers.get("WWW-Authenticate")).not.toContain("invalid_token");

    const bad = await mcp("lmcp_at_bad", { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("expired or revoked tokens are rejected", async () => {
    const access = await grant();
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = 1 WHERE kind='access'").run();
    expect((await mcp(access, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    await env.DB.prepare("UPDATE oauth_grants SET revoked_at = 1").run();
    expect((await mcp(access, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  });

  it("lists only read tools and rejects write calls for a read-only grant", async () => {
    const access = await grant();
    const list = await mcp(access, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const body = await list.json() as any;
    expect(body.result.tools.some((t: any) => t.name === "lark_im_send")).toBe(false);

    const write = await mcp(access, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lark_im_send", arguments: {} } });
    expect(write.status).toBe(200);
    expect(await write.json()).toMatchObject({ error: { code: -32602 } });
  });

  it("handles legacy initialize negotiation, initialized notifications, ping, and batches", async () => {
    const access = await grant(READ_SCOPE + " " + WRITE_SCOPE);
    const init = await mcp(access, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    expect(await init.json()).toMatchObject({ result: { protocolVersion: "2025-03-26" } });
    const unknown = await mcp(access, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "garbage" } });
    expect(await unknown.json()).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    const notify = await mcp(access, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notify.status).toBe(202);
    expect((await mcp(access, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200);

    const batch = await mcp(access, [
      { jsonrpc: "2.0", id: 4, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    expect(batch.status).toBe(200);
    expect(await batch.json()).toBeInstanceOf(Array);
  });

  it("parse errors return 400 -32700 and GET/DELETE return 405", async () => {
    const access = await grant();
    const parsed = await callWorker("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", "CF-Connecting-IP": "10.0.0.9" },
      body: "{",
    });
    expect(parsed.status).toBe(400);
    expect(await parsed.json()).toMatchObject({ error: { code: -32700 } });

    for (const method of ["GET", "DELETE"]) {
      const r = await callWorker("/mcp", { method, headers: { Authorization: `Bearer ${access}` } });
      expect(r.status).toBe(405);
    }
  });

  it("modern discovery, headers, resultType, and unknown method", async () => {
    const access = await grant();
    const meta = { io: "modelcontextprotocol/protocolVersion" };
    const discover = await mcp(access, {
      jsonrpc: "2.0", id: 1, method: "server/discover",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }, {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    });
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({ result: { resultType: "complete" } });

    const missing = await mcp(access, {
      jsonrpc: "2.0", id: 2, method: "server/discover",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }, { "Mcp-Method": "server/discover" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { code: -32020 } });

    const unknown = await mcp(access, {
      jsonrpc: "2.0", id: 3, method: "unknown",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }, { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "unknown" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: -32601 } });

    const unsupported = await mcp(access, {
      jsonrpc: "2.0", id: 4, method: "server/discover",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} } },
    }, { "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "server/discover" });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ error: { code: -32022, data: { supported: expect.any(Array) } } });
  });

  it("accepts a base64 Mcp-Name sentinel and reports tool argument validation", async () => {
    const access = await grant();
    const call = await mcp(access, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
        name: "lark_me",
        arguments: { unexpected: true },
      },
    }, {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "=?base64?bGFya19tZQ==?=",
    });
    expect(call.status).toBe(200);
    const body = await call.json() as any;
    expect(body.result.isError).toBe(true);
  });

  it("enforces the Origin policy (bearer-only auth: web origins allowed, malformed/opaque/plain-http rejected)", async () => {
    const access = await grant();
    const call = (origin: string) =>
      callWorker("/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    expect((await call("https://inspector.example")).status).toBe(200);
    expect((await call("http://localhost:6274")).status).toBe(200);
    for (const bad of ["null", "http://evil.example", "file://", "chrome-extension://abc", "not a url"]) {
      expect((await call(bad)).status).toBe(403);
    }
  });

  it("2026-07-28: missing _meta fields are -32602/400, initialize is a removed method, and empty prompt/resource lists are served", async () => {
    const access = await grant();
    const modern = (body: unknown, method: string) =>
      callWorker("/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method },
        body: JSON.stringify(body),
      });
    const v = "io.modelcontextprotocol/protocolVersion";
    const caps = "io.modelcontextprotocol/clientCapabilities";
    for (const params of [{}, { _meta: { [caps]: {} } }, { _meta: { [v]: "2026-07-28" } }]) {
      const r = await modern({ jsonrpc: "2.0", id: 1, method: "server/discover", params }, "server/discover");
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error.code).toBe(-32602);
    }
    const init = await modern({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2026-07-28", _meta: { [v]: "2026-07-28", [caps]: {} } } }, "initialize");
    expect(init.status).toBe(404);
    expect(((await init.json()) as any).error.code).toBe(-32601);
    const prompts = await modern({ jsonrpc: "2.0", id: 3, method: "prompts/list", params: { _meta: { [v]: "2026-07-28", [caps]: {} } } }, "prompts/list");
    expect(prompts.status).toBe(200);
    expect(((await prompts.json()) as any).result).toMatchObject({ resultType: "complete", prompts: [], cacheScope: "private" });
    // Legacy initialize (no modern metadata) still works.
    const legacy = await callWorker("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    expect(((await legacy.json()) as any).result.protocolVersion).toBe("2025-11-25");
  });
});
