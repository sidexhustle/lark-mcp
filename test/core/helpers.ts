import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { vi } from "vitest";

export const testOrigin = "https://lark-mcp.test";

export async function resetDb(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_tokens"),
    env.DB.prepare("DELETE FROM oauth_grants"),
    env.DB.prepare("DELETE FROM oauth_codes"),
    env.DB.prepare("DELETE FROM oauth_clients"),
    env.DB.prepare("DELETE FROM web_sessions"),
    env.DB.prepare("DELETE FROM throttle"),
    env.DB.prepare("DELETE FROM lark_flow"),
    env.DB.prepare("DELETE FROM lark_connection"),
    env.DB.prepare("DELETE FROM settings"),
  ]);
}

export function testEnv(): Cloudflare.Env {
  return { ...env, ASSETS: { fetch: async () => new Response("{}") } } as unknown as Cloudflare.Env;
}

export function ctx() {
  return createExecutionContext();
}

export async function callWorker(path: string, init: RequestInit = {}, ip = "127.0.0.1"): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", ip);
  const execution = ctx();
  const response = await worker.fetch(new Request(testOrigin + path, { ...init, headers }), testEnv(), execution);
  await waitOnExecutionContext(execution);
  return response;
}

export function cookieFrom(response: Response): string {
  const setCookie = response.headers.get("Set-Cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

export function form(body: Record<string, string>, headers: HeadersInit = {}): RequestInit {
  const h = new Headers(headers);
  h.set("Content-Type", "application/x-www-form-urlencoded");
  h.set("Origin", testOrigin);
  return { method: "POST", headers: h, body: new URLSearchParams(body).toString() };
}

export async function setupPassword(password = "correct-horse-123"): Promise<string> {
  const response = await callWorker("/setup", form({
    setup_token: "test-setup-token-0123456789abcdef",
    password,
    confirm: password,
  }));
  const cookie = cookieFrom(response);
  return cookie || await login(password);
}

export async function login(password = "correct-horse-123"): Promise<string> {
  const response = await callWorker("/login", form({ password }));
  return cookieFrom(response);
}

export function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function mockFetch(handler: (url: URL, init?: RequestInit, request?: Request) => Promise<Response> | Response): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? input.toString());
    return await handler(url, init, request);
  });
}
