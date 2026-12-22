#!/usr/bin/env node
/**
 * Usage: npm run setup -- [--location apac] [--url <B>] [--dry-run] [--no-open]
 * Idempotent first deployment. Values are passed to Wrangler only through stdin.
 */
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs, randomSecret } from "./lib/oauth.mjs";
import { npxWrangler, run } from "./lib/wrangler.mjs";
import { replaceJsoncDatabaseId } from "./lib/wrangler-config.mjs";

const args = parseArgs(process.argv.slice(2));
const location = args.location || "apac";
const dryRun = Boolean(args["dry-run"]);

function commandExists(command) {
  return spawnSync("sh", ["-lc", `command -v ${command}`], { encoding: "utf8" }).status === 0;
}

async function openUrl(url) {
  const candidates = ["wslview", "xdg-open", "open"];
  for (const candidate of candidates) {
    if (!commandExists(candidate)) continue;
    spawn(candidate, [url], { detached: true, stdio: "ignore" }).unref();
    return candidate;
  }
  return null;
}

npxWrangler(["whoami"]);
let databaseId = null;
const configText = await readFile(join(process.cwd(), "wrangler.jsonc"), "utf8");
const existingId = configText.match(/"database_id"\s*:\s*"([^"]+)"/)?.[1];
if (!existingId) {
  if (!dryRun) {
    const listed = npxWrangler(["d1", "list", "--json"]);
    let dbs = [];
    try { dbs = JSON.parse(listed); } catch { dbs = []; }
    const found = dbs.find((db) => db.name === "lark-mcp");
    if (found) {
      databaseId = found.uuid || found.id;
    } else {
      const created = npxWrangler(["d1", "create", "lark-mcp", "--location", location, "--json"]);
      const parsed = JSON.parse(created);
      databaseId = parsed.uuid || parsed.id || parsed.database_id;
    }
    if (!databaseId) throw new Error("D1 create/list did not return a database_id");
    await writeFile(join(process.cwd(), "wrangler.jsonc"), replaceJsoncDatabaseId(configText, databaseId), "utf8");
  } else {
    console.log("DRY-RUN would create or locate D1 database lark-mcp");
  }
} else {
  databaseId = existingId;
}

if (!dryRun) {
  npxWrangler(["d1", "migrations", "apply", "lark-mcp", "--remote"]);

  const secretListRaw = npxWrangler(["secret", "list", "--format", "json"]);
  let names = [];
  try { names = JSON.parse(secretListRaw).map((item) => item.name); } catch { names = []; }

  if (!names.includes("MASTER_KEY")) {
    npxWrangler(["secret", "put", "MASTER_KEY"], { input: `${randomBytes(32).toString("base64")}\n` });
  }
  let setupToken = null;
  if (!names.includes("SETUP_TOKEN")) {
    setupToken = randomSecret(32);
    npxWrangler(["secret", "put", "SETUP_TOKEN"], { input: `${setupToken}\n` });
  }

  const deployOutput = npxWrangler(["deploy"]);
  let url = args.url;
  if (!url) {
    const match = deployOutput.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
    url = match?.[0];
  }
  if (!url) throw new Error("Could not determine deployed URL; pass --url");
  url = String(url).replace(/\/$/, "");

  if (setupToken) {
    const dir = join(homedir(), ".config", "lark-mcp");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "setup-url");
    await writeFile(path, `${url}/#token=${setupToken}\n`, { mode: 0o600 });
    await chmod(path, 0o600);
    console.log(`SETUP_LINK saved to ${path}`);
    if (!args["no-open"]) {
      await openUrl(`${url}/#token=${setupToken}`);
    }
  } else {
    console.log("SETUP_TOKEN already exists; setup link was not regenerated");
  }
  console.log("Deployment complete");
} else {
  console.log("DRY-RUN setup completed without changing D1, secrets, config, or deployment");
}
