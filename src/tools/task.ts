import type { ToolDefinition } from "../mcp/types";
import { compact, clampInt, seg, toUnixSeconds, toIso, ToolInputError, ok } from "./_shared";

function taskTime(value: string | number, field: string, allDay = false): Record<string, unknown> {
  const seconds = toUnixSeconds(value, field);
  let millis = seconds * 1000;
  if (allDay) {
    const date = new Date(millis);
    millis = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  }
  return { timestamp: String(millis), is_all_day: allDay };
}

function shapeTask(task: any): Record<string, unknown> {
  const assignees = Array.isArray(task.assignees)
    ? task.assignees
    : Array.isArray(task.members)
      ? task.members.filter((m: any) => m.role === "assignee").map((m: any) => m.id ?? m.open_id)
      : undefined;
  const tasklists = Array.isArray(task.tasklists)
    ? task.tasklists.map((tl: any) => typeof tl === "string" ? tl : tl.tasklist_guid)
    : undefined;
  const due = task.due?.timestamp ? toIso(Number(task.due.timestamp)) : undefined;
  return compact({
    guid: task.guid,
    summary: task.summary,
    description: task.description,
    due,
    start: task.start?.timestamp ? toIso(Number(task.start.timestamp)) : undefined,
    completed_at: task.completed_at ? toIso(task.completed_at) : undefined,
    assignees,
    tasklist: tasklists?.[0],
    url: task.url ?? task.app_link,
  });
}

export const taskTools: ToolDefinition[] = [
  {
    name: "lark_task_list",
    title: "List Lark tasks",
    description:
      "Lists tasks owned by the connected user: incomplete my_tasks by default. Supports completion filtering, tasklist, text search and cursor pagination; use tasklist_guid and page_token from prior results.",
    inputSchema: {
      type: "object",
      properties: {
        completed: { type: "boolean", description: "Optional completion filter: true completed, false incomplete, omitted all." },
        tasklist_guid: { type: "string", description: "Optional tasklist GUID to scope the search/list." },
        query: { type: "string", description: "Optional task text search; uses POST /task/v2/tasks/search when supported." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30, description: "Maximum tasks to return (default 30, hard max 100)." },
        page_token: { type: "string", description: "Optional pagination cursor." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const limit = clampInt(args.limit, 1, 100, 30);
      const pageToken = typeof args.page_token === "string" ? args.page_token.trim() : "";
      let data: any;
      if (typeof args.query === "string" && args.query.trim()) {
        const filter: Record<string, unknown> = {};
        if (typeof args.completed === "boolean") filter.is_completed = args.completed;
        const response = await ctx.lark.request<any>({
          method: "POST",
          path: "/open-apis/task/v2/tasks/search",
          query: { page_size: limit, user_id_type: "open_id", ...(pageToken ? { page_token: pageToken } : {}) },
          body: { query: args.query.trim(), ...(Object.keys(filter).length ? { filter } : {}) },
          identity: "user",
        });
        data = (response as any).data ?? response;
      } else {
        const response = await ctx.lark.request<any>({
          method: "GET",
          path: "/open-apis/task/v2/tasks",
          query: {
            type: "my_tasks",
            completed: typeof args.completed === "boolean" ? args.completed : false,
            page_size: limit,
            user_id_type: "open_id",
            ...(typeof args.tasklist_guid === "string" && args.tasklist_guid.trim()
              ? { tasklist_guid: args.tasklist_guid.trim() }
              : {}),
            ...(pageToken ? { page_token: pageToken } : {}),
          },
          identity: "user",
        });
        data = (response as any).data ?? response;
      }
      const items = Array.isArray(data.items) ? data.items : Array.isArray(data.tasks) ? data.tasks : [];
      const tasks = items.slice(0, limit).map((item: any) => typeof item === "string" ? { guid: item } : shapeTask(item));
      return ok(compact({
        tasks,
        has_more: data.has_more === true,
        page_token: typeof data.page_token === "string" ? data.page_token : undefined,
      }));
    },
  },
  {
    name: "lark_task_create",
    title: "Create Lark task",
    description:
      "Creates a Task v2 task with summary, optional description, start/due times and member roles. Assignee/follower IDs are open_ids; pass assignee open_ids to target people, and use lark_me to obtain the current user's open_id.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Required task title." },
        description: { type: "string", description: "Optional task description." },
        start: { description: "Optional start as ISO 8601 or unix seconds/milliseconds.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        due: { description: "Optional due time as ISO 8601 or unix seconds/milliseconds.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        all_day: { type: "boolean", default: false, description: "Whether start and due represent dates rather than exact times." },
        assignee_open_ids: { type: "array", items: { type: "string" }, maxItems: 50, description: "Open IDs of assignees; use lark_me for the current user's open_id." },
        follower_open_ids: { type: "array", items: { type: "string" }, maxItems: 50, description: "Open IDs of followers." },
        client_token: { type: "string", description: "Optional idempotency token for create retries; maximum 50 characters.", maxLength: 50 },
        tasklist_guid: { type: "string", description: "Optional tasklist GUID; use lark task list/search tooling to obtain one." },
        section_guid: { type: "string", description: "Optional section GUID within tasklist_guid." },
      },
      required: ["summary"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    write: true,
    async handler(args, ctx) {
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) throw new ToolInputError("summary is required");
      if (typeof args.client_token === "string" && args.client_token.length > 50) {
        throw new ToolInputError("client_token: maximum 50 characters");
      }
      const allDay = args.all_day === true;
      const body: Record<string, unknown> = { summary };
      if (typeof args.client_token === "string" && args.client_token.trim()) body.client_token = args.client_token.trim();
      if (typeof args.description === "string") body.description = args.description;
      if (args.start !== undefined) body.start = taskTime(args.start, "start", allDay);
      if (args.due !== undefined) body.due = taskTime(args.due, "due", allDay);
      const members: any[] = [];
      for (const id of Array.isArray(args.assignee_open_ids) ? args.assignee_open_ids : []) {
        if (typeof id !== "string" || !id.trim()) throw new ToolInputError("assignee_open_ids must contain non-empty open_id strings");
        members.push({ id: id.trim(), role: "assignee", type: "user" });
      }
      for (const id of Array.isArray(args.follower_open_ids) ? args.follower_open_ids : []) {
        if (typeof id !== "string" || !id.trim()) throw new ToolInputError("follower_open_ids must contain non-empty open_id strings");
        members.push({ id: id.trim(), role: "follower", type: "user" });
      }
      if (members.length) body.members = members;
      if (typeof args.tasklist_guid === "string" && args.tasklist_guid.trim()) {
        body.tasklists = [{
          tasklist_guid: args.tasklist_guid.trim(),
          ...(typeof args.section_guid === "string" && args.section_guid.trim() ? { section_guid: args.section_guid.trim() } : {}),
        }];
      } else if (typeof args.section_guid === "string" && args.section_guid.trim()) {
        throw new ToolInputError("section_guid requires tasklist_guid");
      }
      const response = await ctx.lark.request<any>({
        method: "POST",
        path: "/open-apis/task/v2/tasks",
        query: { user_id_type: "open_id" },
        body,
        identity: "user",
      });
      const data = (response as any).data ?? response;
      const task = data.task ?? data;
      return ok(compact({ guid: task.guid, url: task.url ?? task.app_link }));
    },
  },
  {
    name: "lark_task_update",
    title: "Update Lark task",
    description:
      "Updates a Task v2 task by guid: summary, description, start/due, completion state, and assignee additions/removals. Repeat calls are safe; completion uses completed_at and member changes use task member APIs.",
    inputSchema: {
      type: "object",
      properties: {
        guid: { type: "string", description: "Task GUID to update." },
        summary: { type: "string", description: "Optional new summary." },
        description: { type: "string", description: "Optional new description." },
        start: { description: "Optional new start time as ISO 8601 or unix.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        due: { description: "Optional new due time as ISO 8601 or unix.", oneOf: [{ type: "string" }, { type: "integer" }, { type: "number" }] },
        all_day: { type: "boolean", default: false, description: "Whether start/due are all-day values." },
        completed: { type: "boolean", description: "Optional completion state: true completes, false restores incomplete." },
        add_assignee_open_ids: { type: "array", items: { type: "string" }, description: "Assignee open_ids to add." },
        remove_assignee_open_ids: { type: "array", items: { type: "string" }, description: "Assignee open_ids to remove." },
      },
      required: ["guid"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    write: true,
    async handler(args, ctx) {
      const guid = typeof args.guid === "string" ? args.guid.trim() : "";
      if (!guid) throw new ToolInputError("guid is required");
      const allDay = args.all_day === true;
      const task: Record<string, unknown> = {};
      const updateFields: string[] = [];
      if (typeof args.summary === "string") { task.summary = args.summary; updateFields.push("summary"); }
      if (typeof args.description === "string") { task.description = args.description; updateFields.push("description"); }
      if (args.start !== undefined) { task.start = taskTime(args.start, "start", allDay); updateFields.push("start"); }
      if (args.due !== undefined) { task.due = taskTime(args.due, "due", allDay); updateFields.push("due"); }
      if (typeof args.completed === "boolean") {
        task.completed_at = args.completed ? String(Date.now()) : "0";
        updateFields.push("completed_at");
      }
      let updated: any;
      if (updateFields.length) {
        const response = await ctx.lark.request<any>({
          method: "PATCH",
          path: `/open-apis/task/v2/tasks/${seg(guid)}`,
          query: { user_id_type: "open_id" },
          body: { task, update_fields: updateFields },
          identity: "user",
        });
        const data = (response as any).data ?? response;
        updated = data.task ?? data;
      }
      for (const [action, ids] of [
        ["add", args.add_assignee_open_ids],
        ["remove", args.remove_assignee_open_ids],
      ] as const) {
        if (!Array.isArray(ids) || ids.length === 0) continue;
        const members = ids.map((id: unknown) => {
          if (typeof id !== "string" || !id.trim()) throw new ToolInputError(`${action}_assignee_open_ids must contain non-empty open_id strings`);
          return { id: id.trim(), role: "assignee", type: "user" };
        });
        await ctx.lark.request<any>({
          method: "POST",
          path: `/open-apis/task/v2/tasks/${seg(guid)}/${action}_members`,
          query: { user_id_type: "open_id" },
          body: { members },
          identity: "user",
        });
      }
      const addIds = Array.isArray(args.add_assignee_open_ids) ? args.add_assignee_open_ids : [];
      const removeIds = Array.isArray(args.remove_assignee_open_ids) ? args.remove_assignee_open_ids : [];
      if (!updateFields.length && addIds.length === 0 && removeIds.length === 0) {
        throw new ToolInputError("No fields to update");
      }
      if (!updated) {
        const response = await ctx.lark.request<any>({
          method: "GET",
          path: `/open-apis/task/v2/tasks/${seg(guid)}`,
          query: { user_id_type: "open_id" },
          identity: "user",
        });
        const data = (response as any).data ?? response;
        updated = data.task ?? data;
      }
      return ok(shapeTask(updated));
    },
  },
];
