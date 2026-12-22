import { BRANDS } from "./brand";
import snapshot from "./scopes-snapshot.json";
import type { Brand } from "./types";

/**
 * Scopes the official CLI withholds from bulk requests because some tenants require admin review
 * for them. The website offers them as an explicit opt-in.
 */
export const OPT_IN_SCOPES = ["im:message.send_as_user"] as const;

/** Same shape check as lark-cli: ≥2 ':'-separated segments of [a-z0-9_.]. */
export function isValidScope(s: string): boolean {
  const parts = s.split(":");
  return parts.length >= 2 && parts.every((p) => /^[a-z0-9_.]+$/.test(p));
}

/** Union of the recommended user scopes for every business domain (live list, falling back to the bundled snapshot). */
export async function recommendedUserScopes(brand: Brand): Promise<string[]> {
  try {
    const res = await fetch(`${BRANDS[brand].open}/lark-cli/apis/scopes.json`, {
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const body = (await res.json()) as { scopes?: Record<string, { user_scopes?: unknown }> };
      const set = new Set<string>();
      let valid = !!body.scopes && Object.keys(body.scopes).length > 0;
      for (const domain of Object.values(body.scopes ?? {})) {
        if (!Array.isArray(domain.user_scopes)) {
          valid = false;
          break;
        }
        for (const s of domain.user_scopes) {
          if (typeof s !== "string" || !isValidScope(s)) {
            valid = false;
            break;
          }
          set.add(s);
        }
      }
      if (valid && set.size > 0) return [...set];
    }
  } catch {
    // fall through to snapshot
  }
  return [...(snapshot as Record<Brand, string[]>)[brand]];
}

/**
 * Builds the scope string for a user authorization request: recommended scopes (minus opt-in ones
 * unless requested) ∪ previously granted scopes ∪ explicitly requested extra scopes ∪ offline_access.
 */
export function buildScopeRequest(recommended: string[], opts: { includeOptIn?: boolean; previous?: string | null; extra?: string[] } = {}): string {
  const set = new Set<string>();
  for (const s of recommended) {
    if (!opts.includeOptIn && (OPT_IN_SCOPES as readonly string[]).includes(s)) continue;
    set.add(s);
  }
  if (opts.includeOptIn) for (const s of OPT_IN_SCOPES) set.add(s);
  for (const s of (opts.previous ?? "").split(/\s+/)) if (s && isValidScope(s)) set.add(s);
  for (const s of opts.extra ?? []) if (isValidScope(s)) set.add(s);
  set.add("offline_access");
  return [...set].sort().join(" ");
}
