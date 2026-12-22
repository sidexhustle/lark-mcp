import type { ToolContext, ToolDefinition } from "../mcp/types";
import { LarkError } from "../lark/types";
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

interface SheetInfo {
  sheet_id: string;
  title: string;
  row_count: number;
  col_count: number;
}

async function getSheets(ctx: ToolContext, token: string): Promise<SheetInfo[]> {
  const res = await ctx.lark.request<{ sheets?: unknown[] }>(
    { method: "GET", path: `/open-apis/sheets/v3/spreadsheets/${seg(token)}/sheets/query`, query: { limit: 100 } },
  );
  if (!Array.isArray(res.data.sheets)) throw new ToolInputError("Spreadsheet returned no sheets");
  return res.data.sheets.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const sheet = raw as Record<string, unknown>;
    const id = String(sheet.sheet_id ?? "");
    if (!id) return [];
    const grid = sheet.grid_properties && typeof sheet.grid_properties === "object"
      ? sheet.grid_properties as Record<string, unknown>
      : {};
    return [{
      sheet_id: id,
      title: String(sheet.title ?? id),
      row_count: typeof grid.row_count === "number" ? grid.row_count : 0,
      col_count: typeof grid.column_count === "number" ? grid.column_count : 0,
    }];
  });
}

function columnName(index: number): string {
  let n = index;
  let name = "";
  while (n > 0) {
    n--;
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26);
  }
  return name;
}

function trimValues(values: unknown[][]): unknown[][] {
  let rows = values.map((row) => Array.isArray(row) ? row : [row]);
  while (rows.length && rows[rows.length - 1]!.every((v) => v === null || v === undefined || v === "")) rows.pop();
  if (!rows.length) return [];
  let lastCol = 0;
  for (const row of rows) {
    if (!row) continue;
    for (let col = row.length - 1; col >= 0; col--) {
      const v = row[col];
      if (v !== null && v !== undefined && v !== "") {
        lastCol = Math.max(lastCol, col + 1);
        break;
      }
    }
  }
  if (lastCol === 0) return [];
  const boundedRows = Math.min(rows.length, 5000);
  const boundedCols = Math.min(lastCol, 5000);
  rows = rows.slice(0, boundedRows).map((row) => row.slice(0, boundedCols));
  let cells = 0;
  for (const row of rows) {
    if (!row) continue;
    if (cells + row.length >= 5000) {
      const remaining = 5000 - cells;
      rows = rows.slice(0, rows.indexOf(row) + 1);
      if (remaining > 0) {
        const last = rows[rows.length - 1];
        if (last) rows[rows.length - 1] = last.slice(0, remaining);
      }
      break;
    }
    cells += row.length;
  }
  return rows;
}

function plainValues(raw: unknown): unknown[][] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).map((row) => Array.isArray(row) ? (row as unknown[]).map((cell) => {
    if (cell && typeof cell === "object") {
      const c = cell as Record<string, unknown>;
      if ("value" in c) return c.value;
      if ("formula" in c) return c.formula;
      if ("text" in c) return c.text;
    }
    return cell;
  }) : [raw]);
}

function tsv(values: unknown[][]): string {
  return values.map((row) => row.map((v) => v === null || v === undefined
    ? ""
    : String(v).replace(/\t/g, " ").replace(/\r?\n/g, " "),
  ).join("\t")).join("\n");
}

function parseRange(range: string, sheetId?: string): { sheetId?: string; a1: string } {
  const bang = range.indexOf("!");
  if (bang > 0) return { sheetId: range.slice(0, bang), a1: range.slice(bang + 1) };
  return { sheetId, a1: range };
}

function normalizeWriteValue(value: unknown): unknown {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "object") throw new ToolInputError("values: cells must be strings, numbers, booleans, or null");
  return value;
}

const sheetRefProps = {
  spreadsheet: { type: "string" as const, description: "Spreadsheet URL, /sheets/<token> or /wiki/<token> URL, or bare spreadsheet token." },
  spreadsheet_token: { type: "string" as const, description: "Alias for spreadsheet: bare spreadsheet token." },
  url: { type: "string" as const, description: "Alias for spreadsheet: spreadsheet or wiki URL." },
  sheet_id: { type: "string" as const, description: "Sheet ID. May come from the spreadsheet URL or workbook sheet query." },
};

export const sheetTools: ToolDefinition[] = [
  {
    name: "lark_sheet_read",
    title: "Read spreadsheet",
    description: "Reads plain spreadsheet values and TSV. Omit range to list sheets and read the first or selected sheet's bounded used range.",
    inputSchema: {
      type: "object",
      properties: {
        ...sheetRefProps,
        range: { type: "string", description: "Optional A1 range, or <sheetId>!A1:D50. Omit to list sheets and read the used range." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const resolved = await resolveSpreadsheet(args, ctx.lark);
      let sheets: SheetInfo[] | undefined;
      let sheetId = resolved.sheetId;
      const requestedRange = text(args, "range");

      if (!requestedRange || !sheetId) {
        sheets = await getSheets(ctx, resolved.token);
        if (!sheetId && sheets.length) sheetId = sheets[0]!.sheet_id;
      }

      let a1: string;
      if (requestedRange) {
        const parsed = parseRange(requestedRange, sheetId);
        sheetId = parsed.sheetId ?? sheetId;
        a1 = parsed.a1;
      } else {
        const sheet = sheets?.find((item) => item.sheet_id === sheetId) ?? sheets?.[0];
        if (!sheet) return ok(compact({ sheets: [], values: [], tsv: "", range: undefined }));
        sheetId = sheet.sheet_id;
        const rowCount = Math.max(1, sheet.row_count);
        const colCount = Math.max(1, sheet.col_count);
        a1 = `A1:${columnName(Math.min(colCount, 50))}${Math.min(rowCount, 100)}`;
      }
      if (!sheetId) throw new ToolInputError("sheet_id: required when the range does not include a sheet ID");

      const resolvedRange = `${sheetId}!${a1}`;
      const res = await ctx.lark.request<{ valueRange?: { range?: string; values?: unknown[][] }; values?: unknown[][] }>(
        {
          method: "GET",
          path: `/open-apis/sheets/v2/spreadsheets/${seg(resolved.token)}/values/${seg(resolvedRange)}`,
          query: { valueRenderOption: "FormattedValue", dateTimeRenderOption: "FormattedString" },
        },
      );
      const rawValues = res.data.valueRange?.values ?? res.data.values ?? [];
      const values = trimValues(plainValues(rawValues));
      const result: Record<string, unknown> = {
        range: res.data.valueRange?.range ?? resolvedRange,
        values,
        tsv: tsv(values),
      };
      if (sheets) result.sheets = sheets.map((sheet) => ({
        sheet_id: sheet.sheet_id,
        title: sheet.title,
        row_count: sheet.row_count,
        col_count: sheet.col_count,
      }));
      return ok(compact(result));
    },
  },
  {
    name: "lark_sheet_write",
    title: "Write spreadsheet",
    description: "Overwrites a range or appends rows in a spreadsheet. Overwrite defaults to the first sheet at A1 sized to the values.",
    inputSchema: {
      type: "object",
      properties: {
        ...sheetRefProps,
        range: { type: "string", description: "Target A1 range or <sheetId>!A1:D50. Omit overwrite to default to A1 sized to values." },
        values: { type: "array", description: "2D array of cell values.", items: { type: "array", description: "Row values.", items: { description: "String, number, boolean, or null cell value." } } },
        mode: { type: "string", description: "overwrite (default) or append.", enum: ["overwrite", "append"], default: "overwrite" },
      },
      required: ["values"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args: AnyArgs, ctx) {
      if (!Array.isArray(args.values) || !args.values.length) throw new ToolInputError("values: required non-empty 2D array");
      if (!args.values.every((row) => Array.isArray(row))) throw new ToolInputError("values: must be a 2D array");
      const rows = (args.values as unknown[][]).map((row) => row.map(normalizeWriteValue));
      let cells = rows.reduce((total, row) => total + row.length, 0);
      if (cells > 5000) throw new ToolInputError("values: maximum 5000 cells per write");

      const resolved = await resolveSpreadsheet(args, ctx.lark);
      const mode = text(args, "mode") ?? "overwrite";
      if (mode !== "overwrite" && mode !== "append") throw new ToolInputError("mode: expected overwrite or append");
      const rangeArg = text(args, "range");
      let sheetId = resolved.sheetId;
      let a1: string;
      if (rangeArg) {
        const parsed = parseRange(rangeArg, sheetId);
        sheetId = parsed.sheetId ?? sheetId;
        a1 = parsed.a1;
      } else {
        if (!sheetId) {
          const sheets = await getSheets(ctx, resolved.token);
          sheetId = sheets[0]?.sheet_id;
        }
        if (!sheetId) throw new ToolInputError("sheet_id: required; the spreadsheet has no sheets");
        if (mode === "append") {
          a1 = "A1";
        } else {
          const rowCount = rows.length;
          const colCount = Math.max(1, ...rows.map((row) => row.length));
          a1 = `A1:${columnName(colCount)}${rowCount}`;
        }
      }
      if (!sheetId) throw new ToolInputError("sheet_id: required when the range does not include a sheet ID");
      const resolvedRange = `${sheetId}!${a1}`;

      if (mode === "append") {
        try {
          const res = await ctx.lark.request<{
            updatedRange?: string;
            updatedCells?: number;
            updatedRows?: number;
            updatedColumns?: number;
          }>({
            method: "POST",
            path: `/open-apis/sheets/v2/spreadsheets/${seg(resolved.token)}/values_append`,
            query: { insertDataOption: "OVERWRITE" },
            body: { valueRange: { range: resolvedRange, values: rows } },
          });
          const updatedCells = res.data.updatedCells ?? cells;
          return ok(compact({ updated_range: res.data.updatedRange ?? resolvedRange, updated_cells: updatedCells }));
        } catch (error) {
          if (!(error instanceof LarkError)) throw error;
          let fallbackRange = resolvedRange;
          if (!rangeArg) {
            const sheets = await getSheets(ctx, resolved.token);
            const sheet = sheets.find((item) => item.sheet_id === sheetId) ?? sheets[0];
            if (sheet) {
              const rowCount = Math.min(Math.max(sheet.row_count, 1), 100);
              const readRange = `${sheet.sheet_id}!A1:${columnName(50)}${rowCount}`;
              const read = await ctx.lark.request<{ valueRange?: { values?: unknown[][] }; values?: unknown[][] }>(
                {
                  method: "GET",
                  path: `/open-apis/sheets/v2/spreadsheets/${seg(resolved.token)}/values/${seg(readRange)}`,
                  query: { valueRenderOption: "FormattedValue", dateTimeRenderOption: "FormattedString" },
                },
              );
              const existing = trimValues(plainValues(read.data.valueRange?.values ?? read.data.values ?? []));
              const nextRow = existing.length + 1;
              const colCount = Math.max(1, ...rows.map((row) => row.length));
              fallbackRange = `${sheet.sheet_id}!A${nextRow}:${columnName(colCount)}${nextRow}`;
            }
          }
          const res = await ctx.lark.request<{
            updatedRange?: string;
            updatedCells?: number;
          }>({
            method: "PUT",
            path: `/open-apis/sheets/v2/spreadsheets/${seg(resolved.token)}/values`,
            body: { valueRange: { range: fallbackRange, values: rows } },
          });
          return ok(compact({
            updated_range: res.data.updatedRange ?? fallbackRange,
            updated_cells: res.data.updatedCells ?? cells,
          }));
        }
      }

      const res = await ctx.lark.request<{
        updatedRange?: string;
        updatedCells?: number;
        updatedRows?: number;
        updatedColumns?: number;
      }>({
        method: "PUT",
        path: `/open-apis/sheets/v2/spreadsheets/${seg(resolved.token)}/values`,
        body: { valueRange: { range: resolvedRange, values: rows } },
      });
      const updatedCells = res.data.updatedCells ?? cells;
      return ok(compact({ updated_range: res.data.updatedRange ?? resolvedRange, updated_cells: updatedCells }));
    },
  },
];
