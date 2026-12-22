import { describe, expect, it } from "vitest";
import { taskTools } from "../../src/tools/task";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_task_list", () => {
  it("lists incomplete my_tasks by default", async () => {
    const lark = new FakeLark().on("GET", "/open-apis/task/v2/tasks", () => ({
      items: [{ guid: "task_1", summary: "Review", members: [{ id: "ou_1", role: "assignee" }], due: { timestamp: "1704067200000" } }],
      has_more: true,
      page_token: "pt_1",
    }));
    const tool = taskTools.find((t) => t.name === "lark_task_list")!;
    const res = await tool.handler({ limit: 10 }, lark.ctx());
    expect(lark.calls[0]).toMatchObject({
      method: "GET",
      query: { type: "my_tasks", completed: false, page_size: 10, user_id_type: "open_id" },
      identity: "user",
    });
    expect(res.structuredContent).toMatchObject({ has_more: true, page_token: "pt_1" });
  });

  it("uses task search for query", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/task/v2/tasks/search", () => ({ items: [{ guid: "task_1", summary: "Deploy" }], has_more: false }));
    const tool = taskTools.find((t) => t.name === "lark_task_list")!;
    const res = await tool.handler({ query: "Deploy", completed: true }, lark.ctx());
    expect(lark.calls[0]!.body).toEqual({ query: "Deploy", filter: { is_completed: true } });
    expect(res.structuredContent).toMatchObject({ tasks: [{ guid: "task_1", summary: "Deploy" }] });
  });
});

describe("lark_task_create", () => {
  it("creates task with time, members and tasklist", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/task/v2/tasks", () => ({ task: { guid: "task_1", app_link: "https://example/task_1" } }));
    const tool = taskTools.find((t) => t.name === "lark_task_create")!;
    const res = await tool.handler({
      summary: "Ship",
      due: "2026-12-24",
      all_day: true,
      assignee_open_ids: ["ou_1"],
      tasklist_guid: "tl_1",
      section_guid: "sec_1",
      client_token: "create-ship",
    }, lark.ctx());
    expect(lark.calls[0]!.body).toMatchObject({
      summary: "Ship",
      members: [{ id: "ou_1", role: "assignee", type: "user" }],
      tasklists: [{ tasklist_guid: "tl_1", section_guid: "sec_1" }],
      client_token: "create-ship",
    });
    expect((lark.calls[0]!.body as any).due.is_all_day).toBe(true);
    expect(res.structuredContent).toEqual({ guid: "task_1", url: "https://example/task_1" });
  });
});

describe("lark_task_update", () => {
  it("patches summary/completion and assignees", async () => {
    const lark = new FakeLark()
      .on("PATCH", "/open-apis/task/v2/tasks/task_1", () => ({ task: { guid: "task_1", summary: "Updated", completed_at: "1704067200000" } }))
      .on("POST", "/open-apis/task/v2/tasks/task_1/add_members", () => ({ task: {} }))
      .on("POST", "/open-apis/task/v2/tasks/task_1/remove_members", () => ({ task: {} }));
    const tool = taskTools.find((t) => t.name === "lark_task_update")!;
    const res = await tool.handler({ guid: "task_1", summary: "Updated", completed: true, add_assignee_open_ids: ["ou_1"], remove_assignee_open_ids: ["ou_2"] }, lark.ctx());
    expect(lark.calls[0]!.body).toMatchObject({
      task: { summary: "Updated", completed_at: expect.any(String) },
      update_fields: ["summary", "completed_at"],
    });
    expect(lark.calls).toHaveLength(3);
    expect(res.structuredContent).toMatchObject({ guid: "task_1", summary: "Updated" });
  });

  it("rejects no update and propagates LarkError", async () => {
    const tool = taskTools.find((t) => t.name === "lark_task_update")!;
    await expect(tool.handler({ guid: "task_1" }, new FakeLark().ctx())).rejects.toThrow("No fields to update");
    const lark = new FakeLark().on("PATCH", "/open-apis/task/v2/tasks/task_1", () => { throw larkError(99991672, "denied"); });
    await expect(tool.handler({ guid: "task_1", summary: "X" }, lark.ctx())).rejects.toMatchObject({ code: 99991672 });
  });
});
