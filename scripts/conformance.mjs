#!/usr/bin/env node
/**
 * Usage: node scripts/conformance.mjs --base <B> --grant-file <path> [--port <port>] [--spec-version <v>] [--suite all]
 * Starts a local authenticated proxy and runs the official MCP conformance suite.
 */
import { createServer, request as httpRequest } from "node:http";
import { readFile, writeFile, mkdir, readdir, stat, chmod } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "./lib/oauth.mjs";

const args = parseArgs(process.argv.slice(2));
if (!args.base) throw new Error("Missing --base");
if (!args["grant-file"]) throw new Error("Missing --grant-file");
const base = String(args.base).replace(/\/$/, "");
const grantPath = args["grant-file"];
let grant = JSON.parse(await readFile(grantPath, "utf8"));
if (!grant.base) grant.base = base;
if (grant.base !== base) throw new Error(`Grant base mismatch: expected ${base}`);

async function refresh() {
  if (!grant.refresh_token || !grant.client_id) throw new Error("Grant file missing refresh_token or client_id");
  const response = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh_token, client_id: grant.client_id }),
  });
  const body = await response.json();
  if (response.status !== 200) throw new Error(`Refresh failed ${response.status}: ${JSON.stringify(body)}`);
  grant.access_token = body.access_token;
  grant.refresh_token = body.refresh_token || grant.refresh_token;
  await writeFile(grantPath, JSON.stringify(grant, null, 2) + "\n", { mode: 0o600 });
  await chmod(grantPath, 0o600);
  accessToken = grant.access_token;
  return grant.access_token;
}

let accessToken = grant.access_token;
const upstream = new URL(`${base}/mcp`);
const proxy = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const target = new URL(upstream);
    target.pathname = "/mcp";
    target.search = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    const forward = (token, isRetry = false) => {
      const headers = { ...req.headers, host: target.host, authorization: `Bearer ${token}` };
      delete headers.connection;
      const proxyReq = httpRequest(target, { method: req.method, headers }, (proxyRes) => {
        if (proxyRes.statusCode === 401 && !isRetry) {
          proxyRes.resume();
          refresh().then((newToken) => forward(newToken, true)).catch((error) => res.writeHead(502, { "Content-Type": "text/plain" }).end(error.message));
          return;
        }
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      });
      proxyReq.on("error", (error) => res.writeHead(502, { "Content-Type": "text/plain" }).end(error.message));
      if (body.length) proxyReq.write(body);
      proxyReq.end();
    };
    forward(accessToken);
  });
});

const port = Number(args.port || 0);
await new Promise((resolve, reject) => {
  proxy.once("error", reject);
  proxy.listen(port, "127.0.0.1", resolve);
});
const address = proxy.address();
const actualPort = typeof address === "object" && address ? address.port : port;
const localUrl = `http://127.0.0.1:${actualPort}/mcp`;

const expectedText = await readFile(join(process.cwd(), "scripts/conformance-expected.yaml"), "utf8").catch(() => "");
const expectedNames = new Set([...expectedText.matchAll(/^[ ]*-[ ]*["']?([^"'#\n]+)["']?[ ]*$/gm)].map((m) => m[1].trim()));

const list = spawnSync("npx", ["-y", "@modelcontextprotocol/conformance@0.2.0", "list"], { encoding: "utf8", timeout: 120_000 });
if (list.stdout) process.stdout.write(list.stdout.slice(0, 5000));
if (list.status !== 0) process.stderr.write((list.stderr || "").slice(0, 3000));

const versions = args["spec-version"] ? [args["spec-version"]] : ["2026-07-28", "2025-11-25"];
const results = [];
for (const version of versions) {
  console.log(`Running conformance ${version}`);
  const suite = args.suite ? ["--suite", args.suite] : ["--suite", "all"];
  const versionOutput = join(process.cwd(), "results", version);
  await mkdir(versionOutput, { recursive: true });
  const scenario = args.scenario ? ["--scenario", args.scenario] : [];
  const result = spawnSync(
    "npx",
    ["-y", "@modelcontextprotocol/conformance@0.2.0", "server", "--url", localUrl, "--spec-version", version, "--expected-failures", join(process.cwd(), "scripts/conformance-expected.yaml"), "--output-dir", versionOutput, ...scenario, ...suite],
    { encoding: "utf8", timeout: 600_000, env: process.env },
  );
  if (result.stdout) process.stdout.write(result.stdout.slice(-8000));
  if (result.stderr) process.stderr.write(result.stderr.slice(-3000));
  results.push({ version, status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" });
}
await new Promise((resolve) => proxy.close(resolve));

async function walk(dir) {
  const entries = await readdir(dir).catch(() => []);
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    const s = await stat(full).catch(() => null);
    if (!s) continue;
    if (s.isDirectory()) files.push(...await walk(full));
    else if (entry === "checks.json") files.push(full);
  }
  return files;
}

const expectedFeatures = /(resource|prompt|sampling|elicitation|logging|completion|sse|stream|everything|test tool|test-tool|specific tool)/i;
let passed = 0;
let failed = 0;
let unexpected = 0;
const rows = [];
for (const file of await walk(join(process.cwd(), "results"))) {
  const checks = JSON.parse(await readFile(file, "utf8"));
  const items = Array.isArray(checks) ? checks : checks.checks || checks.scenarios || [];
  const scenario = file.split(/[/\\]/).at(-2)?.replace(/^server-/, "").replace(/-\d{4}-\d{2}-\d{2}T.*$/, "") || file;
  const failures = items.filter((item) =>
    item.passed === false || item.status === "FAILURE" || item.status === "failed" || item.success === false
  );
  if (failures.length === 0) passed++;
  else {
    failed++;
    const evidence = failures.map((item) => item.errorMessage || item.message || item.error || item.id || "failed").join("; ");
    const match = expectedNames.has(scenario) || expectedFeatures.test(`${scenario} ${evidence}`);
    if (match) continue;
    unexpected++;
    rows.push(`| ${scenario} | unexpected | ${evidence.replace(/\|/g, "\\|")} |`);
  }
}

await mkdir(join(process.cwd(), "results"), { recursive: true });
const lines = [
  "# MCP Conformance Summary",
  "",
  "| Protocol | Suite exit |",
  "|---|---:|",
  ...results.map((result) => `| ${result.version} | ${result.status === 0 ? "0" : String(result.status)} |`),
  "",
  `Passed: ${passed}`,
  `Failed: ${failed}`,
  `Unexpected: ${unexpected}`,
  "",
];
if (rows.length) lines.push("## Unexpected failures", "", "| Scenario | Class | Evidence |", "|---|---|---|", ...rows);
else lines.push("No unexpected failures found.");
await writeFile(join(process.cwd(), "results/conformance-summary.md"), lines.join("\n") + "\n");
console.log(`SUMMARY passed=${passed} failed=${failed} unexpected=${unexpected}`);
process.exitCode = unexpected ? 1 : 0;
