import { runCron } from "./cron";
import type { Env } from "./env";
import { ConfigError } from "./lib/crypto";
import { clientIp, HttpError, html, json, text, withCors } from "./lib/http";
import { ipBucket } from "./lib/throttle";
import { handleMcpPost } from "./mcp/server";
import { verifyAccessToken } from "./oauth/tokens";
import {
  authorizationServerMetadata,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleRegister,
  handleRevoke,
  handleToken,
  mcpUnauthorized,
  protectedResourceMetadata,
} from "./oauth/routes";
import { handleWeb } from "./web/routes";
import { errorPage } from "./web/views";

const STATIC: Record<string, string> = {
  "/app.css": "public, max-age=300",
  "/app.js": "public, max-age=300",
  "/favicon.svg": "public, max-age=86400",
  "/robots.txt": "public, max-age=86400",
};

const PRM_PATHS = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);
const ASM_PATHS = new Set(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"]);

/** Browsers send Origin on cross-origin requests; reject malformed or non-web origins (DNS-rebinding guard). */
function originAllowed(request: Request): boolean {
  const o = request.headers.get("Origin");
  if (!o) return true;
  try {
    const u = new URL(o);
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

async function limited(env: Env, request: Request, bucket: string): Promise<boolean> {
  const { success } = await env.RL_API.limit({ key: `${bucket}:${ipBucket(clientIp(request))}` });
  return !success;
}

const tooMany = () => json({ error: "rate_limited", error_description: "Too many requests" }, 429, { "Retry-After": "60" });

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const origin = url.origin;
  const path = url.pathname;
  const method = request.method;

  if (PRM_PATHS.has(path) || ASM_PATHS.has(path)) {
    if (method === "OPTIONS") return withCors(new Response(null, { status: 204 }), request);
    if (method !== "GET" && method !== "HEAD") return withCors(json({ error: "method_not_allowed" }, 405, { Allow: "GET" }), request);
    return withCors(PRM_PATHS.has(path) ? protectedResourceMetadata(origin) : authorizationServerMetadata(origin), request);
  }

  if (path === "/mcp") {
    if (method === "OPTIONS") return withCors(new Response(null, { status: 204 }), request);
    if (!originAllowed(request)) return withCors(json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Forbidden origin" } }, 403), request);
    if (method !== "POST") return withCors(json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Use POST" } }, 405, { Allow: "POST" }), request);
    const header = request.headers.get("Authorization") ?? "";
    const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!token) {
      if (await limited(env, request, "mcp-anon")) return withCors(tooMany(), request);
      return withCors(mcpUnauthorized(origin, false), request);
    }
    const auth = await verifyAccessToken(env, ctx, token, origin);
    if (!auth) {
      if (await limited(env, request, "mcp-anon")) return withCors(tooMany(), request);
      return withCors(mcpUnauthorized(origin, true), request);
    }
    if (await limited(env, request, `mcp:${auth.grantId}`)) return withCors(tooMany(), request);
    return withCors(await handleMcpPost(request, env, ctx, auth, origin), request);
  }

  if (path === "/oauth/register" || path === "/oauth/token" || path === "/oauth/revoke") {
    if (method === "OPTIONS") return withCors(new Response(null, { status: 204 }), request);
    if (method !== "POST") return withCors(json({ error: "method_not_allowed" }, 405, { Allow: "POST" }), request);
    if (await limited(env, request, "oauth")) return withCors(tooMany(), request);
    const handler =
      path === "/oauth/register" ? handleRegister(request, env) : path === "/oauth/token" ? handleToken(request, env, origin) : handleRevoke(request, env);
    return withCors(await handler, request);
  }

  if (path === "/oauth/authorize") {
    if (method === "GET") return handleAuthorizeGet(request, env, origin);
    if (method === "POST") return handleAuthorizePost(request, env, origin);
    return text("Method not allowed", 405, { Allow: "GET, POST" });
  }

  if (path in STATIC && (method === "GET" || method === "HEAD")) {
    const asset = await env.ASSETS.fetch(new Request(url.toString(), { method }));
    const h = new Headers(asset.headers);
    h.set("Cache-Control", STATIC[path]!);
    h.set("X-Content-Type-Options", "nosniff");
    return new Response(asset.body, { status: asset.status, headers: h });
  }

  if (path === "/healthz") return text("ok");

  const web = await handleWeb(request, env, ctx, url);
  if (web) return web;
  return text("Not found", 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return text(e.message, e.status);
      if (e instanceof ConfigError) {
        console.error("configuration error", e.message);
        return html(errorPage("Server not configured", "The server is missing required configuration. See the deployment guide."), 503);
      }
      console.error("unhandled error", e instanceof Error ? e.message : String(e));
      return text("Internal error", 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env, ctx));
  },
} satisfies ExportedHandler<Env>;
