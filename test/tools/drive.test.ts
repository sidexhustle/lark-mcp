import { describe, expect, it } from "vitest";
import { driveTools } from "../../src/tools/drive";
import { FakeLark } from "../helpers/fake-lark";

describe("lark_drive_list", () => {
  it("uses the root folder and shapes drive entries", async () => {
    const lark = new FakeLark()
      .on("GET", "/open-apis/drive/explorer/v2/root_folder/meta", () => ({ token: "FldRoot123" }))
      .on("GET", "/open-apis/drive/v1/files", (req) => ({
        files: [{ name: "Plan", type: "docx", token: "Dx123456789", url: "https://www.larksuite.com/docx/Dx123456789", created_time: 1704067200, owner_id: "ou_owner" }],
        has_more: true,
        next_page_token: "next",
      }));
    const tool = driveTools.find((t) => t.name === "lark_drive_list")!;
    const res = await tool.handler({ limit: 25 }, lark.ctx());
    expect(lark.calls[1]?.query).toMatchObject({ folder_token: "FldRoot123", page_size: 25, order_by: "EditedTime", direction: "DESC" });
    expect(res.structuredContent).toMatchObject({
      items: [{ name: "Plan", type: "docx", token: "Dx123456789", owner_id: "ou_owner" }],
      has_more: true,
      page_token: "next",
    });
  });
});

describe("lark_wiki_list", () => {
  it("lists accessible spaces including my_library", async () => {
    const lark = new FakeLark().on("GET", "/open-apis/wiki/v2/spaces", () => ({
      items: [{ space_id: "space_1", name: "Team Wiki" }],
      my_library: { space_id: "space_me", name: "My Library" },
      has_more: false,
    }));
    const tool = driveTools.find((t) => t.name === "lark_wiki_list")!;
    const res = await tool.handler({}, lark.ctx());
    expect(res.structuredContent).toMatchObject({
      spaces: [
        { space_id: "space_1", name: "Team Wiki" },
        { space_id: "space_me", name: "My Library", my_library: true },
      ],
    });
  });

  it("lists child nodes for a space", async () => {
    const lark = new FakeLark().on("GET", "/open-apis/wiki/v2/spaces/space_1/nodes", () => ({
      items: [{ node_token: "Wk123456789", title: "Overview", obj_type: "docx", obj_token: "Dx123456789", has_child: true }],
      has_more: false,
    }));
    const tool = driveTools.find((t) => t.name === "lark_wiki_list")!;
    const res = await tool.handler({ space_id: "space_1" }, lark.ctx());
    expect(res.structuredContent).toMatchObject({
      nodes: [{ node_token: "Wk123456789", title: "Overview", obj_type: "docx", obj_token: "Dx123456789", has_child: true }],
    });
  });
});
