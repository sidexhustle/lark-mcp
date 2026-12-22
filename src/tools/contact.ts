import type { ToolDefinition } from "../mcp/types";
import { compact, clampInt, idTypeOf, seg, toIso, truncate, ToolInputError, ok } from "./_shared";

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function shapeUser(user: any): Record<string, unknown> {
  const avatar = user?.avatar?.small || user?.avatar?.avatar_72 || user?.avatar?.avatar_240 || user?.avatar;
  const departments = Array.isArray(user?.department_names)
    ? user.department_names
    : Array.isArray(user?.departments)
      ? user.departments.map((d: any) => typeof d === "string" ? d : d?.name).filter(Boolean)
      : undefined;
  return compact({
    open_id: firstString(user?.open_id),
    union_id: firstString(user?.union_id),
    user_id: firstString(user?.user_id),
    name: firstString(user?.name, user?.name_cn, user?.display_name),
    en_name: firstString(user?.en_name),
    email: firstString(user?.email, user?.enterprise_email),
    mobile: firstString(user?.mobile, user?.mobile_phone),
    departments,
    department_names: departments,
    job_title: firstString(user?.job_title),
    avatar_url: typeof avatar === "string" ? avatar : firstString(avatar?.small),
  });
}

export const contactTools: ToolDefinition[] = [
  {
    name: "lark_contact_search",
    title: "Search Lark contacts",
    description:
      "Finds people by name, keyword, email or mobile using the connected user identity. Returns up to 50 compact user profiles with IDs and contact details; exact email/mobile lookup is attempted through search because batch-ID lookup requires tenant identity.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Name or keyword to search. Use an email or mobile number for an exact-style lookup." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "Maximum users to return (default 10, hard max 50)." },
        page_token: { type: "string", description: "Optional pagination cursor returned by a previous search." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) throw new ToolInputError("query is required and cannot be empty");
      const limit = clampInt(args.limit, 1, 50, 10);
      const body: Record<string, unknown> = { query };
      const pageToken = typeof args.page_token === "string" ? args.page_token.trim() : "";
      const response = await ctx.lark.request<any>({
        method: "POST",
        path: "/open-apis/contact/v3/users/search",
        query: { page_size: limit, ...(pageToken ? { page_token: pageToken } : {}) },
        body,
        identity: "user",
      });
      const data = (response as any).data ?? response;
      const items = Array.isArray(data.users) ? data.users : Array.isArray(data.items) ? data.items : [];
      const users = items.slice(0, limit).map((item: any) => {
        if (item?.meta_data || item?.display_info) {
          const meta = item.meta_data ?? {};
          return shapeUser({
            open_id: item.open_id ?? item.id,
            name: item.localized_name,
            en_name: meta.i18n_names?.en_us,
            email: meta.mail_address,
            enterprise_email: meta.enterprise_mail_address,
            department_names: item.department ? [item.department] : undefined,
            avatar: item.avatar,
          });
        }
        return shapeUser(item);
      });
      return ok(compact({
        users,
        has_more: data.has_more === true,
        page_token: firstString(data.page_token),
      }));
    },
  },
  {
    name: "lark_contact_get_user",
    title: "Get Lark user profile",
    description:
      "Gets one Lark user's compact profile by open_id, union_id or user_id. The ID type is inferred from prefixes and the profile is requested with the connected user's access.",
    inputSchema: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "User identifier; infer open_id (ou_), union_id (on_), or user_id." },
        id_type: { type: "string", enum: ["open_id", "union_id", "user_id"], description: "Optional ID type override; inferred from user_id when omitted." },
      },
      required: ["user_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const userId = typeof args.user_id === "string" ? args.user_id.trim() : "";
      if (!userId) throw new ToolInputError("user_id is required and cannot be empty");
      const inferred = idTypeOf(userId);
      const idType = args.id_type ?? (inferred === "chat_id" || inferred === "email" ? "open_id" : inferred);
      if (!["open_id", "union_id", "user_id"].includes(idType)) {
        throw new ToolInputError("id_type must be open_id, union_id or user_id");
      }
      const response = await ctx.lark.request<any>({
        method: "POST",
        path: "/open-apis/contact/v3/users/basic_batch",
        query: { user_id_type: idType },
        body: { user_ids: [userId] },
        identity: "user",
      });
      const data = (response as any).data ?? response;
      const users = Array.isArray(data.users) ? data.users : [];
      return ok(shapeUser(users[0] ?? {}));
    },
  },
];
