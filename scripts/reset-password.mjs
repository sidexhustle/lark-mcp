#!/usr/bin/env node
/**
 * Usage: npm run reset-password -- [--yes] [--url <B>] [--no-open]
 * Resets remote owner password state and issues a new SETUP_TOKEN.
 */
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { parseArgs, randomSecret } from "./lib/oauth.mjs";
import { npxWrangler } from "./lib/wrangler.mjs";

const args = parseArgs(process.argv.slice(2));
if (args["dry-run"]) {
  console.log("DRY-RUN reset-password would revoke remote grants, clear password/session state, and generate a new SETUP_TOKEN");
  process.exit(0);
}
if (!args.yes) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Reset the owner password and revoke all MCP grants? [y/N] ")).trim();
  rl.close();
  if (!/^y(es)?$/i.test(answer)) {
    console.log("Cancelled");
    process.exit(0);
  }
}

const statements = [
  "DELETE FROM settings WHERE key = 'password_hash';",
  "DELETE FROM web_sessions;",
  "DELETE FROM oauth_codes;",
  "UPDATE oauth_grants SET revoked_at = unixepoch();",
  "DELETE FROM oauth_tokens;",
];
for (const sql of statements) {
  npxWrangler(["d1", "execute", "lark-mcp", "--remote", "--command", sql]);
}

const setupToken = randomSecret(32);
npxWrangler(["secret", "put", "SETUP_TOKEN"], { input: `${setupToken}\n` });

let url = args.url;
if (!url) {
  const config = await readFile(join(process.cwd(), "wrangler.jsonc"), "utf8");
  url = null;
  // Reset intentionally requires --url unless it can be inferred from a Workers deploy output.
}
if (!url) throw new Error("Missing deployed URL: pass --url <B>");
url = String(url).replace(/\/$/, "");

const dir = join(homedir(), ".config", "lark-mcp");
await mkdir(dir, { recursive: true });
const path = join(dir, "setup-url");
await writeFile(path, `${url}/#token=${setupToken}\n`, { mode: 0o600 });
await chmod(path, 0o600);
console.log(`SETUP_LINK saved to ${path}`);

if (!args["no-open"]) {
  for (const candidate of ["wslview", "xdg-open", "open"]) {
    if (spawnSync("sh", ["-lc", `command -v ${candidate}`], { encoding: "utf8" }).status === 0) {
      spawn(candidate, [`${url}/#token=${setupToken}`], { detached: true, stdio: "ignore" }).unref();
      break;
    }
  }
}
console.log("Password reset complete. MCP clients must re-authorize.");
