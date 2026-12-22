import type { Env } from "../env";
import { clientIp, HttpError, html, json, readForm, readJson, redirect, sameOrigin } from "../lib/http";
import { ipBucket } from "../lib/throttle";
import { cancelConnect, connectionView, disconnect, flowView, loadConnection, loadFlow, pollConnect, startConnect } from "../lark/connection";
import { isValidScope } from "../lark/scopes";
import { listAuthorizedClients, revokeClient } from "../oauth/tokens";
import {
  changePassword,
  checkPassword,
  clearSessionCookie,
  createSession,
  csrfValid,
  destroySession,
  getSession,
  isPasswordSet,
  passwordProblem,
  type Session,
  setInitialPassword,
} from "./auth";
import { dashboardPage, loginPage, type Notice, setupPage } from "./views";
import { safeEqual } from "../lib/crypto";

const NOTICES: Record<string, Notice> = {
  password_changed: { kind: "ok", text: "Password changed. Other sessions were signed out." },
  password_wrong: { kind: "error", text: "The current password is incorrect." },
  password_throttled: { kind: "error", text: "Too many attempts. Wait a few minutes and try again." },
  password_invalid: { kind: "error", text: "Enter a new password (up to 256 characters) and type it the same way twice." },
  welcome: { kind: "ok", text: "Password set. Next, connect your Lark account." },
};

function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") && next.length < 2000 ? next : "/";
}

function parseAddScopes(raw: string | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(/[\s,]+/).filter((s) => s && isValidScope(s)))].slice(0, 30);
}

async function ipAllowed(env: Env, request: Request, bucket: string): Promise<boolean> {
  const { success } = await env.RL_AUTH.limit({ key: `${bucket}:${ipBucket(clientIp(request))}` });
  return success;
}

/** Routes for the owner website. Returns null when the path is not a website route. */
export async function handleWeb(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  const origin = url.origin;
  const path = url.pathname;
  const method = request.method;

  if (path === "/" && (method === "GET" || method === "HEAD")) {
    if (!(await isPasswordSet(env))) return html(setupPage({ tokenConfigured: !!env.SETUP_TOKEN }));
    const session = await getSession(env, request);
    if (!session) {
      const next = url.search ? `/${url.search}` : undefined;
      return html(loginPage({ next }));
    }
    const [conn, flow, clients] = await Promise.all([loadConnection(env), loadFlow(env), listAuthorizedClients(env)]);
    const notice = NOTICES[url.searchParams.get("notice") ?? ""];
    return html(
      dashboardPage({
        origin,
        mcpUrl: `${origin}/mcp`,
        csrf: session.csrf,
        connection: connectionView(conn),
        flow: flowView(flow),
        clients,
        addScopes: parseAddScopes(url.searchParams.get("add_scopes")),
        notice,
      }),
    );
  }

  if (method === "POST" && (path === "/setup" || path === "/login" || path === "/logout" || path === "/password")) {
    if (!sameOrigin(request, origin)) return html(errorText("Cross-site request blocked."), 403);
    const form = await readForm(request);
    if (path === "/setup") return setup(request, env, form);
    if (path === "/login") return login(request, env, form);
    const session = await getSession(env, request);
    if (!session || !csrfValid(session, form.get("csrf"))) return redirect("/", 303);
    if (path === "/logout") {
      await destroySession(env, session);
      return redirect("/", 303, { "Set-Cookie": clearSessionCookie });
    }
    return password(request, env, session, form);
  }

  if (path.startsWith("/api/")) return api(request, env, ctx, url);
  return null;
}

function errorText(message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>Error</title><p>${message}</p>`;
}

async function setup(request: Request, env: Env, form: URLSearchParams): Promise<Response> {
  if (await isPasswordSet(env)) return redirect("/", 303);
  if (!env.SETUP_TOKEN) return html(setupPage({ tokenConfigured: false }), 503);
  if (!(await ipAllowed(env, request, "setup"))) return html(setupPage({ tokenConfigured: true, error: "Too many attempts. Wait a minute." }), 429);
  const token = form.get("setup_token") ?? "";
  if (!token || !safeEqual(token, env.SETUP_TOKEN)) return html(setupPage({ tokenConfigured: true, error: "Invalid setup token." }), 403);
  const pw = form.get("password");
  const problem = passwordProblem(pw, form.get("confirm"));
  if (problem) return html(setupPage({ tokenConfigured: true, error: problem }), 400);
  if (!(await setInitialPassword(env, pw!))) return redirect("/", 303);
  return redirect("/?notice=welcome", 303, { "Set-Cookie": await createSession(env) });
}

async function login(request: Request, env: Env, form: URLSearchParams): Promise<Response> {
  const next = safeNext(form.get("next"));
  if (!(await isPasswordSet(env))) return redirect("/", 303);
  if (!(await ipAllowed(env, request, "login"))) return html(loginPage({ error: "Too many attempts. Wait a minute.", next }), 429);
  const result = await checkPassword(env, request, form.get("password"));
  if (result === "throttled") return html(loginPage({ error: "Too many attempts. Wait a few minutes and try again.", next }), 429);
  if (result === "bad") return html(loginPage({ error: "Incorrect password.", next }), 401);
  return redirect(next, 303, { "Set-Cookie": await createSession(env) });
}

async function password(request: Request, env: Env, session: Session, form: URLSearchParams): Promise<Response> {
  if (!(await ipAllowed(env, request, "password"))) return redirect("/?notice=password_throttled", 303);
  const next = form.get("password");
  if (passwordProblem(next, form.get("confirm"))) return redirect("/?notice=password_invalid", 303);
  const current = await checkPassword(env, request, form.get("current"));
  if (current === "throttled") return redirect("/?notice=password_throttled", 303);
  if (current === "bad") return redirect("/?notice=password_wrong", 303);
  await changePassword(env, session, next!);
  return redirect("/?notice=password_changed", 303);
}

async function api(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const session = await getSession(env, request);
  if (!session) return json({ error: "Not signed in" }, 401);
  const path = url.pathname;
  if (path === "/api/status" && request.method === "GET") {
    const [conn, flow] = await Promise.all([loadConnection(env), loadFlow(env)]);
    return json({ connection: connectionView(conn), flow: flowView(flow) });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, { Allow: "POST" });
  if (!sameOrigin(request, url.origin) || !csrfValid(session, request.headers.get("X-CSRF-Token"))) {
    return json({ error: "Invalid or missing CSRF token" }, 403);
  }
  try {
    switch (path) {
      case "/api/lark/connect": {
        const body = (await readJson<Record<string, unknown>>(request, 8192)) ?? {};
        const extra = Array.isArray(body.add_scopes) ? body.add_scopes.filter((s): s is string => typeof s === "string" && isValidScope(s)).slice(0, 30) : [];
        const flow = await startConnect(env, {
          brand: typeof body.brand === "string" ? body.brand : undefined,
          reauthorize: body.reauthorize === true,
          includeOptIn: body.include_opt_in === true,
          extraScopes: extra,
        });
        return json({ flow });
      }
      case "/api/lark/poll":
        return json(await pollConnect(env));
      case "/api/lark/cancel":
        await cancelConnect(env);
        return json({ ok: true });
      case "/api/lark/disconnect":
        await disconnect(env);
        return json({ ok: true });
      case "/api/clients/revoke": {
        const body = (await readJson<Record<string, unknown>>(request, 4096)) ?? {};
        if (typeof body.client_id !== "string" || !body.client_id) return json({ error: "client_id is required" }, 400);
        await revokeClient(env, body.client_id);
        return json({ ok: true });
      }
      default:
        return json({ error: "Not found" }, 404);
    }
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    const message = e instanceof Error ? e.message : "Unexpected error";
    console.error("api error", path, message);
    return json({ error: message }, 502);
  }
}
