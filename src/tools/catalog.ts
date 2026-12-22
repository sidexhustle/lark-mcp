import type { JsonSchema, ToolDefinition, ToolContext } from "../mcp/types";
import { compact, clampInt, ok, ToolInputError, truncate } from "./_shared";

type ApiIndexRow = [string, string, string, string, string[]];
/** [title, url] in v1 indexes, [title, url suffix relative to `doc_base`] in v2. */
type DocIndexRow = [string, string, ...string[]];
interface CatalogIndex {
  v: number;
  source: string;
  doc_base?: string;
  apis: ApiIndexRow[];
  docs: DocIndexRow[];
}
interface ApiDetail {
  method: string;
  path: string;
  description: string;
  identities: string[];
  path_params?: JsonSchema;
  query?: JsonSchema;
  body?: JsonSchema;
}

interface PreparedApi {
  row: ApiIndexRow;
  /** Lower-cased name wrapped in dots: ".im.v1.message.create." (segment test = includes(".word.")). */
  name: string;
  /** Lower-cased path with a trailing slash: "/open-apis/im/v1/messages/". */
  path: string;
  title: string;
  desc: string;
  /** name + path + description, for a cheap candidate pre-filter. */
  all: string;
  core: boolean;
}
interface PreparedDoc {
  title: string;
  lower: string;
  url: string;
  server: boolean;
}
interface PreparedIndex {
  apis: PreparedApi[];
  docs: PreparedDoc[];
}

// Frequently used business domains get a small ranking prior.
const CORE_PROJECTS = new Set(["im", "contact", "calendar", "docx", "drive", "wiki", "task", "bitable", "sheets", "approval", "search", "vc", "minutes", "attendance", "okr", "board", "authen"]);

// Parsed once per isolate and per asset reader (the MCP layer reuses one reader per isolate).
const indexCache = new WeakMap<object, Promise<PreparedIndex>>();

function prepare(index: CatalogIndex): PreparedIndex {
  const base = index.doc_base ?? "";
  return {
    apis: index.apis.map((row) => {
      const lowerName = row[0].toLowerCase();
      const desc = row[3].toLowerCase();
      const cut = desc.indexOf(" - ");
      const name = `.${lowerName}.`;
      const path = `${row[2].toLowerCase()}/`;
      return {
        row,
        name,
        path,
        title: cut >= 0 ? desc.slice(0, cut) : desc,
        desc,
        all: `${name} ${path} ${desc}`,
        core: CORE_PROJECTS.has(lowerName.slice(0, lowerName.indexOf("."))),
      };
    }),
    docs: index.docs.map((row) => {
      const url = base + row[1];
      return { title: row[0], lower: row[0].toLowerCase(), url, server: url.includes("/server-docs/") };
    }),
  };
}

const projectCache = new WeakMap<object, Map<string, Promise<Record<string, ApiDetail> | null>>>();

/** Per-project API details, cached per isolate. */
function loadProject(ctx: ToolContext, project: string): Promise<Record<string, ApiDetail> | null> {
  const reader = ctx.assets as unknown as object;
  let byProject = projectCache.get(reader);
  if (!byProject) {
    byProject = new Map();
    projectCache.set(reader, byProject);
  }
  let pending = byProject.get(project);
  if (!pending) {
    pending = ctx.assets.fetch(`/catalog/apis/${project}.json`).then(async (response) => (response.ok ? ((await response.json()) as Record<string, ApiDetail>) : null));
    pending.catch(() => byProject!.delete(project));
    byProject.set(project, pending);
  }
  return pending;
}

async function loadIndex(ctx: ToolContext): Promise<PreparedIndex> {
  const reader = ctx.assets as unknown as object;
  let pending = indexCache.get(reader);
  if (!pending) {
    pending = ctx.assets.fetch("/catalog/index.json").then(async (response) => {
      if (!response.ok) throw new Error(`Catalog index unavailable (HTTP ${response.status})`);
      return prepare((await response.json()) as CatalogIndex);
    });
    pending.catch(() => indexCache.delete(reader));
    indexCache.set(reader, pending);
  }
  return await pending;
}

const STOP_WORDS = new Set(["a", "an", "the", "to", "of", "for", "in", "on", "by", "and", "or", "with", "api", "lark", "feishu", "open", "apis", "v1", "v2", "v3", "v4", "v5", "v6"]);

function tokens(query: string): string[] {
  const parts: string[] = query.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const words = parts.filter((p) => !STOP_WORDS.has(p));
  return [...new Set(words.length ? words : parts)];
}

/** Word plus its singular form ("messages" → "message"). */
function forms(word: string): string[] {
  return word.length > 3 && word.endsWith("s") ? [word, word.slice(0, -1)] : [word];
}

function scoreApi(api: PreparedApi, wordForms: string[][], phrase: string, dotted: string, slashed: string): number {
  let candidate = false;
  for (const fs of wordForms) {
    for (const f of fs) {
      if (api.all.includes(f)) {
        candidate = true;
        break;
      }
    }
    if (candidate) break;
  }
  if (!candidate) return 0;
  let score = 0;
  let matched = 0;
  for (const fs of wordForms) {
    let best = 0;
    for (const word of fs) {
      if (api.name.includes(`.${word}.`)) best = Math.max(best, 6);
      else if (api.name.includes(word)) best = Math.max(best, 4);
      if (api.path.includes(`/${word}/`) || api.path.includes(`/${word}s/`)) best = Math.max(best, 5);
      else if (api.path.includes(word)) best = Math.max(best, 3);
      if (api.title.includes(word)) best = Math.max(best, 4);
      else if (api.desc.includes(word)) best = Math.max(best, 2);
    }
    if (best > 0) matched++;
    score += best;
  }
  if (matched === 0) return 0;
  score *= 0.5 + matched / wordForms.length;
  if (wordForms.length > 1) {
    if (api.title === phrase) score += 10;
    else if (api.title.includes(phrase) || api.desc.includes(phrase)) score += 5;
  }
  if (api.name.endsWith(`.${dotted}.`) || api.path.includes(slashed)) score += 8;
  if (api.core) score += 2;
  return score;
}

function placeholder(schema: JsonSchema | undefined): unknown {
  if (!schema) return undefined;
  if (schema.default !== undefined) return schema.default;
  const exampleSchema = schema as JsonSchema & { example?: unknown };
  if (exampleSchema.example !== undefined) return exampleSchema.example;
  if (schema.enum?.length) return schema.enum[0];
  switch (schema.type) {
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    case "array":
      return schema.items ? [placeholder(schema.items)].filter((value) => value !== undefined) : [];
    case "object": {
      const result: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(schema.properties ?? {})) {
        const value = placeholder(property);
        if (value !== undefined) result[name] = value;
      }
      return result;
    }
    default:
      return "<string>";
  }
}

function buildCallExample(detail: ApiDetail): Record<string, unknown> {
  const example: Record<string, unknown> = { method: detail.method, path: detail.path };
  const query: Record<string, unknown> = {};
  for (const [name, property] of Object.entries(detail.query?.properties ?? {})) {
    const value = placeholder(property);
    if (value !== undefined) query[name] = value;
  }
  if (Object.keys(query).length) example.query = query;

  const body: Record<string, unknown> = {};
  for (const [name, property] of Object.entries(detail.body?.properties ?? {})) {
    const value = placeholder(property);
    if (value !== undefined) body[name] = value;
  }
  if (Object.keys(body).length) example.body = body;
  return compact(example);
}

function validateExactlyOne(name: unknown, docUrl: unknown): void {
  const hasName = typeof name === "string" && name.trim().length > 0;
  const hasDoc = typeof docUrl === "string" && docUrl.trim().length > 0;
  if (hasName === hasDoc) throw new ToolInputError("Provide exactly one of 'name' or 'doc_url'.");
}

function validDocUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ToolInputError("doc_url must be an https://open.larksuite.com/document/... or https://open.feishu.cn/document/... URL.");
  }
  if (
    url.protocol !== "https:" ||
    (url.hostname !== "open.larksuite.com" && url.hostname !== "open.feishu.cn") ||
    url.port ||
    url.username ||
    url.password ||
    !url.pathname.startsWith("/document/")
  ) {
    throw new ToolInputError("doc_url must be an https://open.larksuite.com/document/... or https://open.feishu.cn/document/... URL.");
  }
  if (!url.pathname.endsWith(".md")) url.pathname = `${url.pathname}.md`;
  return url.toString();
}

export const catalogTools: ToolDefinition[] = [
  {
    name: "lark_api_search",
    title: "Search Lark Open API catalog",
    description:
      "Searches the bundled Lark/Feishu Open API catalog and documentation index. Returns ranked API names, methods, paths, descriptions and user/bot identities. Workflow: search here, inspect one API with lark_api_describe, then call it with lark_api_read for GET or lark_api_write for other methods. Identities indicate whether user access, bot access, or both are supported.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search terms, API dotted name, or path fragments such as im/v1/messages." },
        limit: { type: "integer", description: "Maximum API and documentation results; default 10, maximum 30.", default: 10 },
        include_docs: { type: "boolean", description: "Whether to include matching documentation pages; default true.", default: true },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: { query: string; limit?: number; include_docs?: boolean }, ctx) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) throw new ToolInputError("query is required and cannot be empty.");
      const limit = clampInt(args.limit, 1, 30, 10);
      const includeDocs = args.include_docs !== false;
      const index = await loadIndex(ctx);
      const words = tokens(query);
      if (!words.length) throw new ToolInputError("query must contain letters or numbers.");
      const phrase = words.join(" ");
      const dotted = words.join(".");
      const slashed = words.join("/");
      const wordForms = words.map(forms);

      const apis = words.length
        ? index.apis
            .map((api) => ({ row: api.row, score: scoreApi(api, wordForms, phrase, dotted, slashed) }))
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score || a.row[0].localeCompare(b.row[0]))
            .slice(0, limit)
            .map(({ row }) => ({ name: row[0], method: row[1], path: row[2], description: row[3], identities: row[4] }))
        : [];

      const docs: Array<{ title: string; url: string }> = [];
      if (includeDocs) {
        const matches = index.docs
          .map((doc) => {
            let matched = 0;
            for (const fs of wordForms) if (fs.some((f) => doc.lower.includes(f))) matched++;
            let score = matched === 0 ? 0 : matched * (0.5 + matched / wordForms.length);
            if (score > 0 && doc.lower === phrase) score += 3;
            if (score > 0 && doc.server) score += 0.5;
            return { title: doc.title, url: doc.url, score };
          })
          .filter((doc) => doc.score > 0)
          .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
          .slice(0, limit)
          .map(({ title, url }) => ({ title, url }));
        docs.push(...matches);
      }
      return ok(compact({ apis, docs }));
    },
  },
  {
    name: "lark_api_describe",
    title: "Describe a Lark Open API",
    description:
      "Returns the exact method, path, identities and compact path/query/body JSON Schema for one API name, plus an argument example for lark_api_read or lark_api_write. It can also fetch an allowed official Lark or Feishu document URL as Markdown. Workflow: use lark_api_search first to find a name.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact API name from lark_api_search, such as im.v1.message.create." },
        doc_url: { type: "string", description: "Official https://open.larksuite.com/document/... or https://open.feishu.cn/document/... URL." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: { name?: string; doc_url?: string }, ctx) {
      validateExactlyOne(args.name, args.doc_url);
      if (typeof args.doc_url === "string") {
        const url = validDocUrl(args.doc_url.trim());
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new ToolInputError(`Documentation fetch failed with HTTP ${response.status}.`);
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > 300 * 1024) {
          const bytes = new Uint8Array(buffer, 0, 300 * 1024);
          const text = truncate(new TextDecoder().decode(bytes), 40_000);
          return ok(compact({ url, markdown: text }));
        }
        const markdown = truncate(new TextDecoder().decode(buffer), 40_000);
        return ok(compact({ url, markdown }));
      }

      const name = String(args.name).trim();
      const index = await loadIndex(ctx);
      const found = index.apis.find((api) => api.row[0] === name);
      if (!found) throw new ToolInputError(`Unknown API name '${name}'. Use lark_api_search to find an exact API name.`);
      const details = await loadProject(ctx, name.split(".")[0] ?? "");
      const detail = details?.[name];
      if (!detail) throw new ToolInputError(`Unknown API name '${name}'. Use lark_api_search to find an exact API name.`);
      return ok(compact({
        name,
        method: detail.method,
        path: detail.path,
        description: detail.description,
        identities: detail.identities,
        path_params: detail.path_params,
        query: detail.query,
        body: detail.body,
        call_example: buildCallExample(detail),
      }));
    },
  },
];
