import type { Env } from "../env";
import { b64Decode, b64urlEncode, fromUtf8, hex, utf8 } from "./encoding";

/** Cryptographically random bytes. */
export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** Random URL-safe token with an optional prefix, e.g. `lmcp_at_…` (256 bits by default). */
export function randomToken(prefix = "", bytes = 32): string {
  return prefix + b64urlEncode(randomBytes(bytes));
}

export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", utf8(s)));
}

export async function sha256B64url(s: string): Promise<string> {
  return b64urlEncode(await crypto.subtle.digest("SHA-256", utf8(s)));
}

/** Constant-time string comparison (length is not secret). */
export function safeEqual(a: string, b: string): boolean {
  const ab = utf8(a);
  const bb = utf8(b);
  if (ab.length !== bb.length) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

export interface Keys {
  /** AES-256-GCM key for data at rest. */
  enc: CryptoKey;
  /** HMAC-SHA256 key mixed into password hashes (pepper). */
  pepper: CryptoKey;
  /** HMAC-SHA256 key for signed, short-lived state (OAuth authorization requests). */
  sign: CryptoKey;
}

let cached: { secret: string; keys: Promise<Keys> } | undefined;

export class ConfigError extends Error {}

/** Derives all keys from MASTER_KEY with HKDF-SHA256 (cached per isolate). */
export function getKeys(env: Env): Promise<Keys> {
  const secret = env.MASTER_KEY;
  if (cached && cached.secret === secret) return cached.keys;
  const keys = deriveKeys(secret);
  cached = { secret, keys };
  keys.catch(() => {
    if (cached?.keys === keys) cached = undefined;
  });
  return keys;
}

async function deriveKeys(secret: string | undefined): Promise<Keys> {
  if (!secret) throw new ConfigError("MASTER_KEY secret is not configured");
  let raw: Uint8Array;
  try {
    raw = b64Decode(secret);
  } catch {
    throw new ConfigError("MASTER_KEY must be base64/base64url encoded");
  }
  if (raw.length < 32) throw new ConfigError("MASTER_KEY must encode at least 32 random bytes");
  const ikm = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const derive = (info: string, alg: SubtleCryptoImportKeyAlgorithm, usages: string[]) =>
    crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: utf8("lark-mcp"), info: utf8(info) }, ikm, alg, false, usages);
  const [enc, pepper, sign] = await Promise.all([
    derive("enc/v1", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
    derive("pepper/v1", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]),
    derive("sign/v1", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign", "verify"]),
  ]);
  return { enc, pepper, sign };
}

/** AES-GCM encrypts `plaintext`, binding it to `aad` (purpose label). Output: `v1.<iv>.<ciphertext>`. */
export async function encrypt(keys: Keys, plaintext: string, aad: string): Promise<string> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, keys.enc, utf8(plaintext));
  return `v1.${b64urlEncode(iv)}.${b64urlEncode(ct)}`;
}

export async function decrypt(keys: Keys, blob: string, aad: string): Promise<string> {
  const [v, ivs, cts] = blob.split(".");
  if (v !== "v1" || !ivs || !cts) throw new Error("Unsupported ciphertext format");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64Decode(ivs), additionalData: utf8(aad) }, keys.enc, b64Decode(cts));
  return fromUtf8(pt);
}

export async function hmacSign(keys: Keys, data: string): Promise<string> {
  return b64urlEncode(await crypto.subtle.sign("HMAC", keys.sign, utf8(data)));
}

export async function hmacVerify(keys: Keys, data: string, sig: string): Promise<boolean> {
  try {
    return await crypto.subtle.verify("HMAC", keys.sign, b64Decode(sig), utf8(data));
  } catch {
    return false;
  }
}

/** Signs a JSON payload with an expiry: `<payload>.<sig>` (both base64url). */
export async function signState(keys: Keys, payload: object, ttlSec: number): Promise<string> {
  const body = b64urlEncode(utf8(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec })));
  return `${body}.${await hmacSign(keys, body)}`;
}

export async function verifyState<T>(keys: Keys, token: string): Promise<T | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig || !(await hmacVerify(keys, body, sig))) return null;
  try {
    const obj = JSON.parse(fromUtf8(b64Decode(body))) as T & { exp: number };
    return obj.exp > Math.floor(Date.now() / 1000) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Password hashing: PBKDF2-SHA256 over HMAC(pepper, password). The 256-bit pepper lives only in the
 * Worker secret, so a database leak alone does not allow offline guessing at any iteration count;
 * the iteration count is a second layer sized for the Workers Free 10 ms CPU budget (~2 ms).
 * Online guessing is throttled separately.
 */
export const PASSWORD_ITERATIONS = 5_000;

/** True when a stored hash uses different parameters than the current ones. */
export function passwordNeedsRehash(stored: string): boolean {
  return stored.split("$")[1] !== String(PASSWORD_ITERATIONS);
}

export async function hashPassword(keys: Keys, password: string, iterations = PASSWORD_ITERATIONS): Promise<string> {
  const salt = randomBytes(16);
  const dk = await pbkdf2(keys, password, salt, iterations);
  return `pbkdf2-sha256$${iterations}$${b64urlEncode(salt)}$${b64urlEncode(dk)}`;
}

export async function verifyPassword(keys: Keys, password: string, stored: string): Promise<boolean> {
  const [alg, iter, saltS, hashS] = stored.split("$");
  if (alg !== "pbkdf2-sha256" || !iter || !saltS || !hashS) return false;
  const iterations = Number(iter);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1_000_000) return false;
  const dk = await pbkdf2(keys, password, b64Decode(saltS), iterations);
  return safeEqual(b64urlEncode(dk), hashS);
}

async function pbkdf2(keys: Keys, password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const peppered = await crypto.subtle.sign("HMAC", keys.pepper, utf8(password.normalize("NFC")));
  const base = await crypto.subtle.importKey("raw", peppered, "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, 256);
}

/** PKCE S256 challenge for a verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
  return sha256B64url(verifier);
}
