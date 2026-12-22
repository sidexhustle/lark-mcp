import { describe, expect, it } from "vitest";
import { sheetTools } from "../../src/tools/sheets";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_sheet tools", () => {
  it("reads a named range and renders TSV", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/sheet_ai/v2/spreadsheets/sht_1/tools/invoke_read", (req) => {
      const body = req.body as { tool_name: string; input: string };
      if (body.tool_name === "get_workbook_structure") return { output: JSON.stringify({ sheets: [{ sheet_id: "s1", title: "Data", row_count: 100, column_count: 20 }] }) };
      expect(body.tool_name).toBe("get_cell_ranges");
      expect(JSON.parse(body.input)).toMatchObject({ excel_id: "sht_1", sheet_id: "s1", ranges: ["A1:B2"], cell_limit: 5000 });
      return { output: JSON.stringify({ ranges: [{ actual_range: "A1:B2", cells: [[{ value: "A" }, { value: 1 }], [{ value: "B" }, { value: 2 }]] }] }) };
    });
    const tool = sheetTools.find((t) => t.name === "lark_sheet_read")!;
    const res = await tool.handler({ spreadsheet: "https://example.larksuite.com/sheets/sht_1", sheet_id: "s1", range: "A1:B2" }, lark.ctx());
    expect(res.structuredContent).toEqual({ range: "A1:B2", values: [["A", 1], ["B", 2]], tsv: "A\t1\nB\t2" });
  });

  it("lists sheets and reads the first used range when range is omitted", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/sheet_ai/v2/spreadsheets/sht_1/tools/invoke_read", (req) => {
      const body = req.body as { tool_name: string };
      if (body.tool_name === "get_workbook_structure") return { output: JSON.stringify({ sheets: [{ sheet_id: "s1", title: "Data", row_count: 10, column_count: 5 }] }) };
      return { output: JSON.stringify({ ranges: [{ actual_range: "A1:B2", cells: [[{ value: "A" }, { value: "B" }]] }] }) };
    });
    const tool = sheetTools.find((t) => t.name === "lark_sheet_read")!;
    const res = await tool.handler({ spreadsheet_token: "sht_1" }, lark.ctx());
    expect(res.structuredContent).toMatchObject({ sheets: [{ sheet_id: "s1", title: "Data", row_count: 10, col_count: 5 }], range: "A1:E10" });
  });

  it("writes an overwrite range and appends rows", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/sheet_ai/v2/spreadsheets/sht_1/tools/invoke_write", (req) => {
        const body = req.body as { tool_name: string; input: string };
        const input = JSON.parse(body.input);
        if (body.tool_name === "set_cell_range") {
          expect(input).toMatchObject({ excel_id: "sht_1", sheet_id: "s1", range: "A1:B2", allow_overwrite: true });
          expect(input.cells).toEqual([[{ value: "A" }, { value: "B" }], [{ value: 1 }, { value: 2 }]]);
        } else {
          expect(body.tool_name).toBe("values_append");
          expect(input.values).toEqual([[3, 4]]);
        }
        return { output: JSON.stringify({ updated_range: "A1:B2", updated_cells_count: 4 }) };
      });
    const write = sheetTools.find((t) => t.name === "lark_sheet_write")!;
    await write.handler({ spreadsheet: "sht_1", sheet_id: "s1", range: "A1:B2", values: [["A", "B"], [1, 2]] }, lark.ctx());
    await write.handler({ spreadsheet: "sht_1", sheet_id: "s1", range: "A3", mode: "append", values: [[3, 4]] }, lark.ctx());
  });

  it("validates values and propagates a LarkError", async () => {
    const write = sheetTools.find((t) => t.name === "lark_sheet_write")!;
    await expect(write.handler({ spreadsheet: "sht_1", range: "A1", values: ["not a row"] }, new FakeLark().ctx())).rejects.toThrow("2D");

    const read = sheetTools.find((t) => t.name === "lark_sheet_read")!;
    const failing = new FakeLark().on("POST", "/open-apis/sheet_ai/v2/spreadsheets/sht_1/tools/invoke_read", () => {
      throw larkError(19002, "denied", ["sheets:spreadsheet:read"]);
    });
    await expect(read.handler({ spreadsheet: "sht_1", range: "A1" }, failing.ctx())).rejects.toMatchObject({ code: 19002 });
  });
});
