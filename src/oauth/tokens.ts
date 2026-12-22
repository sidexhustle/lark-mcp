import type { Env } from "../env";
import { pkceChallenge, randomToken, safeEqual, sha256Hex } from "../lib/crypto";
import { nowSec } from "../lib/encoding";
import { READ_SCOPE, WRITE_SCOPE } from "../mcp/registry";
import type { McpAuth } from "../mcp/server";
import type { OAuthClient } from "./clients";
import { OAuthError } from "./clients";

export const CODE_TTL = 600;
export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 90 * 86_400;
export const REFRESH_REUSE_GRACE = 30;
export const SCOPES = [READ_SCOPE, WRITE_SCOPE];

const ACCESS_PREFIX = "lmcp_at_";
const REFRESH_PREFIX = "lmcp_rt_";
const CODE_PREFIX = "lmcp_ac_";

/** Canonical resource identifier of the MCP endpoint. */
export const resourceFor = (origin: string): string => `${origin}/mcp`;

/** Accepts the canonical resource, the bare origin, or trailing-slash variants; returns the canonical form or null. */
export function normalizeResource(origin: string, value: string | null): string | null {
  if (value === null || value === "") return resourceFor(origin);
  const v = value.replace(/\/+$/, "");
  return v === origin || v === resourceFor(origin) ? resourceFor(origin) : null;
}

/** Standard scope clients use to ask for refresh tokens; refresh tokens are always issued here. */
export const OFFLINE_SCOPE = "offline_access";

/** Known scopes from a request (unknown ones ignored); defaults to all Lark scopes; keeps offline_access when asked. */
export function parseScopes(value: string | null): string[] {
  const requested = (value ?? "").split(/\s+/).filter(Boolean);
  const known = SCOPES.filter((s) => requested.includes(s));
  const result = known.length ? known : [...SCOPES];
  if (requested.includes(OFFLINE_SCOPE)) result.push(OFFLINE_SCOPE);
  return result;
}

export async function issueCode(
  env: Env,
  p: { clientId: string; redirectUri: string; codeChallenge: string; scope: string; resource: string },
): Promise<string> {
  const code = randomToken(CODE_PREFIX, 32);
  await env.DB.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(await sha256Hex(code), p.clientId, p.redirectUri, p.codeChallenge, p.scope, p.resource, nowSec() + CODE_TTL)
    .run();
  return code;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issueTokens(env: Env, grantId: string, scope: string, extra: D1PreparedStatement[] = []): Promise<TokenResponse> {
  const now = nowSec();
  const access = randomToken(ACCESS_PREFIX, 32);
  const refresh = randomToken(REFRESH_PREFIX, 32);
  const insert = "INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at, rotated_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)";
  await env.DB.batch([
    ...extra,
    env.DB.prepare(insert).bind(await sha256Hex(access), grantId, "access", now + ACCESS_TTL, now),
    env.DB.prepare(insert).bind(await sha256Hex(refresh), grantId, "refresh", now + REFRESH_TTL, now),
  ]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope };
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

export async function exchangeCode(
  env: Env,
  client: OAuthClient,
  p: { code: string | null; redirectUri: string | null; codeVerifier: string | null; resource: string | null; origin: string },
): Promise<TokenResponse> {
  if (!p.code || !p.codeVerifier) throw new OAuthError("invalid_request", "code and code_verifier are required");
  if (!VERIFIER.test(p.codeVerifier)) throw new OAuthError("invalid_grant", "Malformed code_verifier");
  // Atomic single use: the row is gone for any concurrent or later redemption.
  const row = await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *")
    .bind(await sha256Hex(p.code))
    .first<{ client_id: string; redirect_uri: string; code_challenge: string; scope: string; resource: string; expires_at: number }>();
  if (!row || row.expires_at < nowSec()) throw new OAuthError("invalid_grant", "Authorization code is invalid or expired");
  if (row.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Authorization code was issued to another client");
  if (p.redirectUri !== null && p.redirectUri !== row.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request");
  if (!safeEqual(await pkceChallenge(p.codeVerifier), row.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");
  if (p.resource !== null && normalizeResource(p.origin, p.resource) !== row.resource) throw new OAuthError("invalid_target", "resource does not match the authorization request");
  const grantId = randomToken("g_", 16);
  const grant = env.DB.prepare("INSERT INTO oauth_grants (id, client_id, scope, resource, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)").bind(
    grantId,
    client.client_id,
    row.scope,
    row.resource,
    nowSec(),
  );
  return issueTokens(env, grantId, row.scope, [grant]);
}

interface RefreshRow {
  grant_id: string;
  expires_at: number;
  rotated_at: number | null;
  client_id: string;
  scope: string;
  resource: string;
  revoked_at: number | null;
}

export async function refreshGrant(env: Env, client: OAuthClient, p: { refreshToken: string | null; resource: string | null; origin: string }): Promise<TokenResponse> {
  if (!p.refreshToken) throw new OAuthError("invalid_request", "refresh_token is required");
  const hash = await sha256Hex(p.refreshToken);
  const row = await env.DB.prepare(
    `SELECT t.grant_id, t.expires_at, t.rotated_at, g.client_id, g.scope, g.resource, g.revoked_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'refresh'`,
  )
    .bind(hash)
    .first<RefreshRow>();
  const now = nowSec();
  if (!row || row.revoked_at !== null || row.expires_at < now) throw new OAuthError("invalid_grant", "Refresh token is invalid, expired or revoked");
  if (row.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Refresh token was issued to another client");
  if (p.resource !== null && normalizeResource(p.origin, p.resource) !== row.resource) throw new OAuthError("invalid_target", "resource does not match the grant");
  const claim = await env.DB.prepare("UPDATE oauth_tokens SET rotated_at = ? WHERE token_hash = ? AND rotated_at IS NULL").bind(now, hash).run();
  if (claim.meta.changes !== 1) {
    const rotatedAt = (await env.DB.prepare("SELECT rotated_at FROM oauth_tokens WHERE token_hash = ?").bind(hash).first<{ rotated_at: number | null }>())?.rotated_at ?? 0;
    if (now - rotatedAt > REFRESH_REUSE_GRACE) {
      // Reuse of an old refresh token: assume theft and revoke the whole grant.
      await revokeGrant(env, row.grant_id);
      throw new OAuthError("invalid_grant", "Refresh token was already used; the authorization has been revoked");
    }
  }
  return issueTokens(env, row.grant_id, row.scope);
}

export async function revokeGrant(env: Env, grantId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowSec(), grantId),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE grant_id = ?").bind(grantId),
  ]);
}

/** RFC 7009: revokes the grant behind an access or refresh token owned by `client`. Unknown tokens are ignored. */
export async function revokeToken(env: Env, client: OAuthClient, token: string | null): Promise<void> {
  if (!token) return;
  const row = await env.DB.prepare(
    "SELECT t.grant_id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ?",
  )
    .bind(await sha256Hex(token))
    .first<{ grant_id: string; client_id: string }>();
  if (row && row.client_id === client.client_id) await revokeGrant(env, row.grant_id);
}

/** Revokes every grant of a client (dashboard "Revoke"); dynamically registered clients are deleted too. */
export async function revokeClient(env: Env, clientId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE client_id = ?)").bind(clientId),
    env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").bind(nowSec(), clientId),
    env.DB.prepare("DELETE FROM oauth_codes WHERE client_id = ?").bind(clientId),
    env.DB.prepare("DELETE FROM oauth_clients WHERE client_id = ? AND kind = 'dcr'").bind(clientId),
  ]);
}

/** Validates a bearer token for the MCP endpoint. */
export async function verifyAccessToken(env: Env, ctx: ExecutionContext, token: string, origin: string): Promise<McpAuth | null> {
  if (!token.startsWith(ACCESS_PREFIX) || token.length > 200) return null;
  const row = await env.DB.prepare(
    `SELECT t.expires_at, g.id AS grant_id, g.client_id, g.scope, g.resource, g.revoked_at, g.last_used_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.token_hash = ? AND t.kind = 'access'`,
  )
    .bind(await sha256Hex(token))
    .first<{ expires_at: number; grant_id: string; client_id: string; scope: string; resource: string; revoked_at: number | null; last_used_at: number | null }>();
  const now = nowSec();
  if (!row || row.expires_at < now || row.revoked_at !== null || row.resource !== resourceFor(origin)) return null;
  if (!row.last_used_at || now - row.last_used_at > 600) {
    ctx.waitUntil(env.DB.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").bind(now, row.grant_id).run().then(() => undefined, () => undefined));
  }
  return { grantId: row.grant_id, clientId: row.client_id, scopes: new Set(row.scope.split(" ")) };
}

export interface ClientGrantSummary {
  clientId: string;
  name: string;
  kind: "dcr" | "cimd";
  host?: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt?: number;
}

/** Active grants grouped by client, for the dashboard. */
export async function listAuthorizedClients(env: Env): Promise<ClientGrantSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT g.client_id, c.kind, c.client_name, c.client_uri, GROUP_CONCAT(g.scope, ' ') AS scopes, MIN(g.created_at) AS created_at, MAX(g.last_used_at) AS last_used_at
     FROM oauth_grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id
     WHERE g.revoked_at IS NULL AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id)
     GROUP BY g.client_id ORDER BY MAX(COALESCE(g.last_used_at, g.created_at)) DESC LIMIT 100`,
  ).all<{ client_id: string; kind: string | null; client_name: string | null; client_uri: string | null; scopes: string; created_at: number; last_used_at: number | null }>();
  return results.map((r) => {
    const kind = r.kind === "cimd" ? "cimd" : "dcr";
    let host: string | undefined;
    try {
      host = kind === "cimd" ? new URL(r.client_id).hostname : r.client_uri ? new URL(r.client_uri).hostname : undefined;
    } catch {
      host = undefined;
    }
    return {
      clientId: r.client_id,
      name: r.client_name ?? (kind === "cimd" ? (host ?? r.client_id) : "Unnamed client"),
      kind,
      host,
      scopes: [...new Set(r.scopes.split(" ").filter(Boolean))],
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at ?? undefined,
    };
  });
}
