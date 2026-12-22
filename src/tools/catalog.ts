import type { JsonSchema, ToolDefinition, ToolContext } from "../mcp/types";
import { compact, clampInt, ok, ToolInputError, truncate } from "./_shared";

interface ApiDetail {
  name?: string;
  method: string;
  path: string;
  description: string;
  identities: string[];
  path_params?: JsonSchema;
  query?: JsonSchema;
  body?: JsonSchema;
}

/**
 * A TSV catalog held as one string. Searching scans the lower-cased copy with native `indexOf`
 * and parses only the matching lines, which keeps cold-isolate CPU low (no JSON.parse of the
 * whole catalog, no per-row objects).
 */
interface Corpus {
  /** Original text with a leading "\n" so every line starts after a newline. */
  text: string;
  lower: string;
  /** Start offset (in `text`) of each line. */
  starts: number[];
}

const DOC_BASE = "https://open.larksuite.com/document/";

// Frequently used business domains get a small ranking prior.
const CORE_PROJECTS = new Set(["im", "contact", "calendar", "docx", "drive", "wiki", "task", "bitable", "sheets", "approval", "search", "vc", "minutes", "attendance", "okr", "board", "authen"]);

// Cached per isolate and per asset reader (the MCP layer reuses one reader per isolate).
const corpusCache = new WeakMap<object, Map<string, Promise<Corpus>>>();

function loadCorpus(ctx: ToolContext, file: "apis" | "docs"): Promise<Corpus> {
  const reader = ctx.assets as unknown as object;
  let files = corpusCache.get(reader);
  if (!files) {
    files = new Map();
    corpusCache.set(reader, files);
  }
  let pending = files.get(file);
  if (!pending) {
    pending = ctx.assets.fetch(`/catalog/${file}.tsv`).then(async (response) => {
      if (!response.ok) throw new Error(`Catalog unavailable (HTTP ${response.status})`);
      const text = `\n${(await response.text()).replace(/\n+$/, "")}`;
      const starts: number[] = [];
      for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
      return { text, lower: text.toLowerCase(), starts };
    });
    pending.catch(() => files!.delete(file));
    files.set(file, pending);
  }
  return pending;
}

function lineAt(c: Corpus, row: number): string {
  const start = c.starts[row]!;
  const end = row + 1 < c.starts.length ? c.starts[row + 1]! - 1 : c.text.length;
  return c.text.slice(start, end);
}

/** Index of the line containing `offset`. */
function rowOf(c: Corpus, offset: number): number {
  let lo = 0;
  let hi = c.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (c.starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Rows containing any of the given strings, found with native indexOf over the whole corpus. */
function candidateRows(c: Corpus, needles: string[]): Set<number> {
  const rows = new Set<number>();
  for (const needle of needles) {
    let i = c.lower.indexOf(needle);
    while (i !== -1) {
      const row = rowOf(c, i);
      rows.add(row);
      const next = row + 1 < c.starts.length ? c.starts[row + 1]! : c.lower.length;
      i = c.lower.indexOf(needle, next);
    }
  }
  return rows;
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

interface ApiRow {
  name: string;
  method: string;
  path: string;
  identities: string[];
  description: string;
}

function parseApiLine(line: string): ApiRow {
  const [name = "", method = "", path = "", identities = "", description = ""] = line.split("\t");
  return { name, method, path, identities: identities ? identities.split(",") : [], description };
}

function scoreApi(api: ApiRow, wordForms: string[][], phrase: string, dotted: string, slashed: string): number {
  const name = `.${api.name.toLowerCase()}.`;
  const path = `${api.path.toLowerCase()}/`;
  const desc = api.description.toLowerCase();
  const cut = desc.indexOf(" - ");
  const title = cut >= 0 ? desc.slice(0, cut) : desc;
  let score = 0;
  let matched = 0;
  for (const fs of wordForms) {
    let best = 0;
    for (const word of fs) {
      if (name.includes(`.${word}.`)) best = Math.max(best, 6);
      else if (name.includes(word)) best = Math.max(best, 4);
      if (path.includes(`/${word}/`) || path.includes(`/${word}s/`)) best = Math.max(best, 5);
      else if (path.includes(word)) best = Math.max(best, 3);
      if (title.includes(word)) best = Math.max(best, 4);
      else if (desc.includes(word)) best = Math.max(best, 2);
    }
    if (best > 0) matched++;
    score += best;
  }
  if (matched === 0) return 0;
  score *= 0.5 + matched / wordForms.length;
  if (wordForms.length > 1) {
    if (title === phrase) score += 10;
    else if (title.includes(phrase) || desc.includes(phrase)) score += 5;
  }
  if (name.endsWith(`.${dotted}.`) || path.includes(slashed)) score += 8;
  if (CORE_PROJECTS.has(api.name.slice(0, api.name.indexOf(".")))) score += 2;
  return score;
}

/** Finds the catalog line for an exact API name. */
function findApi(c: Corpus, name: string): ApiRow | null {
  const i = c.text.indexOf(`\n${name}\t`);
  return i === -1 ? null : parseApiLine(lineAt(c, rowOf(c, i + 1)));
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
      "Searches the bundled catalog of 1,271 Lark/Feishu Open APIs and the English documentation index. Returns ranked API names, methods, paths, descriptions and user/bot identities. Workflow: search here, inspect one API with lark_api_describe, then call it with lark_api_read for GET or lark_api_write for other methods. Identities indicate whether user access, bot access, or both are supported.",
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
      const words = tokens(query);
      if (!words.length) throw new ToolInputError("query must contain letters or numbers.");
      const phrase = words.join(" ");
      const dotted = words.join(".");
      const slashed = words.join("/");
      const wordForms = words.map(forms);
      const needles = [...new Set(wordForms.flat())];

      const corpus = await loadCorpus(ctx, "apis");
      const apis = [...candidateRows(corpus, needles)]
        .map((row) => {
          const api = parseApiLine(lineAt(corpus, row));
          return { api, score: scoreApi(api, wordForms, phrase, dotted, slashed) };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || a.api.name.localeCompare(b.api.name))
        .slice(0, limit)
        .map(({ api }) => api);

      const docs: Array<{ title: string; url: string }> = [];
      if (includeDocs) {
        const docCorpus = await loadCorpus(ctx, "docs");
        const matches = [...candidateRows(docCorpus, needles)]
          .map((row) => {
            const [title = "", suffix = ""] = lineAt(docCorpus, row).split("\t");
            const lower = title.toLowerCase();
            let matched = 0;
            for (const fs of wordForms) if (fs.some((f) => lower.includes(f))) matched++;
            let score = matched === 0 ? 0 : matched * (0.5 + matched / wordForms.length);
            if (score > 0 && lower === phrase) score += 3;
            if (score > 0 && suffix.startsWith("server-docs/")) score += 0.5;
            return { title, url: DOC_BASE + suffix, score };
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
      if (!/^[A-Za-z0-9_.]{3,120}$/.test(name)) throw new ToolInputError(`Invalid API name '${name}'. Use lark_api_search to find an exact API name.`);
      const found = findApi(await loadCorpus(ctx, "apis"), name);
      if (!found) throw new ToolInputError(`Unknown API name '${name}'. Use lark_api_search to find an exact API name.`);
      const response = await ctx.assets.fetch(`/catalog/api/${name}.json`);
      const detail = response.ok ? ((await response.json()) as ApiDetail) : null;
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
