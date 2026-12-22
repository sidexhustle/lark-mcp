import { describe, expect, it } from "vitest";
import { sheetTools } from "../../src/tools/sheets";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_sheet tools", () => {
  it("reads plain values and renders TSV", async () => {
    const lark = new FakeLark().on(
      "GET",
      "/open-apis/sheets/v2/spreadsheets/sht_1/values/s1!A1%3AB2",
      (req) => {
        expect(req.query).toEqual({ valueRenderOption: "FormattedValue", dateTimeRenderOption: "FormattedString" });
        return {
          revision: 3,
          spreadsheetToken: "sht_1",
          valueRange: {
            majorDimension: "ROWS",
            range: "s1!A1:B2",
            revision: 3,
            values: [["A", 1], ["B", 2]],
          },
        };
      },
    );
    const tool = sheetTools.find((t) => t.name === "lark_sheet_read")!;
    const res = await tool.handler(
      { spreadsheet: "https://example.larksuite.com/sheets/sht_1", sheet_id: "s1", range: "A1:B2" },
      lark.ctx(),
    );
    expect(res.structuredContent).toEqual({
      range: "s1!A1:B2",
      values: [["A", 1], ["B", 2]],
      tsv: "A\t1\nB\t2",
    });
  });

  it("lists sheets and reads the first used range when range is omitted", async () => {
    const lark = new FakeLark()
      .on("GET", "/open-apis/sheets/v3/spreadsheets/sht_1/sheets/query", () => ({
        sheets: [{ sheet_id: "s1", title: "Data", grid_properties: { row_count: 10, column_count: 5 } }],
      }))
      .on("GET", "/open-apis/sheets/v2/spreadsheets/sht_1/values/s1!A1%3AE10", () => ({
        spreadsheetToken: "sht_1",
        valueRange: {
          range: "s1!A1:E10",
          values: [["A", "B", null, null, null], [null, null, null, null, null]],
        },
      }));
    const tool = sheetTools.find((t) => t.name === "lark_sheet_read")!;
    const res = await tool.handler({ spreadsheet_token: "sht_1" }, lark.ctx());
    expect(res.structuredContent).toEqual({
      sheets: [{ sheet_id: "s1", title: "Data", row_count: 10, col_count: 5 }],
      range: "s1!A1:E10",
      values: [["A", "B"]],
      tsv: "A\tB",
    });
  });

  it("overwrites with a computed default range", async () => {
    const lark = new FakeLark()
      .on("GET", "/open-apis/sheets/v3/spreadsheets/sht_1/sheets/query", () => ({
        sheets: [{ sheet_id: "s1", title: "Data", grid_properties: { row_count: 100, column_count: 20 } }],
      }))
      .on("PUT", "/open-apis/sheets/v2/spreadsheets/sht_1/values", (req) => {
        expect(req.body).toEqual({
          valueRange: { range: "s1!A1:B2", values: [["A", "B"], [1, 2]] },
        });
        return { updatedRange: "s1!A1:B2", updatedCells: 4 };
      });
    const write = sheetTools.find((t) => t.name === "lark_sheet_write")!;
    const res = await write.handler(
      { spreadsheet: "sht_1", values: [["A", "B"], [1, 2]] },
      lark.ctx(),
    );
    expect(res.structuredContent).toEqual({ updated_range: "s1!A1:B2", updated_cells: 4 });
  });

  it("writes an explicit overwrite range and appends rows", async () => {
    const lark = new FakeLark()
      .on("PUT", "/open-apis/sheets/v2/spreadsheets/sht_1/values", (req) => {
        expect(req.body).toEqual({
          valueRange: { range: "s1!A1:B2", values: [["A", "B"], [1, 2]] },
        });
        return { updatedRange: "s1!A1:B2", updatedCells: 4 };
      })
      .on("POST", "/open-apis/sheets/v2/spreadsheets/sht_1/values_append", (req) => {
        expect(req.query).toEqual({ insertDataOption: "OVERWRITE" });
        expect(req.body).toEqual({
          valueRange: { range: "s1!A1", values: [[3, 4]] },
        });
        return { updatedRange: "s1!A3:B3", updatedCells: 2 };
      });
    const write = sheetTools.find((t) => t.name === "lark_sheet_write")!;
    await write.handler({ spreadsheet: "sht_1", sheet_id: "s1", range: "A1:B2", values: [["A", "B"], [1, 2]] }, lark.ctx());
    const res = await write.handler({ spreadsheet: "sht_1", sheet_id: "s1", mode: "append", values: [[3, 4]] }, lark.ctx());
    expect(res.structuredContent).toEqual({ updated_range: "s1!A3:B3", updated_cells: 2 });
  });

  it("falls back to read-plus-PUT when native append is unavailable", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/sheets/v2/spreadsheets/sht_1/values_append", () => {
        throw larkError(99991679, "Unauthorized");
      })
      .on("GET", "/open-apis/sheets/v3/spreadsheets/sht_1/sheets/query", () => ({
        sheets: [{ sheet_id: "s1", title: "Data", grid_properties: { row_count: 100, column_count: 20 } }],
      }))
      .on("GET", "/open-apis/sheets/v2/spreadsheets/sht_1/values/s1!A1%3AAX100", () => ({
        valueRange: { range: "s1!A1:AX100", values: [["A", 1], ["B", 2]] },
      }))
      .on("PUT", "/open-apis/sheets/v2/spreadsheets/sht_1/values", (req) => {
        expect(req.body).toEqual({
          valueRange: { range: "s1!A3:B3", values: [["C", 3]] },
        });
        return { updatedRange: "s1!A3:B3", updatedCells: 2 };
      });
    const write = sheetTools.find((t) => t.name === "lark_sheet_write")!;
    const res = await write.handler(
      { spreadsheet: "sht_1", mode: "append", values: [["C", 3]] },
      lark.ctx(),
    );
    expect(res.structuredContent).toEqual({ updated_range: "s1!A3:B3", updated_cells: 2 });
  });

  it("validates values and propagates a LarkError", async () => {
    const write = sheetTools.find((t) => t.name === "lark_sheet_write")!;
    await expect(write.handler({ spreadsheet: "sht_1", range: "A1", values: ["not a row"] }, new FakeLark().ctx())).rejects.toThrow("2D");

    const read = sheetTools.find((t) => t.name === "lark_sheet_read")!;
    const failing = new FakeLark().on("GET", "/open-apis/sheets/v3/spreadsheets/sht_1/sheets/query", () => {
      throw larkError(19002, "denied", ["sheets:spreadsheet:read"]);
    });
    await expect(read.handler({ spreadsheet: "sht_1" }, failing.ctx())).rejects.toMatchObject({ code: 19002 });
  });
});
