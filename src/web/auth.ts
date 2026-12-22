import type { Env } from "../env";
import { getKeys, hashPassword, passwordNeedsRehash, randomToken, safeEqual, sha256Hex, verifyPassword } from "../lib/crypto";
import { nowSec } from "../lib/encoding";
import { clientIp, getCookie } from "../lib/http";

export const SESSION_COOKIE = "__Host-lmcp_session";
const SESSION_TTL = 30 * 86_400;
const PASSWORD_KEY = "password_hash";
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 256;

const IP_FAILURES = { limit: 10, window: 15 * 60 };
const GLOBAL_FAILURES = { limit: 50, window: 60 * 60 };

export interface Session {
  idHash: string;
  csrf: string;
  expiresAt: number;
}

export async function getSession(env: Env, request: Request): Promise<Session | null> {
  const raw = getCookie(request, SESSION_COOKIE);
  if (!raw || raw.length > 100) return null;
  const idHash = await sha256Hex(raw);
  const row = await env.DB.prepare("SELECT csrf, expires_at, last_seen_at FROM web_sessions WHERE id_hash = ?")
    .bind(idHash)
    .first<{ csrf: string; expires_at: number; last_seen_at: number }>();
  const now = nowSec();
  if (!row || row.expires_at < now) return null;
  return { idHash, csrf: row.csrf, expiresAt: row.expires_at };
}

/** Creates a session and returns the Set-Cookie header value. */
export async function createSession(env: Env): Promise<string> {
  const token = randomToken("", 32);
  const now = nowSec();
  await env.DB.prepare("INSERT INTO web_sessions (id_hash, csrf, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), randomToken("", 24), now, now + SESSION_TTL, now)
    .run();
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_TTL}; HttpOnly; Secure; SameSite=Lax`;
}

export const clearSessionCookie = `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export async function destroySession(env: Env, session: Session | null): Promise<void> {
  if (session) await env.DB.prepare("DELETE FROM web_sessions WHERE id_hash = ?").bind(session.idHash).run();
}

export function csrfValid(session: Session, token: string | null | undefined): boolean {
  return !!token && safeEqual(token, session.csrf);
}

export async function isPasswordSet(env: Env): Promise<boolean> {
  return (await env.DB.prepare("SELECT 1 AS x FROM settings WHERE key = ?").bind(PASSWORD_KEY).first()) !== null;
}

export function passwordProblem(password: string | null, confirm?: string | null): string | null {
  if (!password || password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters.`;
  if (confirm !== undefined && password !== confirm) return "The passwords do not match.";
  return null;
}

/** First-run password; atomic so only the first successful setup wins. */
export async function setInitialPassword(env: Env, password: string): Promise<boolean> {
  const hash = await hashPassword(await getKeys(env), password);
  const res = await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").bind(PASSWORD_KEY, hash, nowSec()).run();
  return res.meta.changes === 1;
}

export type PasswordCheck = "ok" | "bad" | "throttled";

async function failureCount(env: Env, key: string): Promise<number> {
  const row = await env.DB.prepare("SELECT count, reset_at FROM throttle WHERE key = ?").bind(key).first<{ count: number; reset_at: number }>();
  return row && row.reset_at > nowSec() ? row.count : 0;
}

async function recordFailure(env: Env, key: string, window: number): Promise<D1PreparedStatement> {
  const now = nowSec();
  return env.DB.prepare(
    `INSERT INTO throttle (key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET count = CASE WHEN reset_at < ? THEN 1 ELSE count + 1 END,
                                     reset_at = CASE WHEN reset_at < ? THEN ? ELSE reset_at END`,
  ).bind(key, now + window, now, now, now + window);
}

/** Verifies the owner password with per-IP and global failure throttling. */
export async function checkPassword(env: Env, request: Request, password: string | null): Promise<PasswordCheck> {
  const ipKey = `pw:ip:${clientIp(request)}`;
  const [ipFails, allFails] = await Promise.all([failureCount(env, ipKey), failureCount(env, "pw:all")]);
  if (ipFails >= IP_FAILURES.limit || allFails >= GLOBAL_FAILURES.limit) return "throttled";
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(PASSWORD_KEY).first<{ value: string }>();
  if (row && password && password.length <= MAX_PASSWORD && (await verifyPassword(await getKeys(env), password, row.value))) {
    if (ipFails) await env.DB.prepare("DELETE FROM throttle WHERE key = ?").bind(ipKey).run();
    if (passwordNeedsRehash(row.value)) {
      const hash = await hashPassword(await getKeys(env), password);
      await env.DB.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?").bind(hash, nowSec(), PASSWORD_KEY, row.value).run();
    }
    return "ok";
  }
  await env.DB.batch([await recordFailure(env, ipKey, IP_FAILURES.window), await recordFailure(env, "pw:all", GLOBAL_FAILURES.window)]);
  return "bad";
}

/** Changes the password and signs out every other session. */
export async function changePassword(env: Env, keep: Session, next: string): Promise<void> {
  const hash = await hashPassword(await getKeys(env), next);
  await env.DB.batch([
    env.DB.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?").bind(hash, nowSec(), PASSWORD_KEY),
    env.DB.prepare("DELETE FROM web_sessions WHERE id_hash <> ?").bind(keep.idHash),
  ]);
}
