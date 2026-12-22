import type { Env } from "../env";
import { getKeys, signState, verifyState } from "../lib/crypto";
import { clientIp, HttpError, html, json, readForm, readJson, redirect } from "../lib/http";
import { ipBucket } from "../lib/throttle";
import { READ_SCOPE, WRITE_SCOPE } from "../mcp/registry";
import { checkPassword, createSession, csrfValid, getSession, isPasswordSet } from "../web/auth";
import { consentPage, errorPage } from "../web/views";
import { authenticateClient, formActionSource, getClient, OAuthError, type OAuthClient, redirectUriMatches, registerClient } from "./clients";
import { exchangeCode, issueCode, normalizeResource, OFFLINE_SCOPE, parseScopes, refreshGrant, resourceFor, revokeToken, SCOPES } from "./tokens";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

export function protectedResourceMetadata(origin: string): Response {
  return json(
    {
      resource: resourceFor(origin),
      authorization_servers: [origin],
      scopes_supported: SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "Lark MCP",
      resource_documentation: "https://github.com/sidexhustle/lark-mcp",
    },
    200,
    { "Cache-Control": "public, max-age=3600" },
  );
}

export function authorizationServerMetadata(origin: string): Response {
  return json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: [...SCOPES, OFFLINE_SCOPE],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
      service_documentation: "https://github.com/sidexhustle/lark-mcp",
    },
    200,
    { "Cache-Control": "public, max-age=3600" },
  );
}

/** 401 for the MCP endpoint, pointing clients at the protected resource metadata. */
export function mcpUnauthorized(origin: string, tokenPresented: boolean): Response {
  const params = [`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`, `scope="${SCOPES.join(" ")}"`];
  if (tokenPresented) params.push('error="invalid_token"', 'error_description="The access token is invalid or expired"');
  return json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized: sign in with OAuth" } },
    401,
    { "WWW-Authenticate": `Bearer ${params.join(", ")}` },
  );
}

function oauthErrorResponse(e: OAuthError): Response {
  const headers: Record<string, string> = { ...NO_STORE };
  if (e.status === 401) headers["WWW-Authenticate"] = 'Basic realm="lark-mcp"';
  return json({ error: e.error, error_description: e.description }, e.status, headers);
}

export async function handleRegister(request: Request, env: Env): Promise<Response> {
  try {
    const body = await readJson(request, 16_384);
    return json(await registerClient(env, body, ipBucket(clientIp(request))), 201, NO_STORE);
  } catch (e) {
    if (e instanceof OAuthError) return oauthErrorResponse(e);
    if (e instanceof HttpError) return oauthErrorResponse(new OAuthError("invalid_client_metadata", e.message, e.status));
    throw e;
  }
}

// ------------------------------------------------------------------ authorization endpoint

interface AuthzRequest {
  c: string; // client_id
  r: string; // redirect_uri
  s: string | null; // state
  cc: string; // code_challenge
  sc: string; // requested scopes
  rs: string; // resource
}

function withParams(uri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

function errorRedirect(origin: string, redirectUri: string, state: string | null, error: string, description: string): Response {
  return redirect(withParams(redirectUri, { error, error_description: description, state, iss: origin }), 303);
}

function hostOf(uri: string): string {
  const u = new URL(uri);
  return u.protocol === "http:" || u.protocol === "https:" ? u.host : u.protocol;
}

function clientHost(client: OAuthClient): string | undefined {
  try {
    if (client.kind === "cimd") return new URL(client.client_id).hostname;
    return client.client_uri ? new URL(client.client_uri).hostname : undefined;
  } catch {
    return undefined;
  }
}

async function renderConsent(
  env: Env,
  request: Request,
  client: OAuthClient,
  req: AuthzRequest,
  requestToken: string,
  error?: string,
  status = 200,
  extraHeaders?: HeadersInit,
): Promise<Response> {
  const session = await getSession(env, request);
  const body = consentPage({
    clientName: client.client_name ?? clientHost(client) ?? "Unnamed client",
    clientId: client.client_id,
    clientKind: client.kind,
    clientHost: clientHost(client),
    redirectUri: req.r,
    redirectHost: hostOf(req.r),
    requestToken,
    csrf: session?.csrf,
    needsPassword: !session,
    writeRequested: req.sc.split(" ").includes(WRITE_SCOPE),
    error,
  });
  return html(body, status, { formAction: [formActionSource(req.r)] }, extraHeaders);
}

const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;

export async function handleAuthorizeGet(request: Request, env: Env, origin: string): Promise<Response> {
  const q = new URL(request.url).searchParams;
  if (!(await isPasswordSet(env))) return html(errorPage("Not set up", "Finish the lark-mcp setup on its website first."), 400);
  let client: OAuthClient;
  try {
    client = await getClient(env, q.get("client_id"), true);
  } catch (e) {
    const msg = e instanceof OAuthError ? e.description : "Unknown client";
    return html(errorPage("Unknown application", `The application could not be identified: ${msg}`), 400);
  }
  let redirectUri = q.get("redirect_uri");
  if (!redirectUri && client.redirect_uris.length === 1) redirectUri = client.redirect_uris[0]!;
  if (!redirectUri || !redirectUriMatches(client.redirect_uris, redirectUri)) {
    return html(errorPage("Invalid redirect", "The application sent a redirect address that it did not register. Nothing was authorized."), 400);
  }
  const state = q.get("state");
  if (state !== null && state.length > 2048) return errorRedirect(origin, redirectUri, null, "invalid_request", "state is too long");
  if (q.get("response_type") !== "code") return errorRedirect(origin, redirectUri, state, "unsupported_response_type", "Only response_type=code is supported");
  const challenge = q.get("code_challenge");
  if (!challenge || q.get("code_challenge_method") !== "S256" || !CHALLENGE.test(challenge)) {
    return errorRedirect(origin, redirectUri, state, "invalid_request", "PKCE with code_challenge_method=S256 is required");
  }
  const resource = normalizeResource(origin, q.get("resource"));
  if (!resource) return errorRedirect(origin, redirectUri, state, "invalid_target", "Unknown resource");
  const req: AuthzRequest = { c: client.client_id, r: redirectUri, s: state, cc: challenge, sc: parseScopes(q.get("scope")).join(" "), rs: resource };
  const token = await signState(await getKeys(env), req, 15 * 60);
  return renderConsent(env, request, client, req, token);
}

export async function handleAuthorizePost(request: Request, env: Env, origin: string): Promise<Response> {
  const form = await readForm(request);
  const token = form.get("request") ?? "";
  const req = await verifyState<AuthzRequest>(await getKeys(env), token);
  if (!req) return html(errorPage("Request expired", "This authorization request expired. Start the connection again from your application."), 400);
  let client: OAuthClient;
  try {
    client = await getClient(env, req.c, false);
  } catch {
    return html(errorPage("Unknown application", "The application is no longer registered. Start the connection again."), 400);
  }
  if (!redirectUriMatches(client.redirect_uris, req.r)) return html(errorPage("Invalid redirect", "The redirect address is no longer registered."), 400);

  // Denying needs no authentication: it only sends the registered client an access_denied error.
  if (form.get("decision") !== "approve") {
    return redirect(withParams(req.r, { error: "access_denied", error_description: "The owner denied the request", state: req.s, iss: origin }), 303);
  }

  let setCookie: string | undefined;
  const session = await getSession(env, request);
  if (session) {
    if (!csrfValid(session, form.get("csrf"))) return renderConsent(env, request, client, req, token, "Your session changed. Please try again.", 400);
  } else {
    const { success } = await env.RL_AUTH.limit({ key: `authz:${ipBucket(clientIp(request))}` });
    const result = success ? await checkPassword(env, request, form.get("password")) : "throttled";
    if (result === "throttled") return renderConsent(env, request, client, req, token, "Too many attempts. Wait a few minutes and try again.", 429);
    if (result === "bad") return renderConsent(env, request, client, req, token, "Incorrect password.", 200);
    setCookie = await createSession(env);
  }
  const extra = setCookie ? { "Set-Cookie": setCookie } : undefined;
  const requested = req.sc.split(" ");
  const scopes = [
    READ_SCOPE,
    ...(requested.includes(WRITE_SCOPE) && form.get("allow_write") === "1" ? [WRITE_SCOPE] : []),
    ...(requested.includes(OFFLINE_SCOPE) ? [OFFLINE_SCOPE] : []),
  ];
  const code = await issueCode(env, { clientId: client.client_id, redirectUri: req.r, codeChallenge: req.cc, scope: scopes.join(" "), resource: req.rs });
  return redirect(withParams(req.r, { code, state: req.s, iss: origin }), 303, extra);
}

// ------------------------------------------------------------------ token & revocation endpoints

async function readTokenForm(request: Request): Promise<URLSearchParams> {
  const type = (request.headers.get("Content-Type") ?? "").toLowerCase();
  if (type.startsWith("application/json")) {
    const body = await readJson<Record<string, unknown>>(request, 16_384);
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(body ?? {})) if (typeof v === "string") p.set(k, v);
    return p;
  }
  return readForm(request, 16_384);
}

export async function handleToken(request: Request, env: Env, origin: string): Promise<Response> {
  try {
    const form = await readTokenForm(request);
    const client = await authenticateClient(env, request, form);
    const grantType = form.get("grant_type");
    let tokens;
    if (grantType === "authorization_code") {
      tokens = await exchangeCode(env, client, {
        code: form.get("code"),
        redirectUri: form.get("redirect_uri"),
        codeVerifier: form.get("code_verifier"),
        resource: form.get("resource"),
        origin,
      });
    } else if (grantType === "refresh_token") {
      tokens = await refreshGrant(env, client, { refreshToken: form.get("refresh_token"), resource: form.get("resource"), origin });
    } else {
      throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
    }
    return json(tokens, 200, NO_STORE);
  } catch (e) {
    if (e instanceof OAuthError) return oauthErrorResponse(e);
    if (e instanceof HttpError) return oauthErrorResponse(new OAuthError("invalid_request", e.message, e.status));
    throw e;
  }
}

export async function handleRevoke(request: Request, env: Env): Promise<Response> {
  try {
    const form = await readTokenForm(request);
    const client = await authenticateClient(env, request, form);
    await revokeToken(env, client, form.get("token"));
    return json({}, 200, NO_STORE);
  } catch (e) {
    if (e instanceof OAuthError) return oauthErrorResponse(e);
    if (e instanceof HttpError) return oauthErrorResponse(new OAuthError("invalid_request", e.message, e.status));
    throw e;
  }
}
