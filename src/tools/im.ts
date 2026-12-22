import type { ToolDefinition } from "../mcp/types";
import { compact, clampInt, idTypeOf, seg, toUnixSeconds, toIso, truncate, ToolInputError, ok } from "./_shared";

function getTimeRange(args: any): { start?: number; end?: number } {
  let start: number | undefined;
  let end: number | undefined;
  if (args.start_time !== undefined) start = toUnixSeconds(args.start_time, "start_time");
  if (args.end_time !== undefined) end = toUnixSeconds(args.end_time, "end_time");
  if (start !== undefined && end !== undefined && start > end) {
    throw new ToolInputError("start_time cannot be later than end_time");
  }
  return { start, end };
}

function extractText(msg: any): string | undefined {
  if (!msg) return undefined;
  const content = typeof msg.body?.content === "string" ? msg.body.content : msg.body?.content;
  const raw = typeof msg.content === "string" ? msg.content : content;
  if (!raw) return undefined;
  let parsed: any = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { return truncate(raw, 4000); }
  }
  if (typeof parsed === "string") return truncate(parsed, 4000);
  if (typeof parsed?.text === "string") return truncate(parsed.text, 4000);
  if (typeof parsed?.title === "string") return truncate(parsed.title, 4000);
  if (Array.isArray(parsed?.elements)) {
    const parts: string[] = [];
    const walk = (node: any) => {
      if (typeof node === "string") parts.push(node);
      else if (typeof node?.text === "string") parts.push(node.text);
      else if (typeof node?.content === "string") parts.push(node.content);
      else if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") Object.values(node).forEach(walk);
    };
    parsed.elements.forEach(walk);
    if (parts.length) return truncate(parts.join("\n"), 4000);
  }
  if (Array.isArray(parsed?.zh_cn?.content)) {
    const parts: string[] = [];
    parsed.zh_cn.content.forEach((row: any[]) => row.forEach((e: any) => {
      if (typeof e?.text === "string") parts.push(e.text);
    }));
    if (parts.length) return truncate(parts.join("\n"), 4000);
  }
  return undefined;
}

function shapeMessage(msg: any): Record<string, unknown> {
  const msgType = msg.msg_type ?? msg.message_type;
  const text = msgType === "text" || msgType === "post" || msgType === "interactive"
    ? extractText(msg)
    : undefined;
  return compact({
    message_id: msg.message_id,
    time: toIso(msg.create_time),
    sender: compact({
      id: msg.sender?.id ?? msg.sender_id,
      type: msg.sender?.sender_type ?? msg.sender?.type,
      name: msg.sender?.name ?? msg.sender_name,
    }),
    msg_type: msgType,
    text: text ?? (msgType && !["text", "post", "interactive"].includes(msgType) ? `[${msgType} message]` : undefined),
    thread_id: msg.thread_id,
    root_id: msg.root_id,
    parent_id: msg.parent_id,
  });
}

function markdownPost(text: string): Record<string, unknown> {
  return { zh_cn: { content: [[{ tag: "md", text }]] } };
}

export const imTools: ToolDefinition[] = [
  {
    name: "lark_im_send_message",
    title: "Send Lark message",
    description:
      "Sends text or Lark markdown to a user or chat. User identity is the default; sending as user requires im:message.send_as_user and may be unavailable for bot-only apps, while bot identity sends from the app bot.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "Target chat_id beginning with oc_, from lark_im_list_chats." },
        open_id: { type: "string", description: "Target open_id beginning with ou_." },
        user_id: { type: "string", description: "Target user_id." },
        union_id: { type: "string", description: "Target union_id beginning with on_." },
        email: { type: "string", description: "Target user's email address." },
        text: { type: "string", description: "Plain-text message content. Mutually exclusive with markdown." },
        markdown: { type: "string", description: "Markdown content sent as a Lark post with an md element. Mutually exclusive with text." },
        reply_to_message_id: { type: "string", description: "Optional message_id to reply to." },
        reply_in_thread: { type: "boolean", default: false, description: "Reply in a thread when reply_to_message_id is set." },
        identity: { type: "string", enum: ["user", "bot"], default: "user", description: "Send as connected user or app bot." },
        uuid: { type: "string", maxLength: 50, description: "Optional idempotency UUID/key (maximum 50 characters)." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    write: true,
    async handler(args, ctx) {
      if (args.text !== undefined && args.markdown !== undefined) throw new ToolInputError("Specify only one of text or markdown");
      const content = args.text !== undefined ? args.text : args.markdown;
      if (typeof content !== "string" || !content.trim()) throw new ToolInputError("text or markdown is required");
      if (typeof args.uuid === "string" && args.uuid.length > 50) throw new ToolInputError("uuid must be no more than 50 characters");
      const identity = args.identity ?? "user";
      if (identity !== "user" && identity !== "bot") throw new ToolInputError("identity must be user or bot");

      const hasReply = typeof args.reply_to_message_id === "string" && args.reply_to_message_id.trim();
      const targets = [
        ["chat_id", args.chat_id],
        ["open_id", args.open_id],
        ["user_id", args.user_id],
        ["union_id", args.union_id],
        ["email", args.email],
      ].filter(([, value]) => typeof value === "string" && value.trim());
      if (!hasReply && targets.length !== 1) throw new ToolInputError("Provide exactly one of chat_id, open_id, user_id, union_id or email");
      if (hasReply && targets.length > 1) throw new ToolInputError("Replying does not require a recipient; provide only reply_to_message_id");
      const [kind, receiveId] = targets.length
        ? (targets[0] as [string, string])
        : ["chat_id", ""] as [string, string];
      const receiveIdType = kind === "chat_id" ? "chat_id" : kind === "open_id" ? "open_id" : kind === "union_id" ? "union_id" : kind === "email" ? "email" : "user_id";
      if (kind === "chat_id" && receiveId && !receiveId.startsWith("oc_")) throw new ToolInputError("chat_id must begin with oc_");
      const msgType = args.markdown !== undefined ? "post" : "text";
      const body: Record<string, unknown> = msgType === "post"
        ? { msg_type: "post", content: JSON.stringify(markdownPost(content)) }
        : { msg_type: "text", content: JSON.stringify({ text: content }) };
      if (typeof args.uuid === "string") body.uuid = args.uuid;

      let data: any;
      if (typeof args.reply_to_message_id === "string" && args.reply_to_message_id.trim()) {
        const replyBody: Record<string, unknown> = { msg_type: body.msg_type, content: body.content };
        if (args.reply_in_thread === true) replyBody.reply_in_thread = true;
        if (typeof args.uuid === "string") replyBody.uuid = args.uuid;
        const response = await ctx.lark.request<any>({
          method: "POST",
          path: `/open-apis/im/v1/messages/${seg(args.reply_to_message_id.trim())}/reply`,
          body: replyBody,
          identity,
        });
        data = (response as any).data ?? response;
      } else {
        const response = await ctx.lark.request<any>({
          method: "POST",
          path: "/open-apis/im/v1/messages",
          query: { receive_id_type: receiveIdType },
          body: { receive_id: receiveId, ...body },
          identity,
        });
        data = (response as any).data ?? response;
      }
      return ok(compact({
        message_id: data.message_id,
        chat_id: data.chat_id,
        create_time: toIso(data.create_time),
      }));
    },
  },
  {
    name: "lark_im_list_messages",
    title: "List Lark chat messages",
    description:
      "Lists chat history by chat_id or resolves a 1:1 chat from an open_id/user_id/union_id using the user-identity P2P chat API. Supports ISO/unix time ranges, asc/desc order and cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "Chat ID beginning with oc_." },
        user_id: { type: "string", description: "User open_id, user_id or union_id for the 1:1 chat; resolve via chat_p2p/batch_query." },
        start_time: { description: "Optional inclusive start time as ISO 8601 or unix seconds/milliseconds.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        end_time: { description: "Optional inclusive end time as ISO 8601 or unix seconds/milliseconds.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        order: { type: "string", enum: ["desc", "asc"], default: "desc", description: "Message order (default desc)." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30, description: "Page size (default 30, hard max 100)." },
        page_token: { type: "string", description: "Optional pagination cursor." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      if ((!args.chat_id || typeof args.chat_id !== "string") && (!args.user_id || typeof args.user_id !== "string")) {
        throw new ToolInputError("Provide chat_id or user_id");
      }
      if (args.chat_id && args.user_id) throw new ToolInputError("Provide either chat_id or user_id, not both");
      let chatId = typeof args.chat_id === "string" ? args.chat_id.trim() : "";
      if (chatId && !chatId.startsWith("oc_")) throw new ToolInputError("chat_id must begin with oc_");
      if (!chatId) {
        const userId = (args.user_id as string).trim();
        const idType = idTypeOf(userId);
        if (idType === "chat_id" || idType === "email") throw new ToolInputError("user_id must be open_id, union_id or user_id");
        const resolvedResponse = await ctx.lark.request<any>({
          method: "POST",
          path: "/open-apis/im/v1/chat_p2p/batch_query",
          query: { chatter_id_type: idType },
          body: { chatter_ids: [userId] },
          identity: "user",
        });
        const resolved = (resolvedResponse as any).data ?? resolvedResponse;
        chatId = resolved.chats?.[0]?.chat_id ?? resolved.chat_id ?? resolved.p2p_chat_id;
        if (!chatId) throw new ToolInputError("P2P chat not found for this user");
      }
      const { start, end } = getTimeRange(args);
      const limit = clampInt(args.limit, 1, 100, 30);
      const order = args.order ?? "desc";
      if (order !== "asc" && order !== "desc") throw new ToolInputError("order must be asc or desc");
      const query: any = {
        container_id_type: "chat",
        container_id: chatId,
        sort_type: order === "asc" ? "ByCreateTimeAsc" : "ByCreateTimeDesc",
        page_size: limit,
        card_msg_content_type: "raw_card_content",
        only_thread_root_messages: "true",
        with_sender_name: "true",
        ...(start !== undefined ? { start_time: String(start) } : {}),
        ...(end !== undefined ? { end_time: String(end) } : {}),
        ...(args.page_token ? { page_token: String(args.page_token) } : {}),
      };
      const response = await ctx.lark.request<any>({ method: "GET", path: "/open-apis/im/v1/messages", query, identity: "user" });
      const data = (response as any).data ?? response;
      const items = Array.isArray(data.items) ? data.items : [];
      return ok(compact({
        messages: items.map(shapeMessage),
        has_more: data.has_more === true,
        page_token: firstPageToken(data),
      }));
    },
  },
  {
    name: "lark_im_search_messages",
    title: "Search Lark messages",
    description:
      "Full-text searches messages with the connected user's identity and optional chat, sender and ISO/unix time filters. Returns compact message details and cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Full-text search query." },
        chat_id: { type: "string", description: "Optional chat_id beginning with oc_." },
        sender: { type: "string", description: "Optional sender open_id/user_id/union_id." },
        start_time: { description: "Optional start as ISO 8601 or unix.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        end_time: { description: "Optional end as ISO 8601 or unix.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30, description: "Page size (default 30, hard max 100)." },
        page_token: { type: "string", description: "Optional pagination cursor." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const queryText = typeof args.query === "string" ? args.query.trim() : "";
      if (!queryText) throw new ToolInputError("query is required");
      const { start, end } = getTimeRange(args);
      const filter: Record<string, unknown> = {};
      if (typeof args.chat_id === "string" && args.chat_id.trim()) {
        if (!args.chat_id.startsWith("oc_")) throw new ToolInputError("chat_id must begin with oc_");
        filter.chat_ids = [args.chat_id];
      }
      if (typeof args.sender === "string" && args.sender.trim()) filter.from_ids = [args.sender];
      if (start !== undefined || end !== undefined) {
        filter.time_range = {
          ...(start !== undefined ? { start_time: String(start) } : {}),
          ...(end !== undefined ? { end_time: String(end) } : {}),
        };
      }
      const limit = clampInt(args.limit, 1, 100, 30);
      const searchResponse = await ctx.lark.request<any>({
        method: "POST",
        path: "/open-apis/im/v1/messages/search",
        query: { page_size: limit, ...(args.page_token ? { page_token: String(args.page_token) } : {}) },
        body: { query: queryText, ...(Object.keys(filter).length ? { filter } : {}) },
        identity: "user",
      });
      const search = (searchResponse as any).data ?? searchResponse;
      const ids = Array.isArray(search.message_ids) ? search.message_ids : Array.isArray(search.items) ? search.items.map((x: any) => typeof x === "string" ? x : x.message_id).filter(Boolean) : [];
      let items: any[] = [];
      if (ids.length) {
        const detailResponse = await ctx.lark.request<any>({
          method: "GET",
          path: "/open-apis/im/v1/messages/mget",
          query: { message_ids: ids, card_msg_content_type: "raw_card_content", with_sender_name: "true" },
          identity: "user",
        });
        const detail = (detailResponse as any).data ?? detailResponse;
        items = Array.isArray(detail.items) ? detail.items : [];
      }
      return ok(compact({
        messages: items.map(shapeMessage),
        has_more: search.has_more === true,
        page_token: firstPageToken(search),
      }));
    },
  },
  {
    name: "lark_im_list_chats",
    title: "List Lark chats",
    description:
      "Lists chats for the connected user and optionally searches chats by name using the chat search endpoint. Returns chat IDs and compact metadata with cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional chat name keyword; when set, uses POST /im/v2/chats/search." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "Page size (default 20, hard max 100)." },
        page_token: { type: "string", description: "Optional pagination cursor." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const limit = clampInt(args.limit, 1, 100, 20);
      const pageToken = typeof args.page_token === "string" ? args.page_token.trim() : "";
      let data: any;
      if (typeof args.query === "string" && args.query.trim()) {
        const response = await ctx.lark.request<any>({
          method: "POST",
          path: "/open-apis/im/v2/chats/search",
          query: { page_size: limit, ...(pageToken ? { page_token: pageToken } : {}) },
          body: { query: args.query.trim() },
          identity: "user",
        });
        data = (response as any).data ?? response;
      } else {
        const response = await ctx.lark.request<any>({
          method: "GET",
          path: "/open-apis/im/v1/chats",
          query: { page_size: limit, user_id_type: "open_id", ...(pageToken ? { page_token: pageToken } : {}) },
          identity: "user",
        });
        data = (response as any).data ?? response;
      }
      const items = Array.isArray(data.items) ? data.items : [];
      const chats = items.map((chat: any) => compact({
        chat_id: chat.chat_id,
        name: chat.name,
        description: chat.description,
        chat_mode: chat.chat_mode,
        type: chat.type ?? chat.chat_type,
        member_count: chat.member_count,
      }));
      return ok(compact({ chats, has_more: data.has_more === true, page_token: firstPageToken(data) }));
    },
  },
];

function firstPageToken(data: any): string | undefined {
  return typeof data.page_token === "string" ? data.page_token : typeof data.next_page_token === "string" ? data.next_page_token : undefined;
}
