declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      ASSETS: Fetcher;
      /** Limits password, setup and consent attempts per client IP (per Cloudflare location). */
      RL_AUTH: RateLimit;
      /** Limits unauthenticated OAuth/MCP traffic per client IP before any D1 access. */
      RL_API: RateLimit;
      /** Base64/base64url encoded 32+ random bytes; root of all encryption and signing keys. */
      MASTER_KEY: string;
      /** One-time token required to set the first password. */
      SETUP_TOKEN?: string;
    }
  }
}

export type Env = Cloudflare.Env;
