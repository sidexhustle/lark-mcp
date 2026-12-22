import { describe, expect, it } from "vitest";
import { docTools } from "../../src/tools/doc";
import { FakeLark } from "../helpers/fake-lark";

describe("lark_doc_create", () => {
  it("creates Markdown in a folder and returns document details", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/docs_ai/v1/documents", (req) => ({
      document_id: "DxNew123456",
      url: "https://www.larksuite.com/docx/DxNew123456",
    }));
    const tool = docTools.find((t) => t.name === "lark_doc_create")!;
    const res = await tool.handler({ title: "Notes & Ideas", markdown: "# First", folder_token: "Fld123456789" }, lark.ctx());
    expect(lark.calls[0]?.body).toEqual({
      format: "markdown",
      content: "<title>Notes &amp; Ideas</title>\n# First",
      extra_param: '{"open_create_async":true}',
      parent_token: "Fld123456789",
    });
    expect(res.structuredContent).toMatchObject({
      document_id: "DxNew123456",
      url: "https://www.larksuite.com/docx/DxNew123456",
      title: "Notes & Ideas",
    });
  });

  it("polls at most six async tasks", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/docs_ai/v1/documents", () => ({ task_id: "task_1" }))
      .on("GET", "/open-apis/docs_ai/v1/async_tasks/task_1", () => ({ status: "running" }));
    const tool = docTools.find((t) => t.name === "lark_doc_create")!;
    const res = await tool.handler({ title: "Async", markdown: "Body" }, lark.ctx());
    expect(lark.calls.filter((c) => c.path.startsWith("/open-apis/docs_ai/v1/async_tasks")).length).toBe(6);
    expect(res.structuredContent).toMatchObject({ task_id: "task_1" });
  });
});

describe("lark_doc_update", () => {
  it("appends Markdown with the append command", async () => {
    const lark = new FakeLark().on("PUT", "/open-apis/docs_ai/v1/documents/Dx123456789", () => ({ status: "success" }));
    const tool = docTools.find((t) => t.name === "lark_doc_update")!;
    const res = await tool.handler({ id: "Dx123456789", markdown: "More", mode: "append" }, lark.ctx());
    expect(lark.calls[0]?.body).toEqual({ format: "markdown", command: "block_insert_after", block_id: "-1", content: "More" });
    expect(res.structuredContent).toMatchObject({ document_id: "Dx123456789", url: "https://www.larksuite.com/docx/Dx123456789" });
  });

  it("requires pattern for replace_text", async () => {
    const tool = docTools.find((t) => t.name === "lark_doc_update")!;
    await expect(tool.handler({ id: "Dx123456789", markdown: "New", mode: "replace_text" }, new FakeLark().ctx())).rejects.toThrow(/pattern/i);
  });
});
