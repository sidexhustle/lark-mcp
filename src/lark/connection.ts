import type { Env } from "../env";
import { decrypt, encrypt, getKeys, randomToken, type Keys } from "../lib/crypto";
import { nowSec } from "../lib/encoding";
import {
  beginAppRegistration,
  beginUserAuthorization,
  fetchTenantToken,
  fetchUserInfo,
  pollAppRegistration,
  pollUserAuthorization,
  refreshUserToken,
  revokeUserToken,
  type DeviceStart,
} from "./auth";
import { BRANDS, parseBrand } from "./brand";
import { buildScopeRequest, OPT_IN_SCOPES, recommendedUserScopes } from "./scopes";
import { type Brand, LarkNotConnectedError } from "./types";

export type ConnStatus = "disconnected" | "app_only" | "connected" | "reauth_required";

export interface ConnectionRow {
  id: number;
  generation: number;
  status: ConnStatus;
  brand: Brand;
  app_id: string | null;
  app_secret_enc: string | null;
  open_id: string | null;
  user_name: string | null;
  email: string | null;
  avatar_url: string | null;
  tenant_key: string | null;
  access_token_enc: string | null;
  access_expires_at: number | null;
  refresh_token_enc: string | null;
  refresh_expires_at: number | null;
  scope: string | null;
  authorized_at: number | null;
  last_refresh_at: number | null;
  last_error: string | null;
  lease_id: string | null;
  lease_until: number | null;
  tat_enc: string | null;
  tat_expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface FlowRow {
  id: number;
  kind: "register" | "authorize";
  generation: number;
  brand: Brand;
  poll_brand: Brand;
  switched: number;
  device_code_enc: string;
  user_code: string | null;
  verification_url: string;
  interval_s: number;
  next_poll_at: number;
  expires_at: number;
  scope: string | null;
  created_at: number;
}

const AAD = {
  appSecret: "lark:app_secret",
  access: "lark:user_access_token",
  refresh: "lark:user_refresh_token",
  tat: "lark:tenant_access_token",
  device: "lark:device_code",
} as const;

/** Lark requires the user to re-consent 365 days after authorization. */
export const CONSENT_LIFETIME_SEC = 365 * 86_400;
const ACCESS_SKEW_SEC = 300;
const LEASE_SEC = 30;
const KEEPALIVE_THRESHOLD_SEC = 3 * 86_400;

export async function loadConnection(env: Env): Promise<ConnectionRow | null> {
  return env.DB.prepare("SELECT * FROM lark_connection WHERE id = 1").first<ConnectionRow>();
}

export async function loadFlow(env: Env): Promise<FlowRow | null> {
  return env.DB.prepare("SELECT * FROM lark_flow WHERE id = 1").first<FlowRow>();
}

// ------------------------------------------------------------------ views for the website

export interface ConnectionView {
  status: ConnStatus;
  brand: Brand;
  brandLabel: string;
  appId?: string;
  user?: { name?: string; openId?: string; email?: string; avatarUrl?: string };
  scopeCount: number;
  canSendAsUser: boolean;
  accessExpiresAt?: number;
  refreshExpiresAt?: number;
  consentExpiresAt?: number;
  lastRefreshAt?: number;
  lastError?: string;
}

export interface FlowView {
  kind: "register" | "authorize";
  verificationUrl: string;
  userCode?: string;
  expiresAt: number;
}

export function connectionView(conn: ConnectionRow | null): ConnectionView {
  if (!conn || conn.status === "disconnected") {
    const brand = conn?.brand ?? "lark";
    return { status: "disconnected", brand, brandLabel: BRANDS[brand].label, scopeCount: 0, canSendAsUser: false };
  }
  const scopes = (conn.scope ?? "").split(/\s+/).filter(Boolean);
  return {
    status: conn.status,
    brand: conn.brand,
    brandLabel: BRANDS[conn.brand].label,
    appId: conn.app_id ?? undefined,
    user: conn.open_id
      ? { name: conn.user_name ?? undefined, openId: conn.open_id, email: conn.email ?? undefined, avatarUrl: conn.avatar_url ?? undefined }
      : undefined,
    scopeCount: scopes.length,
    canSendAsUser: scopes.includes(OPT_IN_SCOPES[0]),
    accessExpiresAt: conn.access_expires_at ?? undefined,
    refreshExpiresAt: conn.refresh_expires_at ?? undefined,
    consentExpiresAt: conn.authorized_at ? conn.authorized_at + CONSENT_LIFETIME_SEC : undefined,
    lastRefreshAt: conn.last_refresh_at ?? undefined,
    lastError: conn.last_error ?? undefined,
  };
}

export function flowView(flow: FlowRow | null): FlowView | null {
  if (!flow || flow.expires_at <= nowSec()) return null;
  return { kind: flow.kind, verificationUrl: flow.verification_url, userCode: flow.user_code ?? undefined, expiresAt: flow.expires_at };
}

// ------------------------------------------------------------------ connect / poll / disconnect

export interface ConnectOptions {
  brand?: string;
  /** Re-run user authorization with the existing app instead of registering a new app. */
  reauthorize?: boolean;
  /** Also request opt-in scopes such as sending messages as the user. */
  includeOptIn?: boolean;
  /** Additional scopes (e.g. reported missing by a tool). */
  extraScopes?: string[];
}

interface RegisterPrefs {
  includeOptIn: boolean;
  extra: string[];
}

export async function startConnect(env: Env, opts: ConnectOptions): Promise<FlowView> {
  const keys = await getKeys(env);
  const conn = await loadConnection(env);
  const prefs: RegisterPrefs = { includeOptIn: !!opts.includeOptIn, extra: opts.extraScopes ?? [] };
  if (opts.reauthorize && conn?.app_id && conn.app_secret_enc && conn.status !== "disconnected") {
    return startAuthorization(env, keys, conn, prefs);
  }
  const brand = parseBrand(opts.brand);
  const start = await beginAppRegistration(brand);
  const now = nowSec();
  await writeFlow(env, keys, {
    kind: "register",
    generation: conn?.generation ?? 0,
    brand,
    poll_brand: "feishu",
    start,
    scope: JSON.stringify(prefs),
    now,
  });
  return { kind: "register", verificationUrl: start.verificationUrl, userCode: start.userCode, expiresAt: now + start.expiresInSec };
}

async function startAuthorization(env: Env, keys: Keys, conn: ConnectionRow, prefs: RegisterPrefs): Promise<FlowView> {
  const appSecret = await decrypt(keys, conn.app_secret_enc!, AAD.appSecret);
  const recommended = await recommendedUserScopes(conn.brand);
  const scope = buildScopeRequest(recommended, { includeOptIn: prefs.includeOptIn, previous: conn.scope, extra: prefs.extra });
  const start = await beginUserAuthorization(conn.brand, conn.app_id!, appSecret, scope);
  const now = nowSec();
  await writeFlow(env, keys, { kind: "authorize", generation: conn.generation, brand: conn.brand, poll_brand: conn.brand, start, scope, now });
  return { kind: "authorize", verificationUrl: start.verificationUrl, userCode: start.userCode, expiresAt: now + start.expiresInSec };
}

async function writeFlow(
  env: Env,
  keys: Keys,
  f: { kind: FlowRow["kind"]; generation: number; brand: Brand; poll_brand: Brand; start: DeviceStart; scope: string; now: number },
): Promise<void> {
  const deviceEnc = await encrypt(keys, f.start.deviceCode, AAD.device);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO lark_flow (id, kind, generation, brand, poll_brand, switched, device_code_enc, user_code, verification_url, interval_s, next_poll_at, expires_at, scope, created_at)
     VALUES (1, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      f.kind,
      f.generation,
      f.brand,
      f.poll_brand,
      deviceEnc,
      f.start.userCode ?? null,
      f.start.verificationUrl,
      f.start.intervalSec,
      f.now + f.start.intervalSec,
      f.now + f.start.expiresInSec,
      f.scope,
      f.now,
    )
    .run();
}

export type PollState =
  | { state: "idle" }
  | { state: "pending"; flow: FlowView; note?: string }
  | { state: "connected" }
  | { state: "failed"; message: string };

/**
 * Advances the pending flow by at most one upstream poll, honouring Lark's poll interval even when
 * several browser tabs poll concurrently.
 */
export async function pollConnect(env: Env): Promise<PollState> {
  const flow = await loadFlow(env);
  if (!flow) return { state: "idle" };
  const now = nowSec();
  if (flow.expires_at <= now) {
    await deleteFlow(env, flow);
    return { state: "failed", message: "The Lark confirmation expired. Start again." };
  }
  const pending: PollState = { state: "pending", flow: flowView(flow)! };
  if (flow.next_poll_at > now) return pending;
  const claim = await env.DB.prepare("UPDATE lark_flow SET next_poll_at = ? WHERE id = 1 AND created_at = ? AND next_poll_at = ?")
    .bind(now + flow.interval_s, flow.created_at, flow.next_poll_at)
    .run();
  if (claim.meta.changes !== 1) return pending;

  const keys = await getKeys(env);
  const deviceCode = await decrypt(keys, flow.device_code_enc, AAD.device);
  try {
    return flow.kind === "register" ? await advanceRegistration(env, keys, flow, deviceCode) : await advanceAuthorization(env, keys, flow, deviceCode);
  } catch (e) {
    // Transient upstream/network failure: keep the flow and let the next poll retry.
    return { state: "pending", flow: flowView(flow)!, note: (e as Error).message };
  }
}

async function slowDown(env: Env, flow: FlowRow): Promise<void> {
  const interval = Math.min(flow.interval_s + 5, 60);
  await env.DB.prepare("UPDATE lark_flow SET interval_s = ?, next_poll_at = ? WHERE id = 1 AND created_at = ?")
    .bind(interval, nowSec() + interval, flow.created_at)
    .run();
}

async function deleteFlow(env: Env, flow: FlowRow): Promise<void> {
  await env.DB.prepare("DELETE FROM lark_flow WHERE id = 1 AND created_at = ?").bind(flow.created_at).run();
}

function failure(kind: FlowRow["kind"], status: "denied" | "expired" | "error", message?: string): PollState {
  const what = kind === "register" ? "App creation" : "Authorization";
  if (status === "denied") return { state: "failed", message: `${what} was declined in Lark.` };
  if (status === "expired") return { state: "failed", message: `${what} expired. Start again.` };
  return { state: "failed", message: `${what} failed: ${message ?? "unknown error"}` };
}

async function advanceRegistration(env: Env, keys: Keys, flow: FlowRow, deviceCode: string): Promise<PollState> {
  let pollBrand = flow.poll_brand;
  let r = await pollAppRegistration(pollBrand, deviceCode, !flow.switched);
  if (r.status === "switch_brand") {
    pollBrand = r.brand;
    await env.DB.prepare("UPDATE lark_flow SET poll_brand = ?, switched = 1 WHERE id = 1 AND created_at = ?").bind(pollBrand, flow.created_at).run();
    r = await pollAppRegistration(pollBrand, deviceCode, false);
  }
  switch (r.status) {
    case "pending":
    case "switch_brand":
      return { state: "pending", flow: flowView(flow)! };
    case "slow_down":
      await slowDown(env, flow);
      return { state: "pending", flow: flowView(flow)! };
    case "denied":
    case "expired":
    case "error":
      await deleteFlow(env, flow);
      return failure("register", r.status, r.status === "error" ? r.message : undefined);
  }
  // App created: store credentials and immediately start user authorization.
  const now = nowSec();
  const conn = await loadConnection(env);
  if ((conn?.generation ?? 0) !== flow.generation) {
    await deleteFlow(env, flow);
    return { state: "failed", message: "The connection changed while the app was being created. Start again." };
  }
  const generation = flow.generation + 1;
  const appSecretEnc = await encrypt(keys, r.appSecret, AAD.appSecret);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO lark_connection (id, generation, status, brand, app_id, app_secret_enc, created_at, updated_at)
     VALUES (1, ?, 'app_only', ?, ?, ?, ?, ?)`,
  )
    .bind(generation, r.brand, r.appId, appSecretEnc, now, now)
    .run();
  const prefs = parsePrefs(flow.scope);
  const fresh = (await loadConnection(env))!;
  const view = await startAuthorization(env, keys, fresh, prefs);
  return { state: "pending", flow: view };
}

function parsePrefs(raw: string | null): RegisterPrefs {
  try {
    const p = JSON.parse(raw ?? "{}") as Partial<RegisterPrefs>;
    return { includeOptIn: !!p.includeOptIn, extra: Array.isArray(p.extra) ? p.extra.filter((s): s is string => typeof s === "string") : [] };
  } catch {
    return { includeOptIn: false, extra: [] };
  }
}

async function advanceAuthorization(env: Env, keys: Keys, flow: FlowRow, deviceCode: string): Promise<PollState> {
  const conn = await loadConnection(env);
  if (!conn || conn.generation !== flow.generation || !conn.app_id || !conn.app_secret_enc) {
    await deleteFlow(env, flow);
    return { state: "failed", message: "The Lark app is no longer configured. Start again." };
  }
  const appSecret = await decrypt(keys, conn.app_secret_enc, AAD.appSecret);
  const r = await pollUserAuthorization(conn.brand, conn.app_id, appSecret, deviceCode);
  switch (r.status) {
    case "pending":
    case "switch_brand":
      return { state: "pending", flow: flowView(flow)! };
    case "slow_down":
      await slowDown(env, flow);
      return { state: "pending", flow: flowView(flow)! };
    case "denied":
    case "expired":
    case "error":
      await deleteFlow(env, flow);
      return failure("authorize", r.status, r.status === "error" ? r.message : undefined);
  }
  const info = await fetchUserInfo(conn.brand, r.accessToken);
  const now = nowSec();
  const refreshExpires = r.refreshToken ? now + (r.refreshExpiresIn ?? 604_800) : now + r.expiresIn;
  const [accessEnc, refreshEnc] = await Promise.all([
    encrypt(keys, r.accessToken, AAD.access),
    r.refreshToken ? encrypt(keys, r.refreshToken, AAD.refresh) : Promise.resolve(null),
  ]);
  // Always start a new generation: late writes from refreshes that began before this
  // authorization (generation-guarded) are dropped instead of overwriting the new tokens.
  const res = await env.DB.prepare(
    `UPDATE lark_connection SET status = 'connected', generation = generation + 1, open_id = ?, user_name = ?, email = ?, avatar_url = ?, tenant_key = ?,
       access_token_enc = ?, access_expires_at = ?, refresh_token_enc = ?, refresh_expires_at = ?, scope = ?, authorized_at = ?,
       last_refresh_at = ?, last_error = NULL, lease_id = NULL, lease_until = NULL, tat_enc = NULL, tat_expires_at = NULL, updated_at = ?
     WHERE id = 1 AND generation = ?`,
  )
    .bind(
      info.open_id,
      info.name ?? info.en_name ?? null,
      info.email ?? info.enterprise_email ?? null,
      info.avatar_thumb ?? info.avatar_url ?? null,
      info.tenant_key ?? null,
      accessEnc,
      now + r.expiresIn,
      refreshEnc,
      refreshExpires,
      r.scope ?? flow.scope,
      now,
      now,
      now,
      flow.generation,
    )
    .run();
  await deleteFlow(env, flow);
  if (res.meta.changes !== 1) return { state: "failed", message: "The connection changed during authorization. Start again." };
  return { state: "connected" };
}

export async function cancelConnect(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM lark_flow WHERE id = 1").run();
}

/** Wipes the stored Lark credentials (after best-effort upstream revocation). */
export async function disconnect(env: Env): Promise<void> {
  const conn = await loadConnection(env);
  if (conn?.app_id && conn.app_secret_enc && conn.refresh_token_enc) {
    try {
      const keys = await getKeys(env);
      const secret = await decrypt(keys, conn.app_secret_enc, AAD.appSecret);
      const rt = await decrypt(keys, conn.refresh_token_enc, AAD.refresh);
      await revokeUserToken(conn.brand, conn.app_id, secret, rt, "refresh_token");
    } catch {
      // ignore
    }
  }
  const now = nowSec();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM lark_flow WHERE id = 1"),
    env.DB.prepare(
      `UPDATE lark_connection SET generation = generation + 1, status = 'disconnected', app_id = NULL, app_secret_enc = NULL, open_id = NULL, user_name = NULL,
         email = NULL, avatar_url = NULL, tenant_key = NULL, access_token_enc = NULL, access_expires_at = NULL, refresh_token_enc = NULL, refresh_expires_at = NULL,
         scope = NULL, authorized_at = NULL, last_refresh_at = NULL, last_error = NULL, lease_id = NULL, lease_until = NULL, tat_enc = NULL, tat_expires_at = NULL, updated_at = ?
       WHERE id = 1`,
    ).bind(now),
  ]);
}

// ------------------------------------------------------------------ tokens

function notConnected(conn: ConnectionRow | null): LarkNotConnectedError {
  if (!conn || conn.status === "disconnected" || conn.status === "app_only") {
    return new LarkNotConnectedError("Lark is not connected yet. Sign in to the lark-mcp website and click “Connect Lark”.");
  }
  return new LarkNotConnectedError(
    `Lark authorization must be renewed${conn.last_error ? ` (${conn.last_error})` : ""}. Sign in to the lark-mcp website and click “Reauthorize”.`,
  );
}

export interface UserToken {
  token: string;
  conn: ConnectionRow;
}

/**
 * Returns a valid user access token, refreshing it when it expires within 5 minutes (or when
 * `force` is set after Lark rejected it). Refresh tokens are single-use, so refreshes are
 * serialised with a D1 lease and persisted under `waitUntil` so a client disconnect cannot lose them.
 */
export async function getUserAccessToken(env: Env, ctx: ExecutionContext, opts: { force?: boolean; rejected?: string } = {}): Promise<UserToken> {
  const keys = await getKeys(env);
  let conn = await loadConnection(env);
  if (!conn || conn.status !== "connected" || !conn.access_token_enc) throw notConnected(conn);
  const now = nowSec();
  if (!opts.force && (conn.access_expires_at ?? 0) - now > ACCESS_SKEW_SEC) {
    return { token: await decrypt(keys, conn.access_token_enc, AAD.access), conn };
  }
  const deadline = Date.now() + 20_000;
  for (;;) {
    const leaseId = randomToken("", 12);
    const t = nowSec();
    const acquired = await env.DB.prepare(
      "UPDATE lark_connection SET lease_id = ?, lease_until = ? WHERE id = 1 AND generation = ? AND status = 'connected' AND (lease_until IS NULL OR lease_until < ?)",
    )
      .bind(leaseId, t + LEASE_SEC, conn.generation, t)
      .run();
    if (acquired.meta.changes === 1) {
      const current = (await loadConnection(env))!;
      const currentToken = current.access_token_enc ? await decrypt(keys, current.access_token_enc, AAD.access) : "";
      const valid = !!currentToken && (current.access_expires_at ?? 0) - t > ACCESS_SKEW_SEC;
      // Not forced: refresh only when expiring. Forced after a rejection: skip if someone already replaced
      // the rejected token. Forced without a rejected token (cron keep-alive): always refresh.
      const reuse = !opts.force ? valid : opts.rejected ? valid && currentToken !== opts.rejected : false;
      if (reuse) {
        await releaseLease(env, leaseId);
        return { token: currentToken, conn: current };
      }
      const work = refreshLocked(env, keys, current, leaseId);
      ctx.waitUntil(work.catch(() => undefined));
      return work;
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for a concurrent Lark token refresh");
    await new Promise((r) => setTimeout(r, 400));
    const latest = await loadConnection(env);
    if (!latest || latest.status !== "connected" || !latest.access_token_enc) throw notConnected(latest);
    const token = await decrypt(keys, latest.access_token_enc, AAD.access);
    if ((latest.access_expires_at ?? 0) - nowSec() > 60 && token !== opts.rejected && latest.last_refresh_at !== conn.last_refresh_at) {
      return { token, conn: latest };
    }
    conn = latest;
  }
}

async function releaseLease(env: Env, leaseId: string): Promise<void> {
  await env.DB.prepare("UPDATE lark_connection SET lease_id = NULL, lease_until = NULL WHERE id = 1 AND lease_id = ?").bind(leaseId).run();
}

async function refreshLocked(env: Env, keys: Keys, conn: ConnectionRow, leaseId: string): Promise<UserToken> {
  const now = nowSec();
  if (!conn.refresh_token_enc || (conn.refresh_expires_at ?? 0) <= now) {
    await markReauth(env, conn, "the refresh token expired");
    throw notConnected({ ...conn, status: "reauth_required", last_error: "the refresh token expired" });
  }
  const [appSecret, refreshToken] = await Promise.all([
    decrypt(keys, conn.app_secret_enc!, AAD.appSecret),
    decrypt(keys, conn.refresh_token_enc, AAD.refresh),
  ]);
  const r = await refreshUserToken(conn.brand, conn.app_id!, appSecret, refreshToken);
  if (!r.ok) {
    if (r.permanent) {
      const reason = r.code === 20037 ? "the 365-day authorization period ended" : `refresh rejected by Lark (${r.code ?? "error"}: ${r.message})`;
      await markReauth(env, conn, reason);
      throw notConnected({ ...conn, status: "reauth_required", last_error: reason });
    }
    await env.DB.prepare("UPDATE lark_connection SET last_error = ?, lease_id = NULL, lease_until = NULL, updated_at = ? WHERE id = 1 AND lease_id = ?")
      .bind(r.message.slice(0, 300), now, leaseId)
      .run();
    throw new Error(`Could not refresh the Lark token: ${r.message}`);
  }
  const t = r.tokens;
  const [accessEnc, refreshEnc] = await Promise.all([
    encrypt(keys, t.accessToken, AAD.access),
    t.refreshToken ? encrypt(keys, t.refreshToken, AAD.refresh) : Promise.resolve(conn.refresh_token_enc),
  ]);
  const refreshExpires = t.refreshToken ? now + (t.refreshExpiresIn ?? 604_800) : conn.refresh_expires_at;
  // Persist even if the lease expired meanwhile: we hold the only valid refresh token now.
  await env.DB.prepare(
    `UPDATE lark_connection SET access_token_enc = ?, access_expires_at = ?, refresh_token_enc = ?, refresh_expires_at = ?, scope = COALESCE(?, scope),
       last_refresh_at = ?, last_error = NULL, status = 'connected', lease_id = NULL, lease_until = NULL, updated_at = ?
     WHERE id = 1 AND generation = ?`,
  )
    .bind(accessEnc, now + t.expiresIn, refreshEnc, refreshExpires, t.scope ?? null, now, now, conn.generation)
    .run();
  const updated = (await loadConnection(env))!;
  return { token: t.accessToken, conn: updated };
}

async function markReauth(env: Env, conn: ConnectionRow, reason: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE lark_connection SET status = 'reauth_required', last_error = ?, lease_id = NULL, lease_until = NULL, updated_at = ? WHERE id = 1 AND generation = ?",
  )
    .bind(reason.slice(0, 300), nowSec(), conn.generation)
    .run();
}

/** Returns a tenant (bot) access token for the connected app, cached encrypted in D1. */
export async function getTenantAccessToken(env: Env, force = false): Promise<UserToken> {
  const keys = await getKeys(env);
  const conn = await loadConnection(env);
  if (!conn || !conn.app_id || !conn.app_secret_enc || conn.status === "disconnected") throw notConnected(conn);
  const now = nowSec();
  if (!force && conn.tat_enc && (conn.tat_expires_at ?? 0) - now > ACCESS_SKEW_SEC) {
    return { token: await decrypt(keys, conn.tat_enc, AAD.tat), conn };
  }
  const secret = await decrypt(keys, conn.app_secret_enc, AAD.appSecret);
  const { token, expiresIn } = await fetchTenantToken(conn.brand, conn.app_id, secret);
  await env.DB.prepare("UPDATE lark_connection SET tat_enc = ?, tat_expires_at = ? WHERE id = 1 AND generation = ?")
    .bind(await encrypt(keys, token, AAD.tat), now + expiresIn, conn.generation)
    .run();
  return { token, conn };
}

/** Cron: refresh before the (≈7 day) refresh token lapses. */
export async function keepAlive(env: Env, ctx: ExecutionContext): Promise<string> {
  const conn = await loadConnection(env);
  if (!conn || conn.status !== "connected") return `skip (${conn?.status ?? "no connection"})`;
  const now = nowSec();
  if ((conn.refresh_expires_at ?? 0) - now > KEEPALIVE_THRESHOLD_SEC && (conn.access_expires_at ?? 0) > now) return "fresh";
  await getUserAccessToken(env, ctx, { force: true });
  return "refreshed";
}
