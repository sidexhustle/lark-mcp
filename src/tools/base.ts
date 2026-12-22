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

function typeName(type: unknown): string {
  const types: Record<number, string> = {
    1: "text", 2: "number", 3: "single_select", 4: "multi_select", 5: "date",
    7: "checkbox", 11: "user", 13: "phone", 15: "url", 17: "attachment",
    18: "link", 20: "formula", 21: "duplex_link", 22: "location",
    23: "group_chat", 1001: "created_time", 1002: "modified_time",
    1003: "created_user", 1004: "modified_user", 1005: "auto_serial",
  };
  return typeof type === "number" ? types[type] ?? `type_${type}` : String(type ?? "unknown");
}

function flattenValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    if (value.every((v) => typeof v === "string")) return value;
    return value.map(flattenValue);
  }
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.segments)) {
      return v.segments.map((s) => typeof s === "object" && s && "text" in s ? (s as Record<string, unknown>).text : s).join("");
    }
    if (typeof v.text === "string") return v.text;
    if (typeof v.name === "string") {
      return compact({
        name: v.name,
        id: v.id,
        open_id: v.open_id,
        union_id: v.union_id,
        email: v.email,
      });
    }
    if (typeof v.link === "string") return compact({ text: v.text, link: v.link });
    if (typeof v.url === "string") return compact({ text: v.text, url: v.url });
    if (typeof v.record_id === "string") return v.record_id;
  }
  if (typeof value === "number") return value;
  return value;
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
    description: "Lists tables and fields for a Base URL, wiki URL or app_token. Lists fields for table_id or for all tables when there are 5 or fewer.",
    inputSchema: { type: "object", properties: { ...baseRefProps }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      const tablesPage = await ctx.lark.paginate<{ table_id?: string; name?: string }>({
        method: "GET",
        path: `/open-apis/bitable/v1/apps/${seg(resolved.appToken)}/tables`,
        query: { page_size: 100 },
      }, { itemsKey: "items", pageSize: 100, maxPages: 20 });
      let selected = tablesPage.items;
      if (resolved.tableId) selected = selected.filter((table) => table.table_id === resolved.tableId);
      if (!selected.length && resolved.tableId) throw new ToolInputError(`table_id not found: ${resolved.tableId}`);
      const includeFields = resolved.tableId ? true : selected.length <= 5;
      const tables: Record<string, unknown>[] = [];
      for (const table of selected) {
        const item: Record<string, unknown> = compact({ table_id: table.table_id, name: table.name });
        if (includeFields) {
          const fieldsPage = await ctx.lark.paginate<{ field_id?: string; field_name?: string; type?: number; is_primary?: boolean; property?: Record<string, unknown> }>({
            method: "GET",
            path: `/open-apis/bitable/v1/apps/${seg(resolved.appToken)}/tables/${seg(table.table_id ?? "")}/fields`,
            query: { page_size: 100 },
          }, { itemsKey: "items", pageSize: 100, maxPages: 20 });
          item.fields = fieldsPage.items.map((field) => compact({
            field_id: field.field_id,
            name: field.field_name,
            type: typeName(field.type),
            options: field.property?.options,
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
    description: "Searches records in a Base table. filter passes the API filter object: conjunction \"and\"/\"or\" plus conditions [{field_name,operator,value}]. Example: {conjunction:\"and\",conditions:[{field_name:\"Status\",operator:\"is\",value:[\"Done\"]}]}. Supports pagination.",
    inputSchema: {
      type: "object",
      properties: {
        ...baseRefProps,
        filter: { type: "object", description: "Pass-through Bitable filter object. conjunction is \"and\" or \"or\"; conditions use field_name, operator (is/isNot/contains/doesNotContain/isEmpty/isNotEmpty/isGreater/isGreaterEqual/isLess/isLessEqual/in), and value string array.", additionalProperties: true },
        sort: { type: "array", description: "Sort clauses: [{field_name:string,desc:boolean}].", items: { type: "object", description: "Sort clause.", properties: { field_name: { type: "string", description: "Field name." }, desc: { type: "boolean", description: "Descending when true." } }, additionalProperties: false } },
        field_names: { type: "array", description: "Field names to return.", items: { type: "string", description: "Field name." } },
        view_id: { type: "string", description: "Optional Bitable view ID." },
        limit: { type: "integer", description: "Maximum records across pages, default 50, max 500.", default: 50, minimum: 1, maximum: 500 },
        page_token: { type: "string", description: "Optional continuation token for the next page." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      if (!resolved.tableId) throw new ToolInputError("table_id: required (or include table=<table_id> in a Base URL)");
      const limit = typeof args.limit === "number" ? Math.min(500, Math.max(1, Math.trunc(args.limit))) : 50;
      const body: Record<string, unknown> = {};
      if (args.filter) body.filter = args.filter;
      if (args.sort) body.sort = args.sort;
      if (args.field_names) body.field_names = args.field_names;
      if (args.view_id) body.view_id = args.view_id;
      body.automatic_fields = false;
      let remaining = limit;
      let pageToken = text(args, "page_token");
      const records: Record<string, unknown>[] = [];
      let hasMore = false;
      while (remaining > 0) {
        const pageSize = Math.min(500, remaining);
        const res = await ctx.lark.request<{ items?: Record<string, unknown>[]; has_more?: boolean; page_token?: string }>({
          method: "POST",
          path: `/open-apis/bitable/v1/apps/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/search`,
          query: { page_size: pageSize, page_token: pageToken, user_id_type: "open_id" },
          body,
        });
        const items = res.data.items ?? [];
        for (const record of items) {
          if (remaining <= 0) break;
          const fields = record.fields as Record<string, unknown> | undefined;
          const readable: Record<string, unknown> = {};
          for (const [name, value] of Object.entries(fields ?? {})) readable[name] = flattenValue(value);
          records.push(compact({ record_id: record.record_id, fields: readable }));
          remaining--;
        }
        hasMore = Boolean(res.data.has_more);
        pageToken = res.data.page_token;
        if (!hasMore || !pageToken) break;
      }
      return ok(compact({ records, has_more: hasMore, page_token: pageToken }));
    },
  },
  {
    name: "lark_base_upsert_records",
    title: "Create or update Base records",
    description: "Upserts up to 500 Base records. Items with record_id are batch-updated; items without record_id are batch-created.",
    inputSchema: {
      type: "object",
      properties: {
        ...baseRefProps,
        items: { type: "array", description: "Records to create or update, maximum 500.", minItems: 1, maxItems: 500, items: { type: "object", description: "Record fields and optional record_id.", properties: { record_id: { type: "string", description: "Existing record_id for update; omit for create." }, fields: { type: "object", description: "Field-name to value mapping.", additionalProperties: true } }, required: ["fields"], additionalProperties: false } },
      },
      required: ["items"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveAppToken(args, ctx.lark);
      if (!resolved.tableId) throw new ToolInputError("table_id: required");
      const items = args.items as { record_id?: string; fields: Record<string, unknown> }[];
      if (!items?.length) throw new ToolInputError("items: at least one record is required");
      if (items.length > 500) throw new ToolInputError("items: maximum 500 records");
      const creates = items.filter((item) => !item.record_id).map((item) => ({ fields: item.fields }));
      const updates = items.filter((item) => item.record_id).map((item) => ({ record_id: item.record_id, fields: item.fields }));
      const recordIds: string[] = [];
      if (creates.length) {
        const res = await ctx.lark.request<{ records?: Record<string, unknown>[] }>({
          method: "POST",
          path: `/open-apis/bitable/v1/apps/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/batch_create`,
          body: { records: creates },
        });
        recordIds.push(...(res.data.records ?? []).map((r) => String(r.record_id ?? "")).filter(Boolean));
      }
      if (updates.length) {
        const res = await ctx.lark.request<{ records?: Record<string, unknown>[] }>({
          method: "POST",
          path: `/open-apis/bitable/v1/apps/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/batch_update`,
          body: { records: updates },
        });
        recordIds.push(...(res.data.records ?? []).map((r) => String(r.record_id ?? "")).filter(Boolean));
      }
      return ok(compact({ record_ids: recordIds }));
    },
  },
  {
    name: "lark_base_delete_records",
    title: "Delete Base records",
    description: "Batch-deletes up to 500 Bitable records by record_id. This action is destructive.",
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
      const ids = args.record_ids as string[];
      if (!ids?.length) throw new ToolInputError("record_ids: at least one is required");
      if (ids.length > 500) throw new ToolInputError("record_ids: maximum 500");
      await ctx.lark.request({
        method: "POST",
        path: `/open-apis/bitable/v1/apps/${seg(resolved.appToken)}/tables/${seg(resolved.tableId)}/records/batch_delete`,
        body: { records: ids },
      });
      return ok(compact({ deleted_record_ids: ids }));
    },
  },
];
