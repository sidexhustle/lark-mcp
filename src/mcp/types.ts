import type { LarkApi } from "../lark/types";

/** Subset of JSON Schema used for tool input/output schemas. */
export interface JsonSchema {
  type?: "object" | "string" | "number" | "integer" | "boolean" | "array" | "null" | Array<"object" | "string" | "number" | "integer" | "boolean" | "array" | "null">;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: Array<string | number | boolean>;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  format?: string;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Read-only access to bundled static files (e.g. `/catalog/index.json`). */
export interface AssetReader {
  fetch(path: string): Promise<Response>;
}

export interface ToolContext {
  /** Lark Open API client for the connected owner. */
  lark: LarkApi;
  /** Public origin of this server, e.g. `https://lark-mcp.example.workers.dev` (no trailing slash). */
  origin: string;
  /** Bundled static assets. */
  assets: AssetReader;
}

export interface ToolDefinition<A = any> {
  /** snake_case, `lark_<domain>_<action>` except the generic `search` / `fetch`. */
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema & { type: "object" };
  outputSchema?: JsonSchema & { type: "object" };
  annotations: ToolAnnotations;
  /** True when the tool can create/modify/delete data; such tools need the `lark.write` OAuth scope. */
  write: boolean;
  handler: (args: A, ctx: ToolContext) => Promise<ToolResult>;
}
