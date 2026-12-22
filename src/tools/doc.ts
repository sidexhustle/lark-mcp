import type { ToolDefinition } from "../mcp/types";
import { compact, ok, seg, truncate, ToolInputError } from "./_shared";
import { docUrl, parseDocRef, resolveWikiNode } from "./_refs";

function escapeTitle(title: string): string {
  return title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function firstString(obj: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

export const docTools: ToolDefinition[] = [
  {
    name: "lark_doc_create",
    title: "Create Lark document",
    description:
      "Create a docx document from Markdown. Optionally place it in a Drive folder or Wiki node using a token or Lark URL. Returns document_id, citation URL and title.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Document title.", minLength: 1 },
        markdown: { type: "string", description: "Markdown content to create. It may be empty.", default: "" },
        folder_token: { type: "string", description: "Optional Drive folder token or Lark folder URL." },
        wiki_node_token: { type: "string", description: "Optional Wiki node token or Lark Wiki URL." },
      },
      required: ["title", "markdown"],
      additionalProperties: false,
    },
    annotations: { title: "Create Lark document", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const title = String(args.title ?? "").trim();
      const markdown = String(args.markdown ?? "");
      if (!title) throw new ToolInputError("title: provide a non-empty title");
      const titleTag = `<title>${escapeTitle(title)}</title>`;
      const content = markdown ? `${titleTag}\n${markdown}` : titleTag;
      const body: Record<string, unknown> = {
        format: "markdown",
        content,
        extra_param: '{"open_create_async":true}',
      };
      const parent = String(args.folder_token ?? args.wiki_node_token ?? "").trim();
      if (parent) {
        const ref = parseDocRef(parent, args.wiki_node_token ? "wiki" as any : "folder" as any);
        if (ref.type === "wiki") {
          const node = await resolveWikiNode(ctx.lark, ref.token);
          body.parent_token = node.node_token || ref.token;
        } else {
          body.parent_token = ref.token;
        }
      }
      const created = await ctx.lark.request<any>({
        method: "POST",
        path: "/open-apis/docs_ai/v1/documents",
        body,
      });
      let data = created.data ?? {};
      const initialTaskId = firstString(data, ["task_id"]) ?? firstString(data.task ?? {}, ["task_id"]);
      let taskId = initialTaskId;
      if (taskId) {
        for (let i = 0; i < 6; i++) {
          const polled = await ctx.lark.request<any>({
            method: "GET",
            path: `/open-apis/docs_ai/v1/async_tasks/${seg(taskId!)}`,
          });
          data = polled.data ?? {};
          const status = (firstString(data, ["status", "task_status"]) ?? "").toLowerCase();
          const done = !status || ["succeeded", "success", "completed", "done", "failed", "canceled", "cancelled"].includes(status);
          const doc = data.document ?? data.result?.document ?? data;
          if (done && (firstString(doc ?? {}, ["document_id", "doc_id", "token"]) || !["running", "pending", "processing"].includes(status))) break;
        }
      }
      const document = data.document ?? data.result?.document ?? data;
      const documentId = firstString(document, ["document_id", "doc_id", "token"]) ?? firstString(data, ["document_id", "doc_id", "token"]);
      const responseUrl = firstString(document, ["url", "web_url"]) ?? (documentId ? docUrl(ctx.lark, "docx", documentId) : ctx.lark.webBase);
      const returnedTitle = firstString(document, ["title", "name"]) ?? title;
      const output = compact({
        document_id: documentId,
        url: responseUrl,
        title: returnedTitle,
        task_id: taskId,
        note: taskId && !documentId ? `Document creation is asynchronous. Task ${taskId} was polled up to 6 times; query it with the Lark async task endpoint if no document_id was returned.` : undefined,
      });
      return ok(output);
    },
  },
  {
    name: "lark_doc_update",
    title: "Update Lark document",
    description:
      "Edit an existing docx or Wiki document with Markdown. append adds content, overwrite replaces the whole document (destructive), and replace_text replaces pattern text.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Docx/Wiki token or Lark document URL.", minLength: 1 },
        mode: { type: "string", description: "Update mode: append (default), overwrite (destructive), or replace_text.", enum: ["append", "overwrite", "replace_text"], default: "append" },
        markdown: { type: "string", description: "Markdown content to append, use as overwrite content, or replace matches." },
        pattern: { type: "string", description: "Text pattern to replace; required when mode is replace_text." },
      },
      required: ["id", "markdown"],
      additionalProperties: false,
    },
    annotations: { title: "Update Lark document", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const ref = parseDocRef(String(args.id ?? "").trim());
      let documentId = ref.token;
      if (ref.type === "wiki") {
        const node = await resolveWikiNode(ctx.lark, ref.token);
        if (node.obj_type !== "docx" && node.obj_type !== "doc") {
          throw new ToolInputError("id: the Wiki node must resolve to a docx or doc document");
        }
        documentId = node.obj_token || ref.token;
      }
      const mode = String(args.mode ?? "append");
      if (!["append", "overwrite", "replace_text"].includes(mode)) {
        throw new ToolInputError("mode: expected append, overwrite, or replace_text");
      }
      const markdown = String(args.markdown ?? "");
      if (!markdown) throw new ToolInputError("markdown: provide non-empty Markdown content");
      if (mode === "replace_text" && !String(args.pattern ?? "").trim()) {
        throw new ToolInputError("pattern: replace_text mode requires a non-empty pattern");
      }
      const body: Record<string, unknown> = { format: "markdown" };
      if (mode === "append") {
        // "append" is not available on every deployment; insert after the document end (-1) like lark-cli.
        body.command = "block_insert_after";
        body.block_id = "-1";
        body.content = markdown;
      } else if (mode === "overwrite") {
        body.command = "overwrite";
        body.content = markdown;
      } else {
        body.command = "str_replace";
        body.pattern = String(args.pattern);
        body.content = markdown;
      }
      const updated = await ctx.lark.request<any>({
        method: "PUT",
        path: `/open-apis/docs_ai/v1/documents/${seg(documentId)}`,
        body,
      });
      const data = updated.data ?? {};
      const summary = firstString(data, ["summary", "message", "status"]) ??
        (mode === "append" ? "Appended Markdown content." : mode === "overwrite" ? "Overwrote the document with Markdown content." : "Replaced matching text with Markdown content.");
      const output = compact({
        document_id: documentId,
        url: docUrl(ctx.lark, "docx", documentId),
        result: summary,
      });
      return ok(output);
    },
  },
];
