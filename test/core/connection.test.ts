import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { cancelConnect, disconnect, loadConnection, loadFlow, pollConnect, startConnect } from "../../src/lark/connection";
import { resetDb, mockFetch, jsonResponse } from "./helpers";

async function setPollNow(): Promise<void> {
  await env.DB.prepare("UPDATE lark_flow SET next_poll_at = 0").run();
}

describe("Lark connection flow", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("starts registration with the PersonalAgent form and a Lark verification URL", async () => {
    const calls: URLSearchParams[] = [];
    mockFetch(async (url, init) => {
      if (url.toString() === "https://accounts.feishu.cn/oauth/v1/app/registration") {
        calls.push(new URLSearchParams((init?.body as string) ?? ""));
        return jsonResponse({
          device_code: "device-1",
          user_code: "USER123",
          verification_uri_complete: "https://ignored.example/",
          interval: 5,
          expire_in: 600,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const flow = await startConnect(env, { brand: "lark" });
    expect(calls[0]?.get("action")).toBe("begin");
    expect(calls[0]?.get("archetype")).toBe("PersonalAgent");
    expect(calls[0]?.get("auth_method")).toBe("client_secret");
    expect(calls[0]?.get("request_user_info")).toBe("open_id tenant_brand");
    expect(flow.verificationUrl).toBe("https://open.larksuite.com/page/launcher?user_code=USER123");
  });

  it("honours next_poll_at and returns pending without an upstream poll", async () => {
    let polls = 0;
    mockFetch(async (url, init) => {
      if (url.pathname.endsWith("/app/registration") && new URLSearchParams(init?.body as string).get("action") === "begin") {
        return jsonResponse({ device_code: "device-2", interval: 5, expire_in: 600 });
      }
      if (url.pathname.endsWith("/app/registration")) polls++;
      return jsonResponse({});
    });
    await startConnect(env, { brand: "feishu" });
    const before = await pollConnect(env);
    expect(before.state).toBe("pending");
    expect(polls).toBe(0);
  });

  it("two concurrent polls cause one upstream call", async () => {
    let polls = 0;
    mockFetch(async (url, init) => {
      const body = new URLSearchParams(init?.body as string);
      if (body.get("action") === "begin") return jsonResponse({ device_code: "device-3", interval: 5, expire_in: 600 });
      polls++;
      return jsonResponse({ error: "authorization_pending" });
    });
    await startConnect(env, { brand: "feishu" });
    await setPollNow();
    const [a, b] = await Promise.all([pollConnect(env), pollConnect(env)]);
    expect(a.state).toBe("pending");
    expect(b.state).toBe("pending");
    expect(polls).toBe(1);
  });

  it("switches an immediate re-poll from Feishu to Lark", async () => {
    const urls: string[] = [];
    mockFetch(async (url, init) => {
      const body = new URLSearchParams(init?.body as string);
      urls.push(url.toString());
      if (body.get("action") === "begin") return jsonResponse({ device_code: "device-4", interval: 5, expire_in: 600 });
      if (url.host === "accounts.feishu.cn") return jsonResponse({ user_info: { tenant_brand: "lark" } });
      if (url.host === "accounts.larksuite.com") return jsonResponse({ client_id: "cli-1", client_secret: "app-secret-1", user_info: { tenant_brand: "lark" } });
      if (url.pathname.includes("/lark-cli/apis/scopes.json")) return jsonResponse({ scopes: {} });
      if (url.pathname === "/oauth/v1/device_authorization") return jsonResponse({ device_code: "auth-1", interval: 5, expire_in: 240 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await startConnect(env, { brand: "feishu" });
    await setPollNow();
    const state = await pollConnect(env);
    expect(state.state).toBe("pending");
    expect(urls.filter((u) => u.includes("accounts.feishu.cn"))).toHaveLength(2);
    expect(urls.filter((u) => u.includes("accounts.larksuite.com"))).toHaveLength(2);
  });

  it("slow_down increases the interval", async () => {
    mockFetch(async (url, init) => {
      const body = new URLSearchParams(init?.body as string);
      if (body.get("action") === "begin") return jsonResponse({ device_code: "device-5", interval: 5, expire_in: 600 });
      return jsonResponse({ error: "slow_down" });
    });
    await startConnect(env, { brand: "feishu" });
    await setPollNow();
    await pollConnect(env);
    const flow = await loadFlow(env);
    expect(flow?.interval_s).toBe(10);
  });

  it("stores app and user credentials encrypted and completes profile authorization", async () => {
    mockFetch(async (url, init) => {
      const body = new URLSearchParams(init?.body as string);
      if (body.get("action") === "begin") return jsonResponse({ device_code: "device-6", interval: 5, expire_in: 600 });
      if (url.pathname.endsWith("/app/registration")) {
        return jsonResponse({ client_id: "cli-2", client_secret: "PLAINTEXT_APP_SECRET", user_info: { tenant_brand: "feishu" } });
      }
      if (url.pathname === "/oauth/v1/device_authorization") {
        expect(init?.headers).toBeInstanceOf(Object);
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toMatch(/^Basic /);
        const scope = body.get("scope") ?? "";
        expect(scope).toContain("offline_access");
        expect(scope).not.toContain("im:message.send_as_user");
        return jsonResponse({ device_code: "auth-2", interval: 5, expire_in: 240 });
      }
      if (url.pathname === "/oauth/v3/token") {
        return jsonResponse({
          access_token: "PLAINTEXT_ACCESS",
          refresh_token: "PLAINTEXT_REFRESH",
          expires_in: 7200,
          refresh_token_expires_in: 604800,
          scope: "offline_access",
        });
      }
      if (url.pathname === "/open-apis/authen/v1/user_info") {
        return jsonResponse({ code: 0, data: { open_id: "ou_test", name: "Test User", email: "test@example.com" } });
      }
      if (url.pathname === "/lark-cli/apis/scopes.json") return jsonResponse({ scopes: {} });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await startConnect(env, { brand: "feishu" });
    await setPollNow();
    await pollConnect(env);
    await setPollNow();
    const state = await pollConnect(env);
    expect(state.state).toBe("connected");
    const conn = await loadConnection(env);
    expect(conn?.status).toBe("connected");
    expect(conn?.open_id).toBe("ou_test");
    const row = await env.DB.prepare("SELECT * FROM lark_connection").first<Record<string, unknown>>();
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("PLAINTEXT_APP_SECRET");
    expect(serialized).not.toContain("PLAINTEXT_ACCESS");
    expect(serialized).not.toContain("PLAINTEXT_REFRESH");
  });

  it("removes denied and expired authorization flows", async () => {
    for (const error of ["access_denied", "expired_token"]) {
      await resetDb();
      mockFetch(async (url, init) => {
        const body = new URLSearchParams(init?.body as string);
        if (body.get("action") === "begin") return jsonResponse({ device_code: `device-${error}`, interval: 5, expire_in: 600 });
        if (url.pathname.endsWith("/app/registration")) return jsonResponse({ client_id: "cli-x", client_secret: "secret-x" });
        if (url.pathname === "/oauth/v1/device_authorization") return jsonResponse({ device_code: "auth-x", interval: 5, expire_in: 240 });
        if (url.pathname === "/oauth/v3/token") return jsonResponse({ error });
        if (url.pathname === "/lark-cli/apis/scopes.json") return jsonResponse({ scopes: {} });
        throw new Error(`Unexpected fetch: ${url}`);
      });
      await startConnect(env, { brand: "feishu" });
      await setPollNow();
      await pollConnect(env);
      await setPollNow();
      const state = await pollConnect(env);
      expect(state.state).toBe("failed");
      expect(await loadFlow(env)).toBeNull();
    }
  });

  it("cancel removes the flow and disconnect wipes credentials with best-effort revoke", async () => {
    let revokeCalls = 0;
    mockFetch(async (url, init) => {
      const body = new URLSearchParams(init?.body as string);
      if (body.get("action") === "begin") return jsonResponse({ device_code: "device-7", interval: 5, expire_in: 600 });
      if (url.pathname === "/oauth/v1/revoke") {
        revokeCalls++;
        throw new Error("network revoke failure");
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await startConnect(env, { brand: "feishu" });
    await cancelConnect(env);
    expect(await loadFlow(env)).toBeNull();

    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      "INSERT INTO lark_connection (id,generation,status,brand,app_id,app_secret_enc,refresh_token_enc,created_at,updated_at) VALUES (1,1,'connected','feishu','app','v1.invalid.invalid','v1.invalid.invalid',?,?)",
    ).bind(now, now).run();
    await disconnect(env);
    expect(revokeCalls).toBe(0);
    const conn = await loadConnection(env);
    expect(conn?.status).toBe("disconnected");
    expect(conn?.app_id).toBeNull();
  });
});
