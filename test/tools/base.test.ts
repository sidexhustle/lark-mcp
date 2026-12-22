import { describe, expect, it } from "vitest";
import { baseTools } from "../../src/tools/base";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_base tools", () => {
  it("gets tables and fields for a Base URL", async () => {
    const lark = new FakeLark()
      .on("GET", "/open-apis/bitable/v1/apps/app_1/tables", () => ({
        items: [{ table_id: "tbl_1", name: "Tasks" }], has_more: false,
      }))
      .on("GET", "/open-apis/bitable/v1/apps/app_1/tables/tbl_1/fields", () => ({
        items: [{ field_id: "fld_1", field_name: "Status", type: 3, is_primary: true, property: { options: [{ name: "Open" }] } }],
        has_more: false,
      }));
    const tool = baseTools.find((t) => t.name === "lark_base_get_schema")!;
    const res = await tool.handler({ app_token: "https://example.larksuite.com/base/app_1?table=tbl_1" }, lark.ctx());
    expect(res.structuredContent).toEqual({
      app_token: "app_1",
      tables: [{ table_id: "tbl_1", name: "Tasks", fields: [{ field_id: "fld_1", name: "Status", type: "single_select", options: [{ name: "Open" }], primary: true }] }],
    });
  });

  it("searches and flattens readable record values with pagination", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/search", (req) => {
      expect(req.body).toEqual({ filter: { conjunction: "and", conditions: [{ field_name: "Status", operator: "is", value: ["Done"] }] }, automatic_fields: false });
      return {
        items: [{ record_id: "rec_1", fields: { Name: [{ text: "Alice" }], Owner: { name: "Bob", open_id: "ou_b" }, Date: 1704067200000 } }],
        has_more: true, page_token: "next",
      };
    });
    const tool = baseTools.find((t) => t.name === "lark_base_search_records")!;
    const res = await tool.handler({
      app_token: "app_1", table_id: "tbl_1", limit: 1,
      filter: { conjunction: "and", conditions: [{ field_name: "Status", operator: "is", value: ["Done"] }] },
    }, lark.ctx());
    expect(res.structuredContent).toMatchObject({ records: [{ record_id: "rec_1" }], has_more: true, page_token: "next" });
  });

  it("upserts creates and updates and deletes by batch", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/batch_create", () => ({ records: [{ record_id: "rec_new" }] }))
      .on("POST", "/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/batch_update", () => ({ records: [{ record_id: "rec_old" }] }))
      .on("POST", "/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/batch_delete", () => ({}));
    const upsert = baseTools.find((t) => t.name === "lark_base_upsert_records")!;
    const upsertRes = await upsert.handler({ app_token: "app_1", table_id: "tbl_1", items: [{ fields: { Name: "A" } }, { record_id: "rec_old", fields: { Name: "B" } }] }, lark.ctx());
    expect(upsertRes.structuredContent).toEqual({ record_ids: ["rec_new", "rec_old"] });
    const remove = baseTools.find((t) => t.name === "lark_base_delete_records")!;
    await remove.handler({ app_token: "app_1", table_id: "tbl_1", record_ids: ["rec_old"] }, lark.ctx());
  });

  it("validates missing table and propagates LarkError", async () => {
    const lark = new FakeLark();
    const search = baseTools.find((t) => t.name === "lark_base_search_records")!;
    await expect(search.handler({ app_token: "app_1" }, lark.ctx())).rejects.toThrow("table_id");

    const failing = new FakeLark().on("GET", "/open-apis/bitable/v1/apps/app_1/tables", () => {
      throw larkError(1254045, "permission denied", ["base:record:read"]);
    });
    await expect(baseTools.find((t) => t.name === "lark_base_get_schema")!.handler({ app_token: "app_1" }, failing.ctx()))
      .rejects.toMatchObject({ code: 1254045 });
  });
});
