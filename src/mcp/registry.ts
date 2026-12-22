import { apiTools } from "../tools/api";
import { baseTools } from "../tools/base";
import { calendarTools } from "../tools/calendar";
import { catalogTools } from "../tools/catalog";
import { contactTools } from "../tools/contact";
import { docTools } from "../tools/doc";
import { driveTools } from "../tools/drive";
import { imTools } from "../tools/im";
import { meTools } from "../tools/me";
import { searchTools } from "../tools/search";
import { sheetTools } from "../tools/sheets";
import { taskTools } from "../tools/task";
import type { ToolDefinition } from "./types";

export const READ_SCOPE = "lark.read";
export const WRITE_SCOPE = "lark.write";

const ALL: ToolDefinition[] = [
  ...searchTools,
  ...meTools,
  ...contactTools,
  ...imTools,
  ...docTools,
  ...driveTools,
  ...calendarTools,
  ...taskTools,
  ...baseTools,
  ...sheetTools,
  ...catalogTools,
  ...apiTools,
].sort((a, b) => a.name.localeCompare(b.name));

const BY_NAME = new Map<string, ToolDefinition>();
for (const t of ALL) {
  if (BY_NAME.has(t.name)) throw new Error(`Duplicate tool name ${t.name}`);
  BY_NAME.set(t.name, t);
}

export function getTool(name: string): ToolDefinition | undefined {
  return BY_NAME.get(name);
}

export function allTools(): readonly ToolDefinition[] {
  return ALL;
}

function descriptor(t: ToolDefinition) {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
    annotations: { title: t.title, ...t.annotations },
  };
}

// Tool lists are static per access level; build them once per isolate.
const LIST_READ = ALL.filter((t) => !t.write).map(descriptor);
const LIST_ALL = ALL.map(descriptor);

/** Tools visible to a grant: write tools only when the grant includes `lark.write`. */
export function listTools(canWrite: boolean) {
  return canWrite ? LIST_ALL : LIST_READ;
}
