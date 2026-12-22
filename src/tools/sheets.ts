import type { ToolContext, ToolDefinition } from "../mcp/types";
import { compact, ok, seg, ToolInputError } from "./_shared";
import { parseDocRef, resolveWikiNode } from "./_refs";

type AnyArgs = Record<string, unknown>;

function text(args: AnyArgs, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}

async function resolveSpreadsheet(args: AnyArgs, lark: any): Promise<{ token: string; sheetId?: string }> {
  const raw = text(args, "spreadsheet") ?? text(args, "spreadsheet_token") ?? text(args, "url");
  if (!raw) throw new ToolInputError("spreadsheet: required spreadsheet URL or token");
  if (/^[A-Za-z0-9_-]+$/.test(raw)) {
    return { token: raw, sheetId: text(args, "sheet_id") };
  }
  const ref = parseDocRef(raw, "sheet");
  let token = ref.token;
  if (ref.type === "wiki") {
    const node = await resolveWikiNode(lark, ref.token);
    if (node.obj_type !== "sheet" || !node.obj_token) throw new ToolInputError("Wiki node does not resolve to a spreadsheet");
    token = node.obj_token;
  } else if (ref.type !== "sheet") {
    throw new ToolInputError("Expected a spreadsheet URL, wiki URL resolving to a sheet, or spreadsheet token");
  }
  return { token, sheetId: ref.params.sheet ?? text(args, "sheet_id") };
}

function parseRange(range: string, fallbackSheetId?: string): { range: string; sheetId?: string; sheetName?: string } {
  const bang = range.indexOf("!");
  if (bang > 0) return { sheetName: range.slice(0, bang), range: range.slice(bang + 1) };
  return { range, sheetId: fallbackSheetId };
}

function toolCall(token: string, kind: "read" | "write", toolName: string, input: Record<string, unknown>) {
  return {
    method: "POST" as const,
    path: `/open-apis/sheet_ai/v2/spreadsheets/${seg(token)}/tools/invoke_${kind}`,
    body: { tool_name: toolName, input: JSON.stringify(input) },
  };
}

function flattenCells(out: Record<string, unknown>): unknown[][] {
  const ranges = out.ranges as Record<string, unknown>[] | undefined;
  if (!ranges?.length) return [];
  const cells = ranges[0]?.cells;
  if (!Array.isArray(cells)) return [];
  return cells.map((row) => Array.isArray(row)
    ? row.map((cell) => {
        if (cell && typeof cell === "object") {
          const c = cell as Record<string, unknown>;
          if ("value" in c) return c.value;
          if ("formula" in c) return c.formula;
        }
        return cell ?? "";
      })
    : [row ?? ""],
  );
}

function tsv(values: unknown[][]): string {
  return values.map((row) => row.map((v) => v === null || v === undefined ? "" : String(v).replace(/\t/g," ").replace(/\r?\n/g," ")).join("\t")).join("\n");
}

async function getStructure(ctx: ToolContext, token: string): Promise<Record<string, unknown>[]> {
  const res = await ctx.lark.request<{ output?: string }>(
    toolCall(token, "read", "get_workbook_structure", { excel_id: token }),
  );
  let output: Record<string, unknown> = {};
  if (typeof res.data.output === "string") {
    try { output = JSON.parse(res.data.output); } catch { throw new ToolInputError("Spreadsheet returned invalid workbook structure"); }
  } else if (res.data && typeof res.data === "object") output = res.data as Record<string, unknown>;
  const sheets = output.sheets;
  if (!Array.isArray(sheets)) throw new ToolInputError("Spreadsheet workbook structure returned no sheets");
  return sheets as Record<string, unknown>[];
}

const sheetRefProps = {
  spreadsheet: { type: "string" as const, description: "Spreadsheet URL, /sheets/<token> or /wiki/<token> URL, or bare spreadsheet token." },
  spreadsheet_token: { type: "string" as const, description: "Alias for spreadsheet: bare spreadsheet token." },
  url: { type: "string" as const, description: "Alias for spreadsheet: spreadsheet or wiki URL." },
  sheet_id: { type: "string" as const, description: "Sheet ID. May come from the spreadsheet URL or use workbook structure to obtain it." },
};

export const sheetTools: ToolDefinition[] = [
  {
    name: "lark_sheet_read",
    title: "Read spreadsheet",
    description: "Reads a spreadsheet range or lists sheets and reads the first sheet's used range. Supports <sheetId>!A1:D50 and plain A1 ranges.",
    inputSchema: {
      type: "object",
      properties: {
        ...sheetRefProps,
        range: { type: "string", description: "Optional A1 range, or <sheetId>!A1:D50. Omit to list sheets and read the first sheet's bounded used range." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveSpreadsheet(args, ctx.lark);
      const structure = await getStructure(ctx, resolved.token);
      if (!text(args, "range")) {
        const sheets = structure.map((sheet) => compact({
          sheet_id: sheet.sheet_id,
          title: sheet.title ?? sheet.sheet_name,
          row_count: sheet.row_count,
          col_count: sheet.column_count,
        }));
        const first = structure[0];
        if (!first) return ok(compact({ sheets, values: [], tsv: "", range: undefined }));
        const sheetId = String(first.sheet_id ?? "");
        const rowCount = typeof first.row_count === "number" ? first.row_count : 100;
        const colCount = typeof first.column_count === "number" ? first.column_count : 26;
        const boundedRows = Math.min(rowCount, 100);
        const boundedCols = Math.min(colCount, 50);
        const lastCol = (() => {
          let n = boundedCols;
          let s = "";
          while (n > 0) { n--; s = String.fromCharCode(65 + n % 26) + s; n = Math.floor(n / 26); }
          return s;
        })();
        const usedRange = `A1:${lastCol}${boundedRows}`;
        const res = await ctx.lark.request<{ output?: string }>(toolCall(resolved.token, "read", "get_cell_ranges", {
          excel_id: resolved.token,
          sheet_id: sheetId,
          ranges: [usedRange],
          cell_limit: 5000,
        }));
        let out: Record<string, unknown> = {};
        if (typeof res.data.output === "string") { try { out = JSON.parse(res.data.output); } catch { out = {}; } }
        let values = flattenCells(out);
        let cells = values.reduce((n, row) => n + row.length, 0);
        if (cells > 5000) values = values.slice(0, 5000).map((row) => row.slice(0, 5000));
        return ok(compact({ sheets, range: usedRange, values, tsv: tsv(values) }));
      }
      let rangeArg = text(args, "range")!;
      const parsed = parseRange(rangeArg, resolved.sheetId);
      const res = await ctx.lark.request<{ output?: string }>(toolCall(resolved.token, "read", "get_cell_ranges", compact({
        excel_id: resolved.token,
        sheet_id: parsed.sheetId,
        sheet_name: parsed.sheetName,
        ranges: [parsed.range],
        cell_limit: 5000,
      })));
      let out: Record<string, unknown> = {};
      if (typeof res.data.output === "string") { try { out = JSON.parse(res.data.output); } catch { throw new ToolInputError("Spreadsheet returned invalid range data"); } }
      let values = flattenCells(out);
      if (values.reduce((n, row) => n + row.length, 0) > 5000) {
        values = values.slice(0, 5000).map((row) => row.slice(0, 5000));
      }
      const actual = (out.ranges as Record<string, unknown>[] | undefined)?.[0]?.actual_range;
      return ok(compact({ range: actual ?? rangeArg, values, tsv: tsv(values) }));
    },
  },
  {
    name: "lark_sheet_write",
    title: "Write spreadsheet",
    description: "Overwrites a range with a 2D values array, or appends rows after the last row using mode append.",
    inputSchema: {
      type: "object",
      properties: {
        ...sheetRefProps,
        range: { type: "string", description: "Target A1 range or <sheetId>!A1:D50. Required for overwrite; optional as append anchor.", },
        sheet_id: { type: "string", description: "Target sheet ID; alternatively include <sheetId>! in range." },
        values: { type: "array", description: "2D array of cell values.", items: { type: "array", description: "Row values.", items: { description: "Cell value.", } } },
        mode: { type: "string", description: "overwrite (default) or append.", enum: ["overwrite", "append"], default: "overwrite" },
      },
      required: ["values"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args: AnyArgs, ctx) {
      if (!Array.isArray(args.values) || !args.values.length) throw new ToolInputError("values: required non-empty 2D array");
      const rows = args.values as unknown[][];
      if (!rows.every((row) => Array.isArray(row))) throw new ToolInputError("values: must be a 2D array");
      let cells = 0;
      for (const row of rows) cells += row.length;
      if (cells > 5000) throw new ToolInputError("values: maximum 5000 cells per write");
      const resolved = await resolveSpreadsheet(args, ctx.lark);
      const mode = text(args, "mode") ?? "overwrite";
      if (mode !== "overwrite" && mode !== "append") throw new ToolInputError("mode: expected overwrite or append");
      let rangeArg = text(args, "range");
      let parsed: { range: string; sheetId?: string; sheetName?: string } = { range: "A1", sheetId: resolved.sheetId };
      if (rangeArg) parsed = parseRange(rangeArg, resolved.sheetId);
      if (mode === "append") {
        const res = await ctx.lark.request<{ output?: string }>(toolCall(resolved.token, "write", "values_append", compact({
          excel_id: resolved.token,
          sheet_id: parsed.sheetId,
          sheet_name: parsed.sheetName,
          range: parsed.range,
          values: rows,
        })));
        let out: Record<string, unknown> = {};
        if (typeof res.data.output === "string") { try { out = JSON.parse(res.data.output); } catch { out = {}; } }
        return ok(compact({ updated_range: out.updated_range ?? out.range ?? rangeArg, updated_cells: out.updated_cells_count ?? cells }));
      }
      if (!rangeArg) throw new ToolInputError("range: required in overwrite mode");
      const typedCells = rows.map((row) => row.map((value) => ({ value })));
      const res = await ctx.lark.request<{ output?: string }>(toolCall(resolved.token, "write", "set_cell_range", compact({
        excel_id: resolved.token,
        sheet_id: parsed.sheetId,
        sheet_name: parsed.sheetName,
        range: parsed.range,
        cells: typedCells,
        allow_overwrite: true,
      })));
      let out: Record<string, unknown> = {};
      if (typeof res.data.output === "string") { try { out = JSON.parse(res.data.output); } catch { out = {}; } }
      return ok(compact({ updated_range: out.updated_range ?? out.range ?? parsed.range, updated_cells: out.updated_cells_count ?? cells }));
    },
  },
];
