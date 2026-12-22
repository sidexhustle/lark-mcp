import type { ToolDefinition } from "../mcp/types";
import { clampInt, compact, ok, seg, toIso, ToolInputError } from "./_shared";
import { parseDocRef, resolveWikiNode, docUrl } from "./_refs";

function firstString(obj: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

export const driveTools: ToolDefinition[] = [
  {
    name: "lark_drive_list",
    title: "List Lark Drive folder",
    description:
      "List files and folders in a Lark Drive folder. With no folder token, starts at the connected user's root. Returns tokens and URLs for follow-up calls.",
    inputSchema: {
      type: "object",
      properties: {
        folder_token: { type: "string", description: "Optional folder token or Lark folder URL. Omit to list the user's root folder." },
        limit: { type: "integer", description: "Maximum items to return. Default 100, maximum 200.", minimum: 1, maximum: 200, default: 100 },
        page_token: { type: "string", description: "Page token returned by a previous call." },
        order: { type: "string", description: "Sort field: EditedTime or CreatedTime.", enum: ["EditedTime", "CreatedTime"], default: "EditedTime" },
        direction: { type: "string", description: "Sort direction: ASC or DESC.", enum: ["ASC", "DESC"], default: "DESC" },
      },
      additionalProperties: false,
    },
    annotations: { title: "List Lark Drive folder", readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const limit = clampInt(args.limit, 1, 200, 100);
      let folderToken = String(args.folder_token ?? "").trim();
      if (folderToken) {
        const ref = parseDocRef(folderToken, "folder");
        if (ref.type !== "folder") throw new ToolInputError("folder_token: expected a folder token or Lark folder URL");
        folderToken = ref.token;
      } else {
        const root = await ctx.lark.request<any>({ method: "GET", path: "/open-apis/drive/explorer/v2/root_folder/meta" });
        folderToken = firstString(root.data ?? {}, ["token", "folder_token"]) ?? "";
        if (!folderToken) throw new ToolInputError("Could not determine the user's root Drive folder");
      }
      const direction = String(args.direction ?? "DESC").toUpperCase();
      const order = String(args.order ?? "EditedTime");
      if (!["ASC", "DESC"].includes(direction)) throw new ToolInputError("direction: expected ASC or DESC");
      if (!["EditedTime", "CreatedTime"].includes(order)) throw new ToolInputError("order: expected EditedTime or CreatedTime");
      const pageToken = String(args.page_token ?? "").trim();
      const query: any = {
        folder_token: folderToken,
        page_size: limit,
        order_by: order,
        direction,
      };
      if (pageToken) query.page_token = pageToken;
      const res = await ctx.lark.request<{ files?: unknown[]; items?: unknown[]; has_more?: boolean; page_token?: string; next_page_token?: string }>({
        method: "GET",
        path: "/open-apis/drive/v1/files",
        query,
      });
      const data = res.data ?? ({} as any);
      const files = (Array.isArray(data.files) ? data.files : Array.isArray(data.items) ? data.items : []) as Record<string, unknown>[];
      const items = files.map((file) => compact({
        name: firstString(file, ["name", "file_name"]),
        type: firstString(file, ["type", "obj_type"]),
        token: firstString(file, ["token", "file_token", "obj_token"]),
        url: firstString(file, ["url", "web_url"]),
        modified_time: toIso(typeof file.modified_time === "number" || typeof file.modified_time === "string" ? file.modified_time : file.edited_time as any),
        created_time: toIso(typeof file.created_time === "number" || typeof file.created_time === "string" ? file.created_time : undefined),
        owner_id: firstString(file, ["owner_id", "owner"]),
      }));
      const next = data.next_page_token ?? data.page_token;
      return ok(compact({
        items,
        has_more: Boolean(data.has_more),
        page_token: data.has_more ? next : undefined,
      }));
    },
  },
  {
    name: "lark_wiki_list",
    title: "List Lark Wiki spaces or nodes",
    description:
      "Without arguments, list Wiki spaces accessible to the user and include my_library when returned. With space_id or a Wiki URL, list child nodes and return node tokens and underlying object IDs.",
    inputSchema: {
      type: "object",
      properties: {
        space_id: { type: "string", description: "Wiki space ID. Obtain it from a call with no arguments." },
        parent_node_token: { type: "string", description: "Optional parent Wiki node token. Omit to list first-level nodes." },
        wiki_url: { type: "string", description: "Optional Lark Wiki URL to resolve into a space and parent node." },
        url: { type: "string", description: "Alias for wiki_url." },
        limit: { type: "integer", description: "Maximum items to return (Lark allows at most 50 per page). Default 50.", minimum: 1, maximum: 50, default: 50 },
        page_token: { type: "string", description: "Page token returned by a previous call." },
      },
      additionalProperties: false,
    },
    annotations: { title: "List Lark Wiki spaces or nodes", readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const limit = clampInt(args.limit, 1, 50, 50);
      let spaceId = String(args.space_id ?? "").trim();
      let parentToken = String(args.parent_node_token ?? "").trim();
      const wikiUrl = String(args.wiki_url ?? args.url ?? "").trim();
      if (wikiUrl) {
        const ref = parseDocRef(wikiUrl, "wiki");
        if (ref.type !== "wiki") throw new ToolInputError("wiki_url: expected a Lark Wiki URL");
        const node = await resolveWikiNode(ctx.lark, ref.token);
        spaceId = node.space_id || spaceId;
        parentToken = node.node_token || ref.token;
      }
      if (!spaceId) {
        const res = await ctx.lark.request<{ items?: unknown[]; spaces?: unknown[]; has_more?: boolean; page_token?: string; my_library?: unknown }>({
          method: "GET",
          path: "/open-apis/wiki/v2/spaces",
          query: { page_size: limit, ...(args.page_token ? { page_token: String(args.page_token) } : {}) },
        });
        const data = res.data ?? ({} as any);
        const spaces = (Array.isArray(data.items) ? data.items : Array.isArray(data.spaces) ? data.spaces : []) as Record<string, unknown>[];
        const shaped = spaces.map((space) => compact({
          space_id: firstString(space, ["space_id", "id"]),
          name: firstString(space, ["name", "space_name"]),
          description: firstString(space, ["description"]),
        }));
        if (data.my_library) {
          const library = data.my_library as Record<string, unknown>;
          shaped.push(compact({
            space_id: firstString(library, ["space_id", "id"]),
            name: firstString(library, ["name", "space_name"]) ?? "My Library",
            description: firstString(library, ["description"]),
            my_library: true,
          }) as any);
        }
        return ok(compact({
          spaces: shaped,
          has_more: Boolean(data.has_more),
          page_token: data.has_more ? data.page_token : undefined,
        }));
      }
      const query: any = { page_size: limit };
      if (parentToken) query.parent_node_token = parentToken;
      if (args.page_token) query.page_token = String(args.page_token);
      const res = await ctx.lark.request<{ items?: unknown[]; nodes?: unknown[]; has_more?: boolean; page_token?: string }>({
        method: "GET",
        path: `/open-apis/wiki/v2/spaces/${seg(spaceId)}/nodes`,
        query,
      });
      const data = res.data ?? ({} as any);
      const nodes = (Array.isArray(data.items) ? data.items : Array.isArray(data.nodes) ? data.nodes : []) as Record<string, unknown>[];
      const shaped = nodes.map((node) => {
        const nodeToken = firstString(node, ["node_token", "token"]);
        const objToken = firstString(node, ["obj_token", "object_token"]);
        const objType = firstString(node, ["obj_type", "object_type"]);
        return compact({
          node_token: nodeToken,
          title: firstString(node, ["title", "name"]),
          obj_type: objType,
          obj_token: objToken,
          has_child: typeof node.has_child === "boolean" ? node.has_child : undefined,
          url: firstString(node, ["url", "web_url"]) ?? (nodeToken ? docUrl(ctx.lark, "wiki", nodeToken) : undefined),
        });
      });
      return ok(compact({
        nodes: shaped,
        has_more: Boolean(data.has_more),
        page_token: data.has_more ? data.page_token : undefined,
      }));
    },
  },
];
