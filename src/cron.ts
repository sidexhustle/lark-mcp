import type { Env } from "./env";
import { nowSec } from "./lib/encoding";
import { keepAlive } from "./lark/connection";

/** Daily maintenance: keep the Lark refresh token alive and delete expired rows. */
export async function runCron(env: Env, ctx: ExecutionContext): Promise<void> {
  let lark: string;
  try {
    lark = await keepAlive(env, ctx);
  } catch (e) {
    lark = `failed: ${(e as Error).message}`;
  }
  const now = nowSec();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM oauth_tokens WHERE expires_at < ? OR (kind = 'refresh' AND rotated_at < ?)").bind(now, now - 86_400),
    env.DB.prepare(
      "DELETE FROM oauth_grants WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id))",
    ).bind(now - 7 * 86_400, now - 86_400),
    env.DB.prepare(
      "DELETE FROM oauth_clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id) AND (kind = 'dcr' OR metadata_expires_at < ?)",
    ).bind(now - 86_400, now),
    env.DB.prepare("DELETE FROM web_sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM throttle WHERE reset_at < ?").bind(now),
    env.DB.prepare("DELETE FROM lark_flow WHERE expires_at < ?").bind(now),
  ]);
  console.log(`cron: lark=${lark}`);
}
