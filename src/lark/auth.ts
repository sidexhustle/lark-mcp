/**
 * Lark accounts protocols used to connect this server, mirroring the official lark-cli:
 *  - app registration device flow ("PersonalAgent" app, no manual App ID/Secret),
 *  - user authorization device flow (no redirect URL needs to be configured),
 *  - token refresh and tenant token issuance on the unified `/oauth/v3/token` endpoint.
 */
import { BRANDS } from "./brand";
import type { Brand } from "./types";

const TIMEOUT_MS = 15_000;

export interface DeviceStart {
  deviceCode: string;
  userCode?: string;
  verificationUrl: string;
  intervalSec: number;
  expiresInSec: number;
}

export type DevicePoll<T> =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "error"; message: string }
  | { status: "switch_brand"; brand: Brand }
  | ({ status: "ok" } & T);

export interface RegisteredApp {
  appId: string;
  appSecret: string;
  brand: Brand;
  openId?: string;
}

export interface TokenSet {
  accessToken: string;
  expiresIn: number;
  refreshToken?: string;
  refreshExpiresIn?: number;
  scope?: string;
}

export interface LarkUserInfo {
  open_id: string;
  union_id?: string;
  user_id?: string;
  name?: string;
  en_name?: string;
  email?: string;
  enterprise_email?: string;
  avatar_url?: string;
  avatar_thumb?: string;
  tenant_key?: string;
}

type Json = Record<string, any>;

async function postForm(url: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...headers },
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, body: await parseJson(res) };
}

async function postJson(url: string, payload: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Accept: "application/json" },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, body: await parseJson(res) };
}

async function parseJson(res: Response): Promise<Json> {
  const text = await res.text();
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as Json) : {};
  } catch {
    return { error: "invalid_response", error_description: `HTTP ${res.status}: non-JSON response` };
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const int = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback);
const errorText = (b: Json): string => str(b.error_description) || str(b.msg) || str(b.error) || "Unknown error";

function classifyDeviceError<T>(body: Json): DevicePoll<T> {
  switch (str(body.error)) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow_down" };
    case "access_denied":
      return { status: "denied" };
    case "expired_token":
    case "invalid_grant":
      return { status: "expired" };
    default:
      return { status: "error", message: errorText(body) };
  }
}

// ---------------------------------------------------------------- app registration

/**
 * Starts the official app registration flow. The protocol always bootstraps on Feishu; `brand`
 * only selects the host of the confirmation page the user opens.
 */
export async function beginAppRegistration(brand: Brand): Promise<DeviceStart> {
  const { status, body } = await postForm(`${BRANDS.feishu.accounts}/oauth/v1/app/registration`, {
    action: "begin",
    archetype: "PersonalAgent",
    auth_method: "client_secret",
    request_user_info: "open_id tenant_brand",
  });
  if (status >= 400 || body.error || !str(body.device_code)) {
    throw new Error(`Lark app registration failed: ${errorText(body)}`);
  }
  const userCode = str(body.user_code);
  const page = new URL(`${BRANDS[brand].open}/page/launcher`);
  if (userCode) page.searchParams.set("user_code", userCode);
  let verificationUrl = page.toString();
  const complete = str(body.verification_uri_complete);
  if (!userCode && complete.startsWith("https://")) verificationUrl = complete;
  return {
    deviceCode: str(body.device_code),
    userCode,
    verificationUrl,
    intervalSec: int(body.interval, 5),
    expiresInSec: int(body.expire_in, int(body.expires_in, 600)),
  };
}

export async function pollAppRegistration(pollBrand: Brand, deviceCode: string, allowSwitch: boolean): Promise<DevicePoll<RegisteredApp>> {
  const { body } = await postForm(`${BRANDS[pollBrand].accounts}/oauth/v1/app/registration`, {
    action: "poll",
    device_code: deviceCode,
  });
  const userInfo = (body.user_info ?? {}) as Json;
  const tenantBrand = str(userInfo.tenant_brand).toLowerCase();
  const reported: Brand | undefined = tenantBrand === "lark" ? "lark" : tenantBrand === "feishu" ? "feishu" : undefined;
  if (allowSwitch && reported && reported !== pollBrand) return { status: "switch_brand", brand: reported };
  if (!str(body.error)) {
    const appId = str(body.client_id);
    const appSecret = str(body.client_secret);
    if (appId && appSecret) {
      if (reported && reported !== pollBrand) return { status: "error", message: "Registration returned a contradictory tenant brand" };
      return { status: "ok", appId, appSecret, brand: pollBrand, openId: str(userInfo.open_id) || undefined };
    }
    return { status: "pending" };
  }
  return classifyDeviceError(body);
}

// ---------------------------------------------------------------- user authorization

export async function beginUserAuthorization(brand: Brand, appId: string, appSecret: string, scope: string): Promise<DeviceStart> {
  const { status, body } = await postForm(
    `${BRANDS[brand].accounts}/oauth/v1/device_authorization`,
    { client_id: appId, scope },
    { Authorization: `Basic ${btoa(`${appId}:${appSecret}`)}` },
  );
  if (status >= 400 || body.error || !str(body.device_code)) {
    throw new Error(`Lark authorization request failed: ${errorText(body)}`);
  }
  return {
    deviceCode: str(body.device_code),
    userCode: str(body.user_code) || undefined,
    verificationUrl: str(body.verification_uri_complete) || str(body.verification_uri),
    intervalSec: int(body.interval, 5),
    expiresInSec: int(body.expires_in, 240),
  };
}

export async function pollUserAuthorization(brand: Brand, appId: string, appSecret: string, deviceCode: string): Promise<DevicePoll<TokenSet>> {
  const { body } = await postForm(`${BRANDS[brand].accounts}/oauth/v3/token`, {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: deviceCode,
    client_id: appId,
    client_secret: appSecret,
  });
  if (!str(body.error) && str(body.access_token)) return { status: "ok", ...tokenSet(body) };
  if (!str(body.error)) return { status: "pending" };
  return classifyDeviceError(body);
}

function tokenSet(body: Json): TokenSet {
  return {
    accessToken: str(body.access_token),
    expiresIn: int(body.expires_in, 7200),
    refreshToken: str(body.refresh_token) || undefined,
    refreshExpiresIn: typeof body.refresh_token_expires_in === "number" ? int(body.refresh_token_expires_in, 604_800) : undefined,
    scope: str(body.scope) || undefined,
  };
}

// ---------------------------------------------------------------- refresh / tenant token

/** Lark codes meaning the refresh token or app credentials can never work again. */
const PERMANENT_REFRESH_CODES = new Set([20026, 20037, 20064, 20073, 99991543, 10014]);

export type RefreshResult = { ok: true; tokens: TokenSet } | { ok: false; permanent: boolean; code?: number; message: string };

export async function refreshUserToken(brand: Brand, appId: string, appSecret: string, refreshToken: string): Promise<RefreshResult> {
  let res: { status: number; body: Json };
  try {
    res = await postJson(`${BRANDS[brand].accounts}/oauth/v3/token`, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: appId,
      client_secret: appSecret,
    });
  } catch (e) {
    return { ok: false, permanent: false, message: `Network error while refreshing the Lark token: ${(e as Error).message}` };
  }
  const { status, body } = res;
  const code = typeof body.code === "number" ? body.code : 0;
  if (code === 0 && !str(body.error) && str(body.access_token)) return { ok: true, tokens: tokenSet(body) };
  const err = str(body.error);
  const permanent = PERMANENT_REFRESH_CODES.has(code) || err === "invalid_grant" || err === "invalid_client" || err === "unauthorized_client";
  return { ok: false, permanent: permanent && status < 500, code: code || undefined, message: errorText(body) };
}

export async function fetchTenantToken(brand: Brand, appId: string, appSecret: string): Promise<{ token: string; expiresIn: number }> {
  const { body } = await postForm(`${BRANDS[brand].accounts}/oauth/v3/token`, {
    grant_type: "client_credentials",
    client_id: appId,
    client_secret: appSecret,
  });
  const token = str(body.access_token);
  if (!token || str(body.error) || (typeof body.code === "number" && body.code !== 0)) {
    throw new Error(`Could not obtain the Lark bot token: ${errorText(body)}`);
  }
  return { token, expiresIn: int(body.expires_in, 7200) };
}

export async function fetchUserInfo(brand: Brand, accessToken: string): Promise<LarkUserInfo> {
  const res = await fetch(`${BRANDS[brand].open}/open-apis/authen/v1/user_info`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await parseJson(res);
  if (body.code !== 0 || !body.data?.open_id) throw new Error(`Could not read the Lark user profile: ${errorText(body)}`);
  return body.data as LarkUserInfo;
}

/** Best-effort revocation of a user token at Lark (used on disconnect). */
export async function revokeUserToken(brand: Brand, appId: string, appSecret: string, token: string, hint: "refresh_token" | "access_token"): Promise<void> {
  try {
    await postForm(`${BRANDS[brand].accounts}/oauth/v1/revoke`, {
      client_id: appId,
      client_secret: appSecret,
      token,
      token_type_hint: hint,
    });
  } catch {
    // ignore: local credentials are wiped regardless
  }
}
