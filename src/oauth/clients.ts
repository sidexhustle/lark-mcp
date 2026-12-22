import type { Env } from "../env";
import { randomToken, safeEqual, sha256Hex } from "../lib/crypto";
import { nowSec } from "../lib/encoding";
import { countAttempts } from "../lib/throttle";

export type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface OAuthClient {
  client_id: string;
  kind: "dcr" | "cimd";
  secret_hash: string | null;
  auth_method: AuthMethod;
  client_name: string | null;
  client_uri: string | null;
  redirect_uris: string[];
  grant_types: string[];
  metadata_expires_at: number | null;
  created_at: number;
}

interface ClientRow extends Omit<OAuthClient, "redirect_uris" | "grant_types"> {
  redirect_uris: string;
  grant_types: string;
}

export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

const DENIED_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "about", "blob", "ftp", "ws", "wss", "filesystem", "view-source", "chrome", "chrome-extension", "moz-extension"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Returns an error message, or null when `uri` is an acceptable redirect URI. */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 2000) return "redirect URI must be a non-empty string (≤ 2000 chars)";
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return `invalid redirect URI: ${uri}`;
  }
  if (u.hash) return "redirect URI must not contain a fragment";
  if (u.username || u.password) return "redirect URI must not contain credentials";
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return u.hostname ? null : "redirect URI must have a host";
  if (scheme === "http") return LOOPBACK_HOSTS.has(u.hostname) ? null : "http redirect URIs are only allowed for loopback hosts (127.0.0.1, [::1], localhost)";
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) || DENIED_SCHEMES.has(scheme)) return `redirect URI scheme not allowed: ${scheme}`;
  return null;
}

/** Exact match, except that loopback http redirects may use any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !LOOPBACK_HOSTS.has(r.hostname)) return false;
  return registered.some((reg) => {
    try {
      const u = new URL(reg);
      return u.protocol === "http:" && u.hostname === r.hostname && u.pathname === r.pathname && u.search === r.search;
    } catch {
      return false;
    }
  });
}

/** Origin/scheme to add to the consent page's CSP form-action so the post-approval redirect is allowed. */
export function formActionSource(redirectUri: string): string {
  const u = new URL(redirectUri);
  return u.protocol === "http:" || u.protocol === "https:" ? u.origin : u.protocol;
}

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100);
  return s || null;
}

function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 500) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function rowToClient(row: ClientRow): OAuthClient {
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris), grant_types: JSON.parse(row.grant_types) };
}

// ------------------------------------------------------------------ dynamic client registration (RFC 7591)

/** Registrations allowed per source (IPv4 address or IPv6 /64) per day. */
const MAX_DCR_PER_SOURCE_PER_DAY = 20;
/** Never-authorized registrations kept; older ones are evicted instead of refusing new clients. */
const MAX_UNUSED_DCR = 200;

export async function registerClient(env: Env, body: unknown, source: string): Promise<Record<string, unknown>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new OAuthError("invalid_client_metadata", "Expected a JSON object");
  const m = body as Record<string, unknown>;
  const uris = m.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must contain 1–10 URIs");
  }
  for (const u of uris) {
    const p = redirectUriProblem(u);
    if (p) throw new OAuthError("invalid_redirect_uri", p);
  }
  const method = (m.token_endpoint_auth_method ?? "client_secret_basic") as string;
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
    throw new OAuthError("invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic");
  }
  const grantTypes = Array.isArray(m.grant_types) ? (m.grant_types as unknown[]) : ["authorization_code"];
  if (!grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")) {
    throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token grants are supported");
  }
  const responseTypes = Array.isArray(m.response_types) ? (m.response_types as unknown[]) : ["code"];
  if (!responseTypes.every((r) => r === "code")) throw new OAuthError("invalid_client_metadata", "Only the code response type is supported");

  const now = nowSec();
  const [count] = await countAttempts(env, [[`dcr:${source}`, 86_400]]);
  if (count! > MAX_DCR_PER_SOURCE_PER_DAY) {
    throw new OAuthError("temporarily_unavailable", "Too many client registrations from this network; try again tomorrow", 429);
  }

  const clientId = randomToken("lmcp_c_", 16);
  const secret = method === "none" ? null : randomToken("lmcp_cs_", 32);
  const name = cleanName(m.client_name);
  const clientUri = httpsUrl(m.client_uri);
  const grants = [...new Set(["authorization_code", "refresh_token", ...grantTypes.map(String)])];
  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, kind, secret_hash, auth_method, client_name, client_uri, redirect_uris, grant_types, metadata_expires_at, created_at)
     VALUES (?, 'dcr', ?, ?, ?, ?, ?, ?, NULL, ?)`,
  )
    .bind(clientId, secret ? await sha256Hex(secret) : null, method, name, clientUri, JSON.stringify(uris), JSON.stringify(grants), now)
    .run();
  // Bound storage by evicting the oldest registrations that never obtained a grant.
  await env.DB.prepare(
    `DELETE FROM oauth_clients WHERE client_id IN (
       SELECT c.client_id FROM oauth_clients c
       WHERE c.kind = 'dcr' AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)
       ORDER BY c.created_at DESC, c.client_id LIMIT -1 OFFSET ?)`,
  )
    .bind(MAX_UNUSED_DCR)
    .run();
  return {
    client_id: clientId,
    client_id_issued_at: now,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name ?? undefined,
    client_uri: clientUri ?? undefined,
    redirect_uris: uris,
    grant_types: grants,
    response_types: ["code"],
    token_endpoint_auth_method: method,
  };
}

// ------------------------------------------------------------------ client ID metadata documents

const CIMD_MAX_BYTES = 16_384;

export function isCimdClientId(id: string): boolean {
  return id.startsWith("https://");
}

function cimdUrlProblem(id: string): string | null {
  let u: URL;
  try {
    u = new URL(id);
  } catch {
    return "client_id is not a valid URL";
  }
  if (u.protocol !== "https:" || u.username || u.password || u.hash || (u.port && u.port !== "443")) return "client_id URL must be plain https";
  if (u.pathname === "/" || u.pathname === "") return "client_id URL must contain a path";
  if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || LOOPBACK_HOSTS.has(u.hostname) || !u.hostname.includes(".")) return "client_id URL must use a public DNS name";
  if (u.toString() !== id) return "client_id URL must be in normalized form";
  return null;
}

function cacheTtl(header: string | null): number {
  const m = /max-age=(\d+)/i.exec(header ?? "");
  const v = m ? Number(m[1]) : 3600;
  return Math.min(Math.max(v, 300), 86_400);
}

async function fetchCimd(clientId: string): Promise<{ meta: Record<string, unknown>; ttl: number }> {
  let res: Response;
  try {
    res = await fetch(clientId, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
  } catch (e) {
    throw new OAuthError("invalid_client", `Could not fetch client metadata: ${(e as Error).message}`);
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new OAuthError("invalid_client", `Client metadata document returned HTTP ${res.status}`);
  }
  const len = Number(res.headers.get("Content-Length") ?? "0");
  if (len > CIMD_MAX_BYTES) {
    await res.body?.cancel();
    throw new OAuthError("invalid_client", "Client metadata document is too large");
  }
  const reader = res.body!.getReader();
  let total = 0;
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > CIMD_MAX_BYTES) {
      await reader.cancel();
      throw new OAuthError("invalid_client", "Client metadata document is too large");
    }
    parts.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.byteLength;
  }
  const text = new TextDecoder().decode(buf);
  let meta: unknown;
  try {
    meta = JSON.parse(text);
  } catch {
    throw new OAuthError("invalid_client", "Client metadata document is not valid JSON");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new OAuthError("invalid_client", "Client metadata document must be a JSON object");
  return { meta: meta as Record<string, unknown>, ttl: cacheTtl(res.headers.get("Cache-Control")) };
}

async function resolveCimdClient(env: Env, clientId: string, allowFetch: boolean): Promise<OAuthClient> {
  const problem = cimdUrlProblem(clientId);
  if (problem) throw new OAuthError("invalid_client", problem);
  const now = nowSec();
  const cached = await env.DB.prepare("SELECT * FROM oauth_clients WHERE client_id = ? AND kind = 'cimd'").bind(clientId).first<ClientRow>();
  if (cached && (!allowFetch || (cached.metadata_expires_at ?? 0) > now)) return rowToClient(cached);
  if (!allowFetch) throw new OAuthError("invalid_client", "Unknown client");
  let doc: { meta: Record<string, unknown>; ttl: number };
  try {
    doc = await fetchCimd(clientId);
  } catch (e) {
    if (cached && now - (cached.metadata_expires_at ?? 0) < 7 * 86_400) return rowToClient(cached);
    throw e;
  }
  const meta = doc.meta;
  if (meta.client_id !== clientId) throw new OAuthError("invalid_client", "client_id in the metadata document does not match its URL");
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20) throw new OAuthError("invalid_client", "Metadata document must list redirect_uris");
  for (const u of uris) {
    const p = redirectUriProblem(u);
    if (p) throw new OAuthError("invalid_client", p);
  }
  const plural = Array.isArray(meta.token_endpoint_auth_methods_supported) ? (meta.token_endpoint_auth_methods_supported as unknown[]) : null;
  const singular = typeof meta.token_endpoint_auth_method === "string" ? meta.token_endpoint_auth_method : null;
  const supportsNone = plural ? plural.includes("none") : singular === null || singular === "none";
  if (!supportsNone) throw new OAuthError("invalid_client", "This server only supports public clients (token_endpoint_auth_method none) for metadata-document clients");
  const name = cleanName(meta.client_name) ?? new URL(clientId).hostname;
  const row: ClientRow = {
    client_id: clientId,
    kind: "cimd",
    secret_hash: null,
    auth_method: "none",
    client_name: name,
    client_uri: httpsUrl(meta.client_uri),
    redirect_uris: JSON.stringify(uris),
    grant_types: JSON.stringify(["authorization_code", "refresh_token"]),
    metadata_expires_at: now + doc.ttl,
    created_at: cached?.created_at ?? now,
  };
  await env.DB.prepare(
    `INSERT OR REPLACE INTO oauth_clients (client_id, kind, secret_hash, auth_method, client_name, client_uri, redirect_uris, grant_types, metadata_expires_at, created_at)
     VALUES (?, 'cimd', NULL, 'none', ?, ?, ?, ?, ?, ?)`,
  )
    .bind(row.client_id, row.client_name, row.client_uri, row.redirect_uris, row.grant_types, row.metadata_expires_at, row.created_at)
    .run();
  return rowToClient(row);
}

/**
 * Looks up a client. Metadata-document clients are (re)fetched at the authorization endpoint
 * (`allowFetch`), and served from the D1 cache at the token endpoint.
 */
export async function getClient(env: Env, clientId: unknown, allowFetch: boolean): Promise<OAuthClient> {
  if (typeof clientId !== "string" || !clientId || clientId.length > 500) throw new OAuthError("invalid_client", "client_id is required");
  if (isCimdClientId(clientId)) return resolveCimdClient(env, clientId, allowFetch);
  const row = await env.DB.prepare("SELECT * FROM oauth_clients WHERE client_id = ? AND kind = 'dcr'").bind(clientId).first<ClientRow>();
  if (!row) throw new OAuthError("invalid_client", "Unknown client", 401);
  return rowToClient(row);
}

/** Authenticates the client at the token/revocation endpoints. */
export async function authenticateClient(env: Env, request: Request, form: URLSearchParams): Promise<OAuthClient> {
  let id = form.get("client_id");
  let secret = form.get("client_secret");
  const header = request.headers.get("Authorization");
  if (header?.startsWith("Basic ")) {
    try {
      const decoded = atob(header.slice(6).trim());
      const i = decoded.indexOf(":");
      if (i < 0) throw new Error("bad");
      const bid = decodeURIComponent(decoded.slice(0, i));
      const bsecret = decodeURIComponent(decoded.slice(i + 1));
      if (id && id !== bid) throw new OAuthError("invalid_client", "client_id mismatch", 401);
      id = bid;
      secret = bsecret;
    } catch (e) {
      if (e instanceof OAuthError) throw e;
      throw new OAuthError("invalid_client", "Malformed Basic authorization", 401);
    }
  }
  const client = await getClient(env, id, false);
  if (client.auth_method === "none") return client;
  if (!secret || !client.secret_hash || !safeEqual(await sha256Hex(secret), client.secret_hash)) {
    throw new OAuthError("invalid_client", "Client authentication failed", 401);
  }
  return client;
}
