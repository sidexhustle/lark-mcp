import type { Env } from "../env";
import { nowSec } from "./encoding";

/**
 * Rate-limit bucket for a client address: the IPv4 address itself, or the /64 prefix of an IPv6
 * address (a single host can usually use any address inside its /64).
 */
export function ipBucket(ip: string): string {
  const addr = ip.split("%")[0]!.trim().toLowerCase();
  if (!addr.includes(":")) return addr;
  const mapped = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped && addr.startsWith("::ffff:")) return mapped[1]!;
  const [head = "", tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, "") || "0")
    .join(":")}::/64`;
}

/** Increments a fixed-window counter and returns the statement; its single result row is `{ count }`. */
export function counterBump(env: Env, key: string, windowSec: number): D1PreparedStatement {
  const now = nowSec();
  return env.DB.prepare(
    `INSERT INTO throttle (key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT (key) DO UPDATE SET count = CASE WHEN reset_at < ? THEN 1 ELSE count + 1 END,
                                     reset_at = CASE WHEN reset_at < ? THEN ? ELSE reset_at END
     RETURNING count`,
  ).bind(key, now + windowSec, now, now, now + windowSec);
}

/** Atomically counts one attempt for each key and returns the new counts (in order). */
export async function countAttempts(env: Env, keys: Array<[string, number]>): Promise<number[]> {
  const results = await env.DB.batch<{ count: number }>(keys.map(([key, window]) => counterBump(env, key, window)));
  return results.map((r) => r.results?.[0]?.count ?? Number.MAX_SAFE_INTEGER);
}
