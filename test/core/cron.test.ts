import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { runCron } from "../../src/cron";
import { resetDb } from "./helpers";

describe("Cron cleanup", () => {
  beforeEach(resetDb);

  it("deletes expired codes, tokens, sessions, throttle rows, flows, and unused DCR clients", async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO oauth_codes (code_hash,client_id,redirect_uri,code_challenge,scope,resource,expires_at) VALUES ('c','x','https://x/callback','ch','lark.read','https://lark-mcp.test/mcp',?)").bind(now - 1),
      env.DB.prepare("INSERT INTO oauth_grants (id,client_id,scope,resource,created_at,last_used_at,revoked_at) VALUES ('gexpired','unused','lark.read','https://lark-mcp.test/mcp',?,NULL,NULL)").bind(now - 1),
      env.DB.prepare("INSERT INTO oauth_tokens (token_hash,grant_id,kind,expires_at,rotated_at,created_at) VALUES ('expired','gexpired','access',?,NULL,?)").bind(now - 1, now - 1),
      env.DB.prepare("INSERT INTO web_sessions (id_hash,csrf,created_at,expires_at,last_seen_at) VALUES ('expired','c',?, ?,?)").bind(now - 2, now - 1, now - 2),
      env.DB.prepare("INSERT INTO throttle (key,count,reset_at) VALUES ('expired',3,?)").bind(now - 1),
      env.DB.prepare("INSERT INTO lark_flow (id,kind,generation,brand,poll_brand,switched,device_code_enc,user_code,verification_url,interval_s,next_poll_at,expires_at,scope,created_at) VALUES (1,'register',0,'lark','feishu',0,'enc','code','https://example.com',5,0,?,NULL,?)").bind(now - 1, now - 2),
      env.DB.prepare("INSERT INTO oauth_clients (client_id,kind,secret_hash,auth_method,client_name,client_uri,redirect_uris,grant_types,metadata_expires_at,created_at) VALUES ('unused-dcr','dcr',NULL,'none','Unused',NULL,'[\"https://x/callback\"]','[\"authorization_code\"]',NULL,?)").bind(now - 2 * 86_400),
      env.DB.prepare("INSERT INTO oauth_clients (client_id,kind,secret_hash,auth_method,client_name,client_uri,redirect_uris,grant_types,metadata_expires_at,created_at) VALUES ('expired-cimd','cimd',NULL,'none','CIMD',NULL,'[\"https://x/callback\"]','[\"authorization_code\"]',?,?)").bind(now - 1, now - 2 * 86_400),
      env.DB.prepare("INSERT INTO oauth_grants (id,client_id,scope,resource,created_at,last_used_at,revoked_at) VALUES ('gused','used-dcr','lark.read','https://lark-mcp.test/mcp',?,NULL,NULL)").bind(now),
      env.DB.prepare("INSERT INTO oauth_clients (client_id,kind,secret_hash,auth_method,client_name,client_uri,redirect_uris,grant_types,metadata_expires_at,created_at) VALUES ('used-dcr','dcr',NULL,'none','Used',NULL,'[\"https://x/callback\"]','[\"authorization_code\"]',NULL,?)").bind(now - 2 * 86_400),
    ]);

    await runCron(env, createExecutionContext());

    expect(await env.DB.prepare("SELECT 1 FROM oauth_codes").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM oauth_tokens").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM web_sessions").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM throttle").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM lark_flow").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM oauth_clients WHERE client_id='unused-dcr'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM oauth_clients WHERE client_id='expired-cimd'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM oauth_clients WHERE client_id='used-dcr'").first()).not.toBeNull();
  });

  it("keeps a used DCR client and deletes an old rotated refresh token", async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO oauth_grants (id,client_id,scope,resource,created_at,last_used_at,revoked_at) VALUES ('g','used','lark.read','https://lark-mcp.test/mcp',?,NULL,NULL)").bind(now),
      env.DB.prepare("INSERT INTO oauth_tokens (token_hash,grant_id,kind,expires_at,rotated_at,created_at) VALUES ('rt','g','refresh',?, ?, ?)").bind(now + 3600, now - 2 * 86_400, now - 3 * 86_400),
      env.DB.prepare("INSERT INTO oauth_clients (client_id,kind,secret_hash,auth_method,client_name,client_uri,redirect_uris,grant_types,metadata_expires_at,created_at) VALUES ('used','dcr',NULL,'none','Used',NULL,'[\"https://x/callback\"]','[\"authorization_code\"]',NULL,?)").bind(now - 2 * 86_400),
    ]);
    await runCron(env, createExecutionContext());
    expect(await env.DB.prepare("SELECT 1 FROM oauth_tokens").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM oauth_clients WHERE client_id='used'").first()).not.toBeNull();
  });
});
