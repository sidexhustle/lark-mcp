import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { encrypt, getKeys } from "../../src/lib/crypto";
import { getTenantAccessToken, getUserAccessToken, keepAlive, loadConnection } from "../../src/lark/connection";
import { LarkClient } from "../../src/lark/client";
import { resetDb, mockFetch, jsonResponse } from "./helpers";

async function seedConnected(overrides: Record<string, unknown> = {}): Promise<void> {
  const keys = await getKeys(env);
  const now = Math.floor(Date.now() / 1000);
  const values: Record<string, unknown> = {
    status: "connected",
    brand: "feishu",
    app_id: "app-1",
    app_secret_enc: await encrypt(keys, "app-secret", "lark:app_secret"),
    open_id: "ou_1",
    access_token_enc: await encrypt(keys, "old-access", "lark:user_access_token"),
    access_expires_at: now - 100,
    refresh_token_enc: await encrypt(keys, "old-refresh", "lark:user_refresh_token"),
    refresh_expires_at: now + 30 * 86_400,
    ...overrides,
  };
  await env.DB.prepare(
    `INSERT INTO lark_connection (id,generation,status,brand,app_id,app_secret_enc,open_id,access_token_enc,access_expires_at,refresh_token_enc,refresh_expires_at,created_at,updated_at)
    VALUES (1,1,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(
    values.status, values.brand, values.app_id, values.app_secret_enc, values.open_id,
    values.access_token_enc, values.access_expires_at, values.refresh_token_enc, values.refresh_expires_at, now, now,
  ).run();
}

describe("Lark token refresh", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("refreshes an expired access token and persists encrypted tokens", async () => {
    await seedConnected();
    let refreshes = 0;
    mockFetch(async (url, init) => {
      expect(url.toString()).toBe("https://accounts.feishu.cn/oauth/v3/token");
      const body = JSON.parse(init?.body as string);
      expect(body.grant_type).toBe("refresh_token");
      refreshes++;
      return jsonResponse({ code: 0, access_token: "NEW_ACCESS", refresh_token: "NEW_REFRESH", expires_in: 7200, refresh_token_expires_in: 604800 });
    });
    const ctx = createExecutionContext();
    const got = await getUserAccessToken(env, ctx);
    expect(got.token).toBe("NEW_ACCESS");
    expect(refreshes).toBe(1);
    expect(got.conn.lease_id).toBeNull();
    const conn = await loadConnection(env);
    const serialized = JSON.stringify(conn);
    expect(serialized).not.toContain("NEW_ACCESS");
    expect(serialized).not.toContain("NEW_REFRESH");
  });

  it("serializes two concurrent refresh callers to one upstream call", async () => {
    await seedConnected();
    let refreshes = 0;
    mockFetch(async () => {
      refreshes++;
      await new Promise((r) => setTimeout(r, 20));
      return jsonResponse({ code: 0, access_token: "CONCURRENT_ACCESS", refresh_token: "CONCURRENT_REFRESH", expires_in: 7200 });
    });
    const ctx = createExecutionContext();
    const [a, b] = await Promise.all([getUserAccessToken(env, ctx), getUserAccessToken(env, ctx)]);
    expect(a.token).toBe("CONCURRENT_ACCESS");
    expect(b.token).toBe("CONCURRENT_ACCESS");
    expect(refreshes).toBe(1);
  });

  it.each([20037, 20064, 20073])("permanent refresh error %i marks reauth_required", async (code) => {
    await seedConnected();
    mockFetch(async () => jsonResponse({ code, msg: "permanent" }));
    await expect(getUserAccessToken(env, createExecutionContext())).rejects.toThrow(/Reauthorize/i);
    expect((await loadConnection(env))?.status).toBe("reauth_required");
  });

  it("invalid_grant marks reauth_required", async () => {
    await seedConnected();
    mockFetch(async () => jsonResponse({ error: "invalid_grant" }, 400));
    await expect(getUserAccessToken(env, createExecutionContext())).rejects.toThrow(/Reauthorize/i);
    expect((await loadConnection(env))?.status).toBe("reauth_required");
  });

  it("transient HTTP and network errors keep connected tokens", async () => {
    await seedConnected();
    mockFetch(async () => jsonResponse({ code: 500, msg: "temporary" }, 500));
    await expect(getUserAccessToken(env, createExecutionContext())).rejects.toThrow(/Could not refresh/);
    expect((await loadConnection(env))?.status).toBe("connected");

    await resetDb();
    await seedConnected();
    mockFetch(async () => { throw new Error("offline"); });
    await expect(getUserAccessToken(env, createExecutionContext())).rejects.toThrow();
    expect((await loadConnection(env))?.status).toBe("connected");
  });

  it("forced refresh does not refresh again when another caller replaced the rejected token", async () => {
    await seedConnected();
    let refreshes = 0;
    mockFetch(async () => {
      refreshes++;
      return jsonResponse({ code: 0, access_token: "REPLACED_ACCESS", refresh_token: "REPLACED_REFRESH", expires_in: 7200 });
    });
    const ctx = createExecutionContext();
    await getUserAccessToken(env, ctx, { force: true, rejected: "old-access" });
    await getUserAccessToken(env, ctx, { force: true, rejected: "old-access" });
    expect(refreshes).toBe(1);
  });

  it("keepAlive skips fresh tokens and refreshes when refresh expires within three days", async () => {
    await seedConnected({
      refresh_expires_at: Math.floor(Date.now() / 1000) + 10 * 86_400,
      access_expires_at: Math.floor(Date.now() / 1000) + 3600,
    });
    let refreshes = 0;
    mockFetch(async () => {
      refreshes++;
      return jsonResponse({ code: 0, access_token: "KEEP_ACCESS", expires_in: 7200 });
    });
    expect(await keepAlive(env, createExecutionContext())).toBe("fresh");
    expect(refreshes).toBe(0);

    await resetDb();
    await seedConnected({ refresh_expires_at: Math.floor(Date.now() / 1000) + 2 * 86_400 });
    expect(await keepAlive(env, createExecutionContext())).toBe("refreshed");
    expect(refreshes).toBe(1);
  });
});

describe("LarkClient", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("forces refresh and retries once for code 99991668", async () => {
    await seedConnected({ access_expires_at: Math.floor(Date.now() / 1000) + 3600 });
    let calls = 0;
    mockFetch(async (url) => {
      if (url.pathname === "/oauth/v3/token") {
        return jsonResponse({ code: 0, access_token: "FORCED_ACCESS", expires_in: 7200 });
      }
      calls++;
      return calls === 1
        ? jsonResponse({ code: 99991668, msg: "invalid token" })
        : jsonResponse({ code: 0, data: { ok: true } });
    });
    const client = await LarkClient.create(env, createExecutionContext(), "https://lark-mcp.test");
    const result = await client.request({ method: "GET", path: "/open-apis/contact/v3/users/me" });
    expect(result.data).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("returns missingScopes and add_scopes hint for 99991679", async () => {
    await seedConnected({ access_expires_at: Math.floor(Date.now() / 1000) + 3600 });
    mockFetch(async () => jsonResponse({
      code: 99991679,
      msg: "permission denied",
      error: { permission_violations: [{ subject: "im:chat:readonly" }] },
    }));
    const client = await LarkClient.create(env, createExecutionContext(), "https://lark-mcp.test");
    await expect(client.request({ method: "GET", path: "/open-apis/im/v1/chats" })).rejects.toMatchObject({
      message: expect.stringContaining("99991679"),
      missingScopes: ["im:chat:readonly"],
      hint: expect.stringContaining("/?add_scopes=im%3Achat%3Areadonly"),
    });
  });

  it("validates unsafe and unfilled API paths", async () => {
    const client = await LarkClient.create(env, createExecutionContext(), "https://lark-mcp.test");
    for (const path of ["../open-apis/im/v1/messages", "/open-apis//im", "/open-apis/im/v1/messages?x=1", "/open-apis/im/%2e/v1", "/open-apis/im/v1/:chat_id", "/foo/bar"]) {
      await expect(client.request({ method: "GET", path })).rejects.toThrow();
    }
  });

  it("rejects non-JSON and 3xx Lark responses", async () => {
    await seedConnected({ access_expires_at: Math.floor(Date.now() / 1000) + 3600 });
    const client = await LarkClient.create(env, createExecutionContext(), "https://lark-mcp.test");
    mockFetch(async () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    await expect(client.request({ method: "GET", path: "/open-apis/im/v1/messages" })).rejects.toThrow(/non-JSON/);
    mockFetch(async () => new Response(null, { status: 302, headers: { Location: "/elsewhere" } }));
    await expect(client.request({ method: "GET", path: "/open-apis/im/v1/messages" })).rejects.toThrow(/redirect/);
  });

  it("sends repeated query parameters and caches the bot tenant token", async () => {
    await seedConnected({ access_expires_at: Math.floor(Date.now() / 1000) + 3600 });
    const seen: URL[] = [];
    let tenantCalls = 0;
    mockFetch(async (url, init) => {
      if (url.pathname === "/oauth/v3/token") {
        tenantCalls++;
        return jsonResponse({ access_token: "TENANT_TOKEN", expires_in: 7200 });
      }
      seen.push(url);
      return jsonResponse({ code: 0, data: { ok: true } });
    });
    const client = await LarkClient.create(env, createExecutionContext(), "https://lark-mcp.test");
    await client.request({ method: "GET", identity: "bot", path: "/open-apis/im/v1/messages", query: { ids: ["a", "b"] } });
    await client.request({ method: "GET", identity: "bot", path: "/open-apis/im/v1/chats" });
    expect(seen[0]?.searchParams.getAll("ids")).toEqual(["a", "b"]);
    expect(tenantCalls).toBe(1);
  });

  it("paginates page tokens and enforces maxItems and maxPages", async () => {
    await seedConnected({ access_expires_at: Math.floor(Date.now() / 1000) + 3600 });
    mockFetch(async (url) => jsonResponse({
      code: 0,
      data: url.searchParams.get("page_token") ? { items: ["c", "d"], has_more: false } : { items: ["a", "b"], has_more: true, page_token: "next" },
    }));
    const client = await LarkClient.create(env, createExecutionContext(), "https://lark-mcp.test");
    const paged = await client.paginate<string>({ method: "GET", path: "/open-apis/test/v1/items", query: {} }, { itemsKey: "items", maxItems: 3, maxPages: 5 });
    expect(paged.items).toEqual(["a", "b", "c"]);
  });
});
