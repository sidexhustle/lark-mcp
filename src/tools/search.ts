import type { ToolDefinition } from "../mcp/types";
import { LarkError } from "../lark/types";
import { clampInt, compact, ok, seg, toIso, truncate, ToolInputError } from "./_shared";
import { docUrl, parseDocRef, resolveWikiNode } from "./_refs";

function textValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function stripHighlight(value: unknown): string | undefined {
  const text = textValue(value);
  return text?.replace(/<\/?h>/gi, "").replace(/<[^>]+>/g, "").trim();
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = textValue(obj[key]);
    if (value) return value;
  }
  return undefined;
}

function markdownTable(rows: unknown[][]): string {
  if (!rows.length) return "";
  const escaped = rows.map((row) => row.map((cell) => String(cell ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")));
  const width = Math.max(...escaped.map((row) => row.length));
  const head = escaped[0]!.map((cell) => cell || "");
  while (head.length < width) head.push("");
  const lines = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`];
  for (const row of escaped.slice(1)) {
    while (row.length < width) row.push("");
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines.join("\n");
}

async function fetchDriveMetadata(ctx: any, type: string, token: string) {
  const res = await ctx.lark.request({
    method: "POST",
    path: "/open-apis/drive/v1/metas/batch_query",
    body: {
      request_docs: [{ doc_token: token, doc_type: type === "slides" ? "file" : type }],
      with_url: true,
    },
  });
  return res.data?.docs?.[0] ?? res.data?.items?.[0] ?? res.data?.metas?.[0] ?? {};
}

export const searchTools: ToolDefinition[] = [
  {
    name: "search",
    title: "Search Lark docs and Wiki",
    description:
      "Search docs and Wiki accessible to the connected user. Returns stable typed IDs (docx:, wiki:, sheet:, bitable:) that can be passed to fetch, plus citation URLs and snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords or a phrase.", minLength: 1 },
        limit: { type: "integer", description: "Maximum results to return. Default 10, maximum 20.", minimum: 1, maximum: 20, default: 10 },
        types: { type: "array", description: "Optional result type filter, for example docx, wiki, sheet or bitable.", items: { type: "string" }, maxItems: 10 },
        page_token: { type: "string", description: "Optional continuation token returned by a previous search." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { title: "Search Lark docs and Wiki", readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const query = String(args.query ?? "").trim();
      if (!query) throw new ToolInputError("query: provide a non-empty search query");
      const limit = clampInt(args.limit, 1, 20, 10);
      const types = Array.isArray(args.types) ? args.types.map((v: unknown) => String(v).trim()).filter(Boolean) : [];
      const body: Record<string, unknown> = { query, page_size: limit, doc_filter: {}, wiki_filter: {} };
      if (typeof args.page_token === "string" && args.page_token.trim()) body.page_token = args.page_token.trim();
      if (types.length) {
        body.doc_filter = { doc_types: types };
        body.wiki_filter = { obj_types: types };
      }
      const res = await ctx.lark.request<{ res_units?: unknown[]; results?: unknown[]; total?: number; has_more?: boolean; page_token?: string }>({
        method: "POST",
        path: "/open-apis/search/v2/doc_wiki/search",
        body,
      });
      const data = res.data ?? ({} as any);
      const items = (Array.isArray(data.res_units) ? data.res_units : Array.isArray(data.results) ? data.results : []) as unknown[];
      const results = items.map((raw) => {
        const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const meta = (item.result_meta && typeof item.result_meta === "object" ? item.result_meta : {}) as Record<string, unknown>;
        const typeRaw = firstString(meta, ["doc_types", "doc_type", "obj_type", "type"]) ??
          firstString(item, ["doc_types", "entity_type", "obj_type", "type"]);
        const type = String(typeRaw ?? "").toLowerCase().replace(/s$/, (suffix, offset, source) => source.endsWith("sheets") ? "sheet" : suffix);
        const normalizedType = type === "docs" ? "docx" : type === "multidimensionaltable" || type === "base" ? "bitable" : type;
        const token = firstString(item, ["token", "obj_token", "doc_token", "node_token", "resource_id"]) ??
          firstString(meta, ["token", "obj_token", "doc_token", "node_token"]) ??
          firstString(item, ["id"]);
        if (!token) return null;
        const stableType = normalizedType || "docx";
        const url = firstString(meta, ["url", "web_url"]) ?? firstString(item, ["url", "web_url"]) ?? docUrl(ctx.lark, stableType as any, token);
        const updatedString = firstString(meta, ["update_time_iso", "modified_time_iso"]) ?? firstString(item, ["update_time_iso", "modified_time_iso"]);
        const updatedNumber = meta.update_time ?? meta.modified_time ?? item.update_time ?? item.modified_time;
        const updated = updatedString ?? (typeof updatedNumber === "number" || typeof updatedNumber === "string" ? String(updatedNumber) : undefined);
        const owner = firstString(meta, ["owner", "owner_id", "creator"]) ?? firstString(item, ["owner", "owner_id", "creator"]);
        const snippet = firstString(item, ["summary", "snippet", "highlight", "content"]) ?? stripHighlight(item.title_highlighted);
        return compact({
          id: `${stableType}:${token}`,
          title: stripHighlight(item.title) ?? stripHighlight(item.title_highlighted) ?? "Untitled",
          url,
          type: stableType,
          owner,
          updated_at: updated ? toIso(updated) ?? updated : undefined,
          snippet,
        });
      }).filter(Boolean);
      return ok(compact({ results, has_more: data.has_more, page_token: data.page_token }));
    },
  },
  {
    name: "fetch",
    title: "Fetch Lark document content",
    description:
      "Fetch one Lark resource by typed search ID, Lark URL, or bare docx token. Returns title, readable text, citation URL and metadata. Supports docx, wiki, sheet and Bitable; unsupported types return metadata and access guidance.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "A typed ID from search (docx:..., wiki:..., sheet:..., bitable:...), a Lark document URL, or a bare docx token.", minLength: 1 },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { title: "Fetch Lark document content", readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const ref = parseDocRef(String(args.id ?? "").trim());
      let type = ref.type;
      let token = ref.token;
      let url = docUrl(ctx.lark, type, token);
      let title: string | undefined;
      let text = "";
      let metadata: Record<string, unknown> = {};

      if (type === "wiki") {
        const node = await resolveWikiNode(ctx.lark, token);
        type = (node.obj_type as any) || "wiki";
        token = node.obj_token || token;
        title = node.title;
        url = node.url ?? docUrl(ctx.lark, type as any, token);
        metadata = compact({ space_id: node.space_id, node_token: node.node_token, obj_type: node.obj_type, obj_token: node.obj_token });
      }

      if (type === "docx" || type === "doc") {
        try {
          const res = await ctx.lark.request<any>({
            method: "POST",
            path: `/open-apis/docs_ai/v1/documents/${seg(token)}/fetch`,
            body: {
              format: "markdown",
              extra_param: '{"enable_user_cite_reference_map":true,"return_html5_block_data":true}',
              export_option: { export_block_id: false, export_style_attrs: false, export_cite_extra_data: false },
            },
          });
          const document = res.data?.document ?? res.data;
          title = title ?? firstString(document ?? {}, ["title", "document_title"]);
          text = textValue(document?.content) ?? textValue(res.data?.content) ?? "";
        } catch (err) {
          const message = err instanceof Error ? err.message : "";
          const unsupported = err instanceof LarkError && (err.code === 404 || /not found|unsupported|not support/i.test(message));
          if (!unsupported) throw err;
          const raw = await ctx.lark.request<any>({
            method: "GET",
            path: `/open-apis/docx/v1/documents/${seg(token)}/raw_content`,
          });
          text = textValue(raw.data?.content) ?? "";
        }
        if (!title) {
          const info = await ctx.lark.request<any>({ method: "GET", path: `/open-apis/docx/v1/documents/${seg(token)}` });
          title = firstString(info.data?.document ?? info.data ?? {}, ["title", "document_title", "name"]);
        }
      } else if (type === "sheet") {
        const info = await ctx.lark.request<any>({ method: "GET", path: `/open-apis/sheets/v3/spreadsheets/${seg(token)}` });
        title = firstString(info.data?.spreadsheet ?? info.data ?? {}, ["title", "name"]);
        const sheets = await ctx.lark.request<any>({ method: "GET", path: `/open-apis/sheets/v3/spreadsheets/${seg(token)}/sheets/query` });
        const sheetList = sheets.data?.sheets ?? sheets.data?.items ?? [];
        const first = Array.isArray(sheetList) ? sheetList[0] as Record<string, unknown> : undefined;
        const sheetId = first ? firstString(first, ["sheet_id", "id"]) : undefined;
        const sheetTitle = first ? firstString(first, ["title", "name"]) : undefined;
        if (sheetId) {
          const range = `${sheetId}!A1:Z200`;
          const values = await ctx.lark.request<any>({
            method: "GET",
            path: `/open-apis/sheets/v2/spreadsheets/${seg(token)}/values/${seg(range)}`,
          });
          const matrix = values.data?.valueRange?.values ?? values.data?.values ?? [];
          text = [`Sheets: ${sheetList.map((s: any) => s.title ?? s.name ?? s.sheet_id).join(", ")}`,
            `First sheet: ${sheetTitle ?? sheetId}`,
            markdownTable(Array.isArray(matrix) ? matrix.slice(0, 200).map((r: unknown) => Array.isArray(r) ? r : [r]) : [])].filter(Boolean).join("\n\n");
        } else {
          text = `Sheets: ${sheetList.map((s: any) => s.title ?? s.name ?? s.sheet_id).join(", ")}`;
        }
        metadata = compact({ sheets: sheetList });
      } else if (type === "bitable") {
        const tablesRes = await ctx.lark.request<any>({
          method: "GET",
          path: `/open-apis/bitable/v1/apps/${seg(token)}/tables`,
          query: { page_size: 20 },
        });
        const tables = tablesRes.data?.items ?? tablesRes.data?.tables ?? [];
        const first = Array.isArray(tables) ? tables[0] as Record<string, unknown> : undefined;
        const tableId = first ? firstString(first, ["table_id", "id"]) : undefined;
        let fields: unknown[] = [];
        let records: unknown[] = [];
        if (tableId) {
          const fieldsRes = await ctx.lark.request<any>({
            method: "GET",
            path: `/open-apis/bitable/v1/apps/${seg(token)}/tables/${seg(tableId)}/fields`,
            query: { page_size: 100 },
          });
          fields = fieldsRes.data?.items ?? fieldsRes.data?.fields ?? [];
          const recordsRes = await ctx.lark.request<any>({
            method: "GET",
            path: `/open-apis/bitable/v1/apps/${seg(token)}/tables/${seg(tableId)}/records`,
            query: { page_size: 50 },
          });
          records = recordsRes.data?.items ?? recordsRes.data?.records ?? [];
        }
        text = [
          `Tables: ${tables.map((t: any) => t.name ?? t.table_id).join(", ")}`,
          `Fields: ${fields.map((f: any) => f.field_name ?? f.name ?? f.field_id).join(", ")}`,
          `Records: ${JSON.stringify(records.slice(0, 50))}`,
        ].join("\n\n");
        metadata = compact({ tables, fields });
      } else {
        const meta = await fetchDriveMetadata(ctx, type, token);
        title = firstString(meta, ["title", "name", "file_name"]);
        url = firstString(meta, ["url", "web_url"]) ?? url;
        text = `This ${type} resource is available in Lark Drive. Open the citation URL or use the Drive download/export tools for file content.`;
        metadata = compact({ type, title, token, meta });
      }

      const output = compact({
        id: `${type}:${token}`,
        title: title ?? "Untitled",
        text: truncate(text || "No readable text was returned.", 60_000),
        url,
        metadata,
      });
      return ok(output);
    },
  },
];
