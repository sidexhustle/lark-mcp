import type { LarkRequest, QueryValue } from "../lark/types";
import type { JsonSchema, ToolDefinition } from "../mcp/types";
import { clampInt, ok, ToolInputError } from "./_shared";

const identityProp: JsonSchema = {
  type: "string",
  enum: ["user", "bot"],
  description: "Call as the connected user (default) or as the Lark app's bot (tenant token). Check `identities` from lark_api_describe.",
};

const queryProp: JsonSchema = {
  type: "object",
  description: 'Query parameters, e.g. {"user_id_type":"open_id","page_size":50}. Arrays become repeated parameters.',
  additionalProperties: { type: ["string", "number", "boolean", "array"] },
};

const pathProp: JsonSchema = {
  type: "string",
  description:
    "Open API path starting with /open-apis/, with path parameters filled in and URL-encoded, e.g. /open-apis/im/v1/chats/oc_123/members. Find paths with lark_api_search.",
  minLength: 11,
  maxLength: 2048,
};

function asQuery(q: unknown): Record<string, QueryValue> | undefined {
  if (q === undefined || q === null) return undefined;
  if (typeof q !== "object" || Array.isArray(q)) throw new ToolInputError("query must be an object");
  return q as Record<string, QueryValue>;
}

/** Merges paginated `data` objects: array fields are concatenated, other fields come from the last page. */
function mergePages(pages: Array<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const page of pages) {
    for (const [k, v] of Object.entries(page)) {
      if (Array.isArray(v) && Array.isArray(out[k])) out[k] = [...(out[k] as unknown[]), ...v];
      else out[k] = v;
    }
  }
  return out;
}

export const apiTools: ToolDefinition[] = [
  {
    name: "lark_api_read",
    title: "Call a Lark API (read)",
    description:
      "Calls any Lark Open API GET endpoint and returns its `data` object. Use for anything the dedicated lark_* tools do not cover: find the endpoint with lark_api_search, check parameters with lark_api_describe, then call. Set page_all to follow page_token pagination (array fields are merged). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        path: pathProp,
        query: queryProp,
        identity: identityProp,
        page_all: { type: "boolean", description: "Follow has_more/page_token pagination and merge pages (default false)." },
        max_pages: { type: "integer", minimum: 1, maximum: 10, description: "Page limit when page_all is true (default 5)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { title: "Call a Lark API (read)", readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const base: LarkRequest = { method: "GET", path: String(args.path), query: asQuery(args.query), identity: args.identity };
      if (!args.page_all) {
        const res = await ctx.lark.request(base);
        return ok(res.data ?? {});
      }
      const maxPages = clampInt(args.max_pages, 1, 10, 5);
      const pages: Array<Record<string, unknown>> = [];
      let pageToken: string | undefined;
      let hasMore = false;
      for (let i = 0; i < maxPages; i++) {
        const res = await ctx.lark.request<Record<string, unknown>>({ ...base, query: { ...(base.query ?? {}), ...(pageToken ? { page_token: pageToken } : {}) } });
        const data = res.data ?? {};
        pages.push(data);
        const next = (data.page_token ?? data.next_page_token) as string | undefined;
        hasMore = Boolean(data.has_more) && Boolean(next);
        if (!hasMore) break;
        pageToken = next;
      }
      const merged = mergePages(pages);
      merged.has_more = hasMore;
      if (hasMore && pageToken) merged.page_token = pageToken;
      else delete merged.page_token;
      return ok({ ...merged, pages_fetched: pages.length });
    },
  },
  {
    name: "lark_api_write",
    title: "Call a Lark API (write)",
    description:
      "Calls any Lark Open API endpoint with POST, PUT, PATCH or DELETE and returns its `data` object. Use when no dedicated lark_* tool fits (find it with lark_api_search, check the body with lark_api_describe). This can create, change or delete real data — confirm the intent with the user first. Some read APIs (searches, batch queries) also use POST.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["POST", "PUT", "PATCH", "DELETE"], description: "HTTP method of the endpoint." },
        path: pathProp,
        query: queryProp,
        body: { type: ["object", "array"], description: "JSON request body as documented for the endpoint." },
        identity: identityProp,
      },
      required: ["method", "path"],
      additionalProperties: false,
    },
    annotations: { title: "Call a Lark API (write)", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    write: true,
    async handler(args, ctx) {
      const res = await ctx.lark.request({
        method: args.method,
        path: String(args.path),
        query: asQuery(args.query),
        body: args.body,
        identity: args.identity,
      });
      return ok(res.data ?? {});
    },
  },
];
