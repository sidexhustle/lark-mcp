import type { ToolDefinition } from "../mcp/types";
import { compact, ok, seg, ToolInputError } from "./_shared";
import { parseDocRef, resolveWikiNode } from "./_refs";

type AnyArgs = Record<string, unknown>;

function text(args: AnyArgs, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}

async function resolveAppToken(args: AnyArgs, lark: any): Promise<{ appToken: string; tableId?: string }> {
  const raw = text(args, "app_token") ?? text(args, "base") ?? text(args, "base_url") ?? text(args, "url");
  if (!raw) throw new ToolInputError("app_token: required Base URL, wiki URL, or app_token");
  if (/^[A-Za-z0-9_-]+$/.test(raw)) {
    return { appToken: raw, tableId: text(args, "table_id") };
  }
  const ref = parseDocRef(raw, "bitable");
  let appToken = ref.token;
  let tableId = ref.params.table ?? text(args, "table_id");
  if (ref.type === "wiki") {
    const node = await resolveWikiNode(lark, ref.token);
    if (node.obj_type !== "bitable" || !node.obj_token) throw new ToolInputError("Wiki node does not resolve to a Bitable Base");
    appToken = node.obj_token;
  } else if (ref.type !== "bitable") {
    throw new ToolInputError("Expected a Base URL, wiki URL resolving to Bitable, or app_token");
  }
  return { appToken, tableId };
}

function flattenValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    return value.map(flattenValue);
  }
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(value)) {
      const iso = new Date(value.includes(" ") ? value.replace(" ", "T") + (value.includes("T") ? "" : "Z") : value + (value.includes("T") ? "" : "T00:00:00Z"));
      if (!Number.isNaN(iso.getTime())) return iso.toISOString();
    }
    return value;
  }
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.segments)) {
      return v.segments.map((s) => typeof s === "object" && s && "text" in s ? (s as Record<string, unknown>).text : s).join("");
    }
    if (typeof v.text === "string") return v.text;
    if (typeof v.name === "string") {
      return compact({ name: v.name, id: v.id, open_id: v.open_id, union_id: v.union_id, email: v.email });
    }
    if (typeof v.link === "string") return compact({ text: v.text, link: v.link });
    if (typeof v.url === "string") return compact({ text: v.text, url: v.url });
    if (typeof v.record_id === "string") return v.record_id;
  }
  return value;
}

function parseOffset(value: unknown): number {
  if (value === undefined || value === null || value === "") return 0;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new ToolInputError("page_token: invalid offset; use a page_token returned by this tool");
  }
  return n;
}

function clampLimit(value: unknown): number {
  if (value === undefined) return 50;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new ToolInputError("limit: expected an integer from 1 to 200");
  const integer = Math.trunc(n);
  if (integer < 1 || integer > 200) throw new ToolInputError("limit: expected an integer from 1 to 200");
  return integer;
}

const baseRefProps = {
  app_token: { type: "string" as const, description: "Base app_token, or a /base/<token>, /wiki/<token>, or base/wiki URL. Obtain it from the Base URL or wiki node." },
  base_url: { type: "string" as const, description: "Alias for app_token: Base or wiki URL." },
  base: { type: "string" as const, description: "Alias for app_token: Base URL, wiki URL, or bare app_token." },
  table_id: { type: "string" as const, description: "Table ID. May also come from the Base URL's table query parameter." },
};

export const baseTools: ToolDefinition[] = [
  {
    name: "lark_base_get_schema",
    title: "Get Base schema",
    description: "Lists v3 Base tables and fields. Lists fields for table_id or for all tables when there are 5 or fewer.",
    inputSchema: { type: "object", properties: { ...baseRefProps }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      const tablesRes = await ctx.lark.request<{ tables?: Record<string, unknown>[]; items?: Record<string, unknown>[] }>({
        method: "GET",
        path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables`,
        query: { offset: 0, limit: 300 },
      });
      const rawTables = tablesRes.data.tables ?? tablesRes.data.items ?? [];
      let selected = rawTables;
      if (resolved.tableId) selected = selected.filter((table) => (table.id ?? table.table_id) === resolved.tableId);
      if (!selected.length && resolved.tableId) throw new ToolInputError(`table_id not found: ${resolved.tableId}`);
      const includeFields = resolved.tableId ? true : selected.length <= 5;
      const tables: Record<string, unknown>[] = [];
      for (const table of selected) {
        const tableId = String(table.id ?? table.table_id ?? "");
        const item: Record<string, unknown> = compact({ table_id: tableId, name: table.name });
        if (includeFields && tableId) {
          const fieldsRes = await ctx.lark.request<{ fields?: Record<string, unknown>[]; items?: Record<string, unknown>[] }>({
            method: "GET",
            path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables/${seg(tableId)}/fields`,
            query: { offset: 0, limit: 300 },
          });
          const fields = fieldsRes.data.fields ?? fieldsRes.data.items ?? [];
          item.fields = fields.map((field) => compact({
            field_id: field.id ?? field.field_id,
            name: field.name ?? field.field_name,
            type: field.type,
            options: field.options,
            primary: field.is_primary,
          }));
        }
        tables.push(item);
      }
      return ok(compact({ app_token: resolved.appToken, tables }));
    },
  },
  {
    name: "lark_base_search_records",
    title: "Search Base records",
    description: "Lists or searches v3 Base records and returns readable fields. Filter: {logic:\"and\",conditions:[[\"Field\",\"intersects\",[\"Done\"]]]}. Sort: [{field:\"Field\",desc:true}] (max 10). Writes keyword, search_fields, select_fields/field_names, view_id and offset/limit.",
    inputSchema: {
      type: "object",
      properties: {
        ...baseRefProps,
        keyword: { type: "string", description: "Optional search keyword. When set, search fields are required and POST search is used." },
        search_fields: { type: "array", description: "1-20 field names or IDs to search when keyword is set.", items: { type: "string", description: "Field name or field ID." }, maxItems: 20 },
        filter: { type: "object", description: "V3 filter object: {logic:\"and\"|\"or\",conditions:[[field,operator,value],...]}. Operators: ==, !=, >, >=, <, <=, intersects, disjoint, empty, non_empty.", additionalProperties: true },
        sort: { type: "array", description: "Sort clauses in priority order: [{field:string,desc:boolean}], max 10.", items: { type: "object", description: "Sort clause.", properties: { field: { type: "string", description: "Field name or ID." }, desc: { type: "boolean", description: "Descending when true." } }, required: ["field"], additionalProperties: false }, maxItems: 10 },
        field_names: { type: "array", description: "Field names or IDs to return (projection).", items: { type: "string", description: "Field name or ID." }, maxItems: 50 },
        view_id: { type: "string", description: "Optional view ID to scope records." },
        limit: { type: "integer", description: "Records per page, default 50, maximum 200.", default: 50, minimum: 1, maximum: 200 },
        page_token: { type: "string", description: "Offset token returned by a previous call." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      if (!resolved.tableId) throw new ToolInputError("table_id: required (or include table=<table_id> in a Base URL)");
      const limit = clampLimit(args.limit);
      const offset = parseOffset(args.page_token);
      const keyword = text(args, "keyword");
      const searchFields = args.search_fields as string[] | undefined;
      if (keyword && (!searchFields?.length)) throw new ToolInputError("search_fields: required when keyword is set");
      if (searchFields && searchFields.length > 20) throw new ToolInputError("search_fields: maximum 20 fields");

      let res;
      if (keyword || searchFields?.length) {
        const body: Record<string, unknown> = { offset, limit };
        if (keyword) body.keyword = keyword;
        if (searchFields?.length) body.search_fields = searchFields;
        if (args.field_names) body.select_fields = args.field_names;
        if (args.view_id) body.view_id = args.view_id;
        if (args.filter) body.filter = args.filter;
        if (args.sort) body.sort = args.sort;
        res = await ctx.lark.request<any>({
          method: "POST",
          path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/search`,
          body,
        });
      } else {
        const query: Record<string, string | number | boolean | null | undefined | Array<string | number | boolean>> = { offset, limit };
        if (Array.isArray(args.field_names)) query.field_id = args.field_names.map(String);
        if (typeof args.view_id === "string") query.view_id = args.view_id;
        if (args.filter) query.filter = JSON.stringify(args.filter);
        if (args.sort) query.sort = JSON.stringify(args.sort);
        res = await ctx.lark.request<any>({
          method: "GET",
          path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records`,
          query,
        });
      }

      const data = res.data as Record<string, unknown>;
      const names = Array.isArray(data.fields) ? data.fields as unknown[] : [];
      const ids = Array.isArray(data.record_id_list) ? data.record_id_list as unknown[] : [];
      const rows = Array.isArray(data.data) ? data.data as unknown[][] : [];
      const records: Record<string, unknown>[] = [];
      for (let i = 0; i < ids.length && i < rows.length; i++) {
        const readable: Record<string, unknown> = {};
        const row = rows[i];
        if (!row) continue;
        for (let c = 0; c < names.length && c < row.length; c++) {
          readable[String(names[c])] = flattenValue(row[c]);
        }
        records.push(compact({ record_id: String(ids[i]), fields: readable }));
      }
      const hasMore = Boolean(data.has_more);
      const nextOffset = hasMore ? offset + limit : undefined;
      return ok(compact({ records, has_more: hasMore, page_token: nextOffset !== undefined ? String(nextOffset) : undefined }));
    },
  },
  {
    name: "lark_base_upsert_records",
    title: "Create or update Base records",
    description: "Upserts up to 500 v3 Base records. Items without record_id are batch-created; items with record_id are batch-updated. Field values accept strings, numbers, booleans, option-name arrays, user objects, ISO dates, links or arrays.",
    inputSchema: {
      type: "object",
      properties: {
        ...baseRefProps,
        items: { type: "array", description: "Records to create or update, maximum 500.", minItems: 1, maxItems: 500, items: { type: "object", description: "Record fields and optional record_id.", properties: { record_id: { type: "string", description: "Existing record_id for update; omit for create." }, fields: { type: "object", description: "Field-name or field-ID to CellValue mapping. Simple text/number/boolean/option arrays and ISO-8601 dates are accepted.", additionalProperties: true } }, required: ["fields"], additionalProperties: false } },
      },
      required: ["items"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      if (!resolved.tableId) throw new ToolInputError("table_id: required");
      const items = args.items as { record_id?: string; fields: Record<string, unknown> }[] | undefined;
      if (!items?.length) throw new ToolInputError("items: at least one record is required");
      if (items.length > 500) throw new ToolInputError("items: maximum 500 records");

      const recordIds: string[] = [];
      const creates = items.filter((item) => !item.record_id).map((item) => item.fields);
      const updates = items.filter((item) => item.record_id);
      if (creates.length) {
        const res = await ctx.lark.request<{ record_id_list?: unknown[] }>({
          method: "POST",
          path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/batch_create`,
          body: { create_records: creates },
        });
        recordIds.push(...(res.data.record_id_list ?? []).map(String));
      }
      if (updates.length) {
        const updateRecords: Record<string, Record<string, unknown>> = {};
        for (const item of updates) {
          if (item.record_id) updateRecords[item.record_id] = item.fields;
        }
        const res = await ctx.lark.request<{ record_id_list?: unknown[] }>({
          method: "POST",
          path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/batch_update`,
          body: { update_records: updateRecords },
        });
        recordIds.push(...(res.data.record_id_list ?? []).map(String));
      }
      return ok(compact({ record_ids: recordIds }));
    },
  },
  {
    name: "lark_base_delete_records",
    title: "Delete Base records",
    description: "Batch-deletes up to 500 v3 Base records by record_id. This action is destructive.",
    inputSchema: {
      type: "object",
      properties: {
        ...baseRefProps,
        record_ids: { type: "array", description: "Record IDs to delete, maximum 500.", minItems: 1, maxItems: 500, items: { type: "string", description: "Bitable record_id." } },
      },
      required: ["record_ids"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      if (!resolved.tableId) throw new ToolInputError("table_id: required");
      const ids = args.record_ids as string[] | undefined;
      if (!ids?.length) throw new ToolInputError("record_ids: at least one is required");
      if (ids.length > 500) throw new ToolInputError("record_ids: maximum 500");
      await ctx.lark.request({
        method: "POST",
        path: `/open-apis/base/v3/bases/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/batch_delete`,
        body: { record_id_list: ids },
      });
      return ok(compact({ deleted_record_ids: ids }));
    },
  },
];
