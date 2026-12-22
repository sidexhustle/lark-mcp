import { describe, expect, it } from "vitest";
import { baseTools } from "../../src/tools/base";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_base tools", () => {
  it("gets v3 tables and fields for a Base URL", async () => {
    const lark = new FakeLark()
      .on("GET", "/open-apis/base/v3/bases/app_1/tables", (req) => {
        expect(req.query).toEqual({ offset: 0, limit: 300 });
        return {
          tables: [{ id: "tbl_1", name: "Tasks", records_count: 10, rev: 0 }],
          total: 1,
        };
      })
      .on("GET", "/open-apis/base/v3/bases/app_1/tables/tbl_1/fields", (req) => {
        expect(req.query).toEqual({ offset: 0, limit: 300 });
        return {
          fields: [{ id: "fld_1", name: "Status", type: "select", options: [{ name: "Open" }], is_primary: true }],
          total: 1,
        };
      });
    const tool = baseTools.find((t) => t.name === "lark_base_get_schema")!;
    const res = await tool.handler({ app_token: "https://example.larksuite.com/base/app_1?table=tbl_1" }, lark.ctx());
    expect(res.structuredContent).toEqual({
      app_token: "app_1",
      tables: [{ table_id: "tbl_1", name: "Tasks", fields: [{ field_id: "fld_1", name: "Status", type: "select", options: [{ name: "Open" }], primary: true }] }],
    });
  });

  it("lists columnar v3 records and encodes offset pagination", async () => {
    const lark = new FakeLark().on(
      "GET",
      "/open-apis/base/v3/bases/app_1/tables/tbl_1/records",
      (req) => {
        expect(req.query).toEqual({
          offset: 0,
          limit: 1,
          field_id: ["Text", "Owner"],
          filter: JSON.stringify({ logic: "and", conditions: [["Text", "intersects", "Alice"]] }),
          sort: JSON.stringify([{ field: "Text", desc: false }]),
        });
        return {
          data: [["Alice", { name: "Bob", open_id: "ou_b" }]],
          record_id_list: ["rec_1"],
          field_id_list: ["fld_text", "fld_owner"],
          field_type_list: ["text", "user"],
          fields: ["Text", "Owner"],
          has_more: true,
        };
      },
    );
    const tool = baseTools.find((t) => t.name === "lark_base_search_records")!;
    const res = await tool.handler({
      app_token: "app_1",
      table_id: "tbl_1",
      limit: 1,
      field_names: ["Text", "Owner"],
      filter: { logic: "and", conditions: [["Text", "intersects", "Alice"]] },
      sort: [{ field: "Text", desc: false }],
    }, lark.ctx());
    expect(res.structuredContent).toEqual({
      records: [{ record_id: "rec_1", fields: { Text: "Alice", Owner: { name: "Bob", open_id: "ou_b" } } }],
      has_more: true,
      page_token: "1",
    });
  });

  it("searches v3 records with keyword and flattens ISO dates", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/base/v3/bases/app_1/tables/tbl_1/records/search", (req) => {
      expect(req.body).toEqual({
        offset: 0,
        limit: 20,
        keyword: "Alice",
        search_fields: ["Text"],
        select_fields: ["Text", "Date"],
        view_id: "vew_1",
      });
      return {
        data: [["Alice", "2026-12-23"]],
        record_id_list: ["rec_1"],
        fields: ["Text", "Date"],
        has_more: false,
      };
    });
    const tool = baseTools.find((t) => t.name === "lark_base_search_records")!;
    const res = await tool.handler({
      app_token: "app_1",
      table_id: "tbl_1",
      limit: 20,
      keyword: "Alice",
      search_fields: ["Text"],
      field_names: ["Text", "Date"],
      view_id: "vew_1",
    }, lark.ctx());
    expect(res.structuredContent).toEqual({
      records: [{ record_id: "rec_1", fields: { Text: "Alice", Date: "2026-12-23T00:00:00.000Z" } }],
      has_more: false,
    });
  });

  it("upserts creates and updates and deletes by batch", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/base/v3/bases/app_1/tables/tbl_1/records/batch_create", (req) => {
        expect(req.body).toEqual({ create_records: [{ Name: "A" }] });
        return { record_id_list: ["rec_new"], rev: 1 };
      })
      .on("POST", "/open-apis/base/v3/bases/app_1/tables/tbl_1/records/batch_update", (req) => {
        expect(req.body).toEqual({ update_records: { rec_old: { Name: "B" } } });
        return { record_id_list: ["rec_old"], rev: 2 };
      })
      .on("POST", "/open-apis/base/v3/bases/app_1/tables/tbl_1/records/batch_delete", (req) => {
        expect(req.body).toEqual({ record_id_list: ["rec_old"] });
        return { record_id_list: ["rec_old"], rev: 3 };
      });
    const upsert = baseTools.find((t) => t.name === "lark_base_upsert_records")!;
    const upsertRes = await upsert.handler({ app_token: "app_1", table_id: "tbl_1", items: [{ fields: { Name: "A" } }, { record_id: "rec_old", fields: { Name: "B" } }] }, lark.ctx());
    expect(upsertRes.structuredContent).toEqual({ record_ids: ["rec_new", "rec_old"] });
    const remove = baseTools.find((t) => t.name === "lark_base_delete_records")!;
    const deleteRes = await remove.handler({ app_token: "app_1", table_id: "tbl_1", record_ids: ["rec_old"] }, lark.ctx());
    expect(deleteRes.structuredContent).toEqual({ deleted_record_ids: ["rec_old"] });
  });

  it("validates missing table and propagates LarkError", async () => {
    const lark = new FakeLark();
    const search = baseTools.find((t) => t.name === "lark_base_search_records")!;
    await expect(search.handler({ app_token: "app_1" }, lark.ctx())).rejects.toThrow("table_id");
    await expect(search.handler({ app_token: "app_1", table_id: "tbl_1", keyword: "Alice" }, lark.ctx())).rejects.toThrow("search_fields");

    const failing = new FakeLark().on("GET", "/open-apis/base/v3/bases/app_1/tables", () => {
      throw larkError(1254045, "permission denied", ["base:record:read"]);
    });
    await expect(baseTools.find((t) => t.name === "lark_base_get_schema")!.handler({ app_token: "app_1" }, failing.ctx()))
      .rejects.toMatchObject({ code: 1254045 });
  });
});
