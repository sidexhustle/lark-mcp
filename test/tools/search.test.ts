import { describe, expect, it } from "vitest";
import { searchTools } from "../../src/tools/search";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("search", () => {
  it("searches and shapes typed stable results", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/search/v2/doc_wiki/search", (req) => ({
      res_units: [{
        id: "Dx123456789",
        entity_type: "docx",
        title_highlighted: "Quarterly <h>Plan</h>",
        result_meta: { url: "https://www.larksuite.com/docx/Dx123456789", update_time: 1704067200000, owner: "ou_owner" },
      }],
      has_more: true,
      page_token: "next",
    }));
    const tool = searchTools.find((t) => t.name === "search")!;
    const res = await tool.handler({ query: "plan", limit: 5 }, lark.ctx());
    expect(lark.calls[0]?.body).toEqual({ query: "plan", page_size: 5, doc_filter: {}, wiki_filter: {} });
    expect(res.structuredContent).toEqual({
      results: [{
        id: "docx:Dx123456789",
        title: "Quarterly Plan",
        url: "https://www.larksuite.com/docx/Dx123456789",
        type: "docx",
        owner: "ou_owner",
        snippet: "Quarterly Plan",
        updated_at: "2024-01-01T00:00:00.000Z",
      }],
      has_more: true,
      page_token: "next",
    });
  });

  it("propagates LarkError", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/search/v2/doc_wiki/search", () => {
      throw larkError(99991672, "permission denied", ["search:docs:read"]);
    });
    const tool = searchTools.find((t) => t.name === "search")!;
    await expect(tool.handler({ query: "plan" }, lark.ctx())).rejects.toBeInstanceOf(Error);
  });
});

describe("fetch", () => {
  it("fetches docx Markdown and gets the title", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/docs_ai/v1/documents/Dx123456789/fetch", () => ({ document: { content: "# Hello" } }))
      .on("GET", "/open-apis/docx/v1/documents/Dx123456789", () => ({ document: { title: "Hello doc" } }));
    const tool = searchTools.find((t) => t.name === "fetch")!;
    const res = await tool.handler({ id: "Dx123456789" }, lark.ctx());
    expect(lark.calls[0]?.body).toMatchObject({ format: "markdown", export_option: { export_block_id: false } });
    expect(res.structuredContent).toMatchObject({
      id: "docx:Dx123456789",
      title: "Hello doc",
      text: "# Hello",
      url: "https://www.larksuite.com/docx/Dx123456789",
    });
  });

  it("falls back to raw docx content for unsupported docs_ai", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/docs_ai/v1/documents/Dx123456789/fetch", () => {
        throw larkError(404, "unsupported");
      })
      .on("GET", "/open-apis/docx/v1/documents/Dx123456789/raw_content", () => ({ content: "Raw content" }))
      .on("GET", "/open-apis/docx/v1/documents/Dx123456789", () => ({ title: "Raw doc" }));
    const tool = searchTools.find((t) => t.name === "fetch")!;
    const res = await tool.handler({ id: "docx:Dx123456789" }, lark.ctx());
    expect(res.structuredContent).toMatchObject({ text: "Raw content", title: "Raw doc" });
  });

  it("rejects an empty ID", async () => {
    const tool = searchTools.find((t) => t.name === "fetch")!;
    await expect(tool.handler({ id: " " }, new FakeLark().ctx())).rejects.toThrow(/empty/i);
  });
});
