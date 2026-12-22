import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const VERSION = "0.5.1";
const PACKAGE_NAME = "@larksuiteoapi/lark-mcp";
const ROOT = resolve(import.meta.dirname, "..");
const CATALOG_DIR = join(ROOT, "public", "catalog");
const API_DIR = join(CATALOG_DIR, "api");
const tsvField = (value) => String(value).replace(/[\t\r\n]+/g, " ").trim();

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: options.capture ? "pipe" : "inherit", ...options.spawn });
  if (result.status !== 0) {
    throw new Error(`Command failed (${command} ${args.join(" ")}): ${result.stderr || result.stdout || `exit ${result.status}`}`);
  }
  return result.stdout?.trim() ?? "";
}

async function fetchText(url, timeout = 20_000) {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.text();
}

function cleanDescription(description) {
  let text = String(description ?? "").replace(/^\s*\[Feishu\/Lark\]\s*[-–]\s*/i, "").trim();
  const segments = text.split(/\s*-\s*/);
  if (segments.length > 1) {
    const useful = segments.findIndex((segment, i) =>
      i > 0 && (
        segment.length >= 35 ||
        /^(call|this|after|obtains?|returns?|creates?|updates?|deletes?|searches?|sends?|gets?|queries?|use|use |recall|upload|download)/i.test(segment)
      ),
    );
    if (useful >= 0) text = segments.slice(useful).join(" - ");
  }
  text = text
    .replace(/\s*\[[^\]]+\]\([^)]*\)\s*/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\b(Messaging|Docs|Calendar|Tasks|Video conferences|Approval|BiTable|Drive|Authentication)\b(?=\s*[-–])/g, "")
    .replace(/\s+/g, " ")
    .replace(/^\s*[-–]\s*/, "")
    .trim()
    .slice(0, 100);
  return text || "Lark Open API.";
}

function compactSchema(value) {
  if (Array.isArray(value)) return value.map(compactSchema);
  if (!value || typeof value !== "object") return value;
  const allowed = new Set(["type", "description", "enum", "required", "items", "properties", "default", "example", "nullable"]);
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (!allowed.has(key)) continue;
    if (key === "description" && typeof child === "string") {
      out[key] = child.replace(/\s+/g, " ").trim().slice(0, 240);
    } else if (key === "properties" && child && typeof child === "object") {
      const properties = {};
      for (const [name, property] of Object.entries(child)) properties[name] = compactSchema(property);
      out[key] = properties;
    } else {
      out[key] = compactSchema(child);
    }
  }
  if (Array.isArray(out.required)) out.required = out.required.filter((item) => typeof item === "string");
  if (out.nullable === true) delete out.nullable;
  return out;
}

async function loadApis(packageDir) {
  const tempRequire = createRequire(join(packageDir, "package.json"));
  const zodDir = join(packageDir, "dist", "mcp-tool", "tools", "en", "gen-tools", "zod");
  const files = (await readdir(zodDir)).filter((name) => name.endsWith(".js")).sort();
  const apis = [];
  for (const file of files) {
    const module = tempRequire(join(zodDir, file));
    for (const value of Object.values(module)) {
      if (
        value &&
        typeof value === "object" &&
        typeof value.name === "string" &&
        typeof value.project === "string" &&
        typeof value.path === "string" &&
        typeof value.httpMethod === "string"
      ) apis.push(value);
    }
  }
  return apis;
}

async function fetchDocs() {
  let index;
  try {
    index = await fetchText("https://open.larksuite.com/llms.txt");
  } catch (error) {
    console.warn(`[catalog] docs module index failed: ${error.message}`);
    return [];
  }
  const modules = [...new Set([...index.matchAll(/\]\(https:\/\/open\.larksuite\.com\/llms-docs\/zh-CN\/llms-([^)]+)\.txt\)/g)].map((m) => m[1]))];
  const docs = [];
  let cursor = 0;
  async function worker() {
    while (cursor < modules.length) {
      const moduleName = modules[cursor++];
      const url = `https://open.larksuite.com/llms-docs/en-US/llms-${moduleName}.txt`;
      try {
        const text = await fetchText(url);
        for (const match of text.matchAll(/\[([^\]]+)\]\((https:\/\/open\.larksuite\.com\/[^)]+)\)/g)) {
          const title = match[1].replace(/\s+/g, " ").trim();
          const docUrl = match[2].trim();
          // Client-side frameworks (web apps, blocks, add-ons) are irrelevant for Open API calls.
          if (title && docUrl && !docUrl.includes("/client-docs/") && !CLIENT_MODULES.has(moduleName)) docs.push({ title, url: docUrl, module: moduleName });
        }
      } catch (error) {
        console.warn(`[catalog] docs module ${moduleName} failed: ${error.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, modules.length) }, worker));
  const seen = new Set();
  return docs
    .sort((a, b) => a.title.localeCompare(b.title) || a.url.localeCompare(b.url) || a.module.localeCompare(b.module))
    .filter((doc) => {
      if (seen.has(doc.url)) return false;
      seen.add(doc.url);
      return true;
    })
    .slice(0, 4000);
}

const DOC_BASE = "https://open.larksuite.com/document/";
const CLIENT_MODULES = new Set(["web-app", "blocks", "docs-add-ons", "base-extension"]);

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), "lark-catalog-"));
  try {
    const packed = await run("npm", ["pack", `${PACKAGE_NAME}@${VERSION}`, "--json", "--pack-destination", tempDir], { capture: true });
    const packedJson = JSON.parse(packed);
    const packedEntry = Array.isArray(packedJson) ? packedJson[0] : Object.values(packedJson)[0];
    if (!packedEntry?.filename) throw new Error("npm pack did not return a tarball filename");
    const tarball = join(tempDir, packedEntry.filename);
    const packageDir = join(tempDir, "package");
    await mkdir(packageDir, { recursive: true });
    run("tar", ["-xzf", tarball, "-C", tempDir]);
    run("npm", ["install", "--prefix", tempDir, "zod@3", "zod-to-json-schema@3"], {});

    process.env.NODE_PATH = join(tempDir, "node_modules");
    const require = createRequire(import.meta.url);
    require("module").Module._initPaths();
    const { zodToJsonSchema } = require(join(tempDir, "node_modules", "zod-to-json-schema"));

    const apis = await loadApis(packageDir);
    await rm(CATALOG_DIR, { recursive: true, force: true });
    await mkdir(API_DIR, { recursive: true });

    const searchApis = [];
    let maxApiFileBytes = 0;
    for (const api of apis) {
      const description = cleanDescription(api.description);
      const identities = [...new Set((api.accessTokens ?? []).map((token) => token === "tenant" ? "bot" : token === "user" ? "user" : token))].sort();
      const entry = { method: String(api.httpMethod).toUpperCase(), path: api.path, description, identities };
      const schema = api.schema ?? {};
      if (schema.path) entry.path_params = compactSchema(zodToJsonSchema(schema.path, { $refStrategy: "none", target: "jsonSchema7" }));
      if (schema.params) entry.query = compactSchema(zodToJsonSchema(schema.params, { $refStrategy: "none", target: "jsonSchema7" }));
      if (schema.data) entry.body = compactSchema(zodToJsonSchema(schema.data, { $refStrategy: "none", target: "jsonSchema7" }));

      if (!/^[A-Za-z0-9_.]+$/.test(api.name)) throw new Error(`Unexpected API name: ${api.name}`);
      // One small file per API so `lark_api_describe` parses only what it needs.
      const text = JSON.stringify({ name: api.name, ...entry });
      await writeFile(join(API_DIR, `${api.name}.json`), text);
      maxApiFileBytes = Math.max(maxApiFileBytes, Buffer.byteLength(text));
      searchApis.push([api.name, entry.method, entry.path, identities.join(","), entry.description]);
    }
    if (!searchApis.some((row) => row[0] === "im.v1.message.create")) {
      throw new Error("Sanity check failed: im.v1.message.create is missing");
    }


    const docs = await fetchDocs();
    // Plain TSV (no JSON parsing at runtime): the Worker scans one lower-cased string with indexOf.
    // apis.tsv: name, method, path, identities (comma separated), description
    const apisText = searchApis
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map((row) => row.map(tsvField).join("\t"))
      .join("\n");
    await writeFile(join(CATALOG_DIR, "apis.tsv"), `${apisText}\n`);
    // docs.tsv: title, URL suffix relative to https://open.larksuite.com/document/
    const docsText = docs
      .filter((doc) => doc.url.startsWith(DOC_BASE))
      .map((doc) => [tsvField(doc.title), tsvField(doc.url.slice(DOC_BASE.length))].join("\t"))
      .join("\n");
    await writeFile(join(CATALOG_DIR, "docs.tsv"), `${docsText}\n`);
    const notice = [
      `@larksuiteoapi/lark-mcp ${VERSION}`,
      `Source package: https://www.npmjs.com/package/@larksuiteoapi/lark-mcp`,
      `License: MIT`,
      "Copyright (c) 2025 Lark Technologies Pte. Ltd.",
      "",
      "MIT License",
      "",
      "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:",
      "",
      "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.",
      "",
      "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.",
      "",
      "Lark English documentation source: https://open.larksuite.com/llms.txt",
    ].join("\n");
    await writeFile(join(CATALOG_DIR, "NOTICE.txt"), notice);

    console.log(`Catalog: ${apis.length} APIs, ${docs.length} docs`);
    console.log(`apis.tsv: ${Buffer.byteLength(apisText)} bytes; docs.tsv: ${Buffer.byteLength(docsText)} bytes; largest API file: ${maxApiFileBytes} bytes`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
