import type { JsonSchema, ToolDefinition, ToolContext } from "../mcp/types";
import { compact, clampInt, ok, ToolInputError, truncate } from "./_shared";

type ApiIndexRow = [string, string, string, string, string[]];
type DocIndexRow = [string, string, string];
interface CatalogIndex {
  v: number;
  source: string;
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

let indexCache: WeakMap<object, Promise<CatalogIndex>> | undefined;

function getIndexCache(): WeakMap<object, Promise<CatalogIndex>> {
  if (!indexCache) indexCache = new WeakMap();
  return indexCache;
}

async function loadIndex(ctx: ToolContext): Promise<CatalogIndex> {
  const cache = getIndexCache();
  const reader = ctx.assets as unknown as object;
  let pending = cache.get(reader);
  if (!pending) {
    pending = ctx.assets.fetch("/catalog/index.json").then(async (response) => {
      if (!response.ok) throw new Error(`Catalog index unavailable (HTTP ${response.status})`);
      return await response.json() as CatalogIndex;
    });
    cache.set(reader, pending);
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

// Frequently used business domains get a small ranking prior.
const CORE_PROJECTS = new Set(["im", "contact", "calendar", "docx", "drive", "wiki", "task", "bitable", "sheets", "approval", "search", "vc", "minutes", "attendance", "okr", "board", "authen"]);

function scoreApi(row: ApiIndexRow, words: string[], phrase: string): number {
  const [name, , path, description] = row;
  const hayName = name.toLowerCase();
  const nameSegments = hayName.split(".");
  const hayPath = path.toLowerCase();
  const pathSegments = hayPath.split("/");
  const hayDescription = description.toLowerCase();
  const title = hayDescription.split(" - ")[0] ?? "";
  let score = 0;
  let matched = 0;
  for (const raw of words) {
    let best = 0;
    for (const word of forms(raw)) {
      if (nameSegments.includes(word)) best = Math.max(best, 6);
      else if (hayName.includes(word)) best = Math.max(best, 4);
      if (pathSegments.includes(word) || pathSegments.includes(`${word}s`)) best = Math.max(best, 5);
      else if (hayPath.includes(word)) best = Math.max(best, 3);
      if (title.includes(word)) best = Math.max(best, 4);
      else if (hayDescription.includes(word)) best = Math.max(best, 2);
    }
    if (best > 0) matched++;
    score += best;
  }
  if (matched === 0) return 0;
  score *= 0.5 + matched / words.length;
  if (phrase.includes(" ")) {
    if (title === phrase) score += 10;
    else if (title.includes(phrase) || hayDescription.includes(phrase)) score += 5;
  }
  const dotted = phrase.replace(/\s+/g, ".");
  if (hayName === dotted || hayName.endsWith(`.${dotted}`) || hayPath.includes(phrase.replace(/\s+/g, "/"))) score += 8;
  if (CORE_PROJECTS.has(nameSegments[0] ?? "")) score += 2;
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

      const apis = words.length
        ? index.apis
            .map((row) => ({ row, score: scoreApi(row, words, phrase) }))
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score || a.row[0].localeCompare(b.row[0]))
            .slice(0, limit)
            .map(({ row }) => ({ name: row[0], method: row[1], path: row[2], description: row[3], identities: row[4] }))
        : [];

      const docs: Array<{ title: string; url: string }> = [];
      if (includeDocs) {
        const matches = index.docs
          .map((row) => {
            const title = row[0].toLowerCase();
            let matched = 0;
            for (const word of words) if (forms(word).some((f) => title.includes(f))) matched++;
            let score = matched === 0 ? 0 : matched * (0.5 + matched / words.length);
            if (score > 0 && title === phrase) score += 3;
            if (score > 0 && row[1].includes("/server-docs/")) score += 0.5;
            return { title: row[0], url: row[1], score };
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
      const found = index.apis.find((row) => row[0] === name);
      if (!found) throw new ToolInputError(`Unknown API name '${name}'. Use lark_api_search to find an exact API name.`);
      const project = name.split(".")[0];
      const response = await ctx.assets.fetch(`/catalog/apis/${project}.json`);
      if (!response.ok) throw new ToolInputError(`API detail unavailable for '${name}'.`);
      const details = await response.json() as Record<string, ApiDetail>;
      const detail = details[name];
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
