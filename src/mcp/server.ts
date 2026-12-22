import type { Env } from "../env";
import { HttpError, readBody } from "../lib/http";
import { LarkClient } from "../lark/client";
import { LarkError, LarkNotConnectedError } from "../lark/types";
import { ToolInputError } from "../tools/_shared";
import { getTool, listTools, WRITE_SCOPE } from "./registry";
import type { AssetReader, ToolContext, ToolResult } from "./types";
import { validate } from "./validate";

export const SERVER_INFO = { name: "lark-mcp", title: "Lark MCP", version: "1.0.0" };

export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const FIRST_MODERN = "2026-07-28";

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const META_CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities";

export const INSTRUCTIONS = [
  "Tools for the owner's Lark (Feishu) workspace through the Lark Open API, acting as the connected Lark user.",
  "Prefer the dedicated lark_* tools. For anything else: lark_api_search → lark_api_describe → lark_api_read (GET) or lark_api_write (POST/PUT/PATCH/DELETE).",
  "IDs: users ou_… (open_id; resolve names/emails with lark_contact_search), chats oc_…, messages om_…; documents accept Lark URLs.",
  "Times are ISO 8601 with an offset (e.g. 2026-12-24T09:00:00+07:00).",
  "Write tools change real data and may notify people: confirm intent before sending messages, inviting attendees, overwriting or deleting.",
].join("\n");

export interface McpAuth {
  grantId: string;
  clientId: string;
  scopes: Set<string>;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: any;
  result?: unknown;
  error?: unknown;
}

type Era = "modern" | "legacy";

interface Outcome {
  status: number;
  body?: unknown;
}

const isId = (id: unknown): id is string | number => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id: isId(id) ? id : null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonResponse(status: number, body: unknown, era?: Era, version?: string): Response {
  const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  if (era === "modern" && version) h.set("MCP-Protocol-Version", version);
  return new Response(JSON.stringify(body), { status, headers: h });
}

/** Decodes an `Mcp-Name` / `Mcp-Param-*` header value (plain or `=?base64?…?=`). */
export function decodeHeaderValue(v: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const bin = atob(m[1]!);
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Handles a POST to the MCP endpoint (already authenticated). */
export async function handleMcpPost(request: Request, env: Env, ctx: ExecutionContext, auth: McpAuth, origin: string): Promise<Response> {
  let raw: string;
  try {
    raw = await readBody(request, 1_048_576);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 400;
    return jsonResponse(status, rpcError(null, -32600, (e as Error).message));
  }
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return jsonResponse(400, rpcError(null, -32700, "Parse error"));
  }

  if (Array.isArray(msg)) {
    // JSON-RPC batches exist only in protocol 2025-03-26.
    if (msg.length === 0) return jsonResponse(400, rpcError(null, -32600, "Empty batch"));
    if (msg.some((m) => m && typeof m === "object" && (m as JsonRpcMessage).params?._meta?.[META_VERSION])) {
      return jsonResponse(400, rpcError(null, -32600, "Batching is not supported by this protocol version"));
    }
    const responses: unknown[] = [];
    for (const m of msg.slice(0, 20)) {
      const out = await handleLegacy(m as JsonRpcMessage, request, env, ctx, auth, origin);
      if (out.body !== undefined) responses.push(out.body);
    }
    return responses.length ? jsonResponse(200, responses) : new Response(null, { status: 202 });
  }
  if (!msg || typeof msg !== "object") return jsonResponse(400, rpcError(null, -32600, "Invalid Request"));
  const m = msg as JsonRpcMessage;

  const metaVersion = m.params?._meta?.[META_VERSION];
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  // Modern (2026-07-28+) requests carry per-request _meta and/or a modern MCP-Protocol-Version header;
  // legacy clients open with `initialize` and send neither.
  const modern = typeof metaVersion === "string" || (headerVersion !== null && headerVersion >= FIRST_MODERN);

  if (modern) {
    const out = await handleModern(m, request, env, ctx, auth, origin);
    return out.body === undefined ? new Response(null, { status: out.status }) : jsonResponse(out.status, out.body, "modern", String(metaVersion ?? ""));
  }
  if (headerVersion !== null && m.method !== "initialize" && !LEGACY_VERSIONS.includes(headerVersion)) {
    return jsonResponse(
      400,
      rpcError(m.id, -32600, `Unsupported MCP-Protocol-Version: ${headerVersion}`, { supported: SUPPORTED_VERSIONS, requested: headerVersion }),
    );
  }
  const out = await handleLegacy(m, request, env, ctx, auth, origin);
  return out.body === undefined ? new Response(null, { status: out.status }) : jsonResponse(out.status, out.body);
}

function shapeError(m: JsonRpcMessage): Outcome | null {
  if (m.jsonrpc !== "2.0") return { status: 400, body: rpcError(m.id, -32600, "Invalid Request: jsonrpc must be \"2.0\"") };
  if (m.method === undefined) {
    // A JSON-RPC response from the client; this server never sends requests, so just accept it.
    if ("result" in m || "error" in m) return { status: 202 };
    return { status: 400, body: rpcError(m.id, -32600, "Invalid Request") };
  }
  if (typeof m.method !== "string") return { status: 400, body: rpcError(m.id, -32600, "Invalid Request: method must be a string") };
  if (m.params !== undefined && (typeof m.params !== "object" || m.params === null)) {
    return { status: 400, body: rpcError(m.id, -32602, "Invalid params") };
  }
  if (m.id !== undefined && !isId(m.id)) return { status: 400, body: rpcError(null, -32600, "Invalid Request: bad id") };
  return null;
}

async function handleLegacy(m: JsonRpcMessage, _req: Request, env: Env, ctx: ExecutionContext, auth: McpAuth, origin: string): Promise<Outcome> {
  if (!m || typeof m !== "object") return { status: 400, body: rpcError(null, -32600, "Invalid Request") };
  const bad = shapeError(m);
  if (bad) return bad;
  if (m.id === undefined) return { status: 202 }; // notification (e.g. notifications/initialized)
  switch (m.method) {
    case "initialize": {
      const requested = m.params?.protocolVersion;
      const version = typeof requested === "string" && LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
      return {
        status: 200,
        body: rpcResult(m.id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }),
      };
    }
    case "ping":
      return { status: 200, body: rpcResult(m.id, {}) };
    case "tools/list":
      return { status: 200, body: rpcResult(m.id, { tools: listTools(auth.scopes.has(WRITE_SCOPE)) }) };
    case "tools/call": {
      const out = await callTool(m.params, env, ctx, auth, origin);
      return { status: 200, body: "error" in out ? rpcError(m.id, out.error.code, out.error.message) : rpcResult(m.id, out.result) };
    }
    case "prompts/list":
    case "resources/list":
    case "resources/templates/list":
      return { status: 200, body: rpcResult(m.id, EMPTY_LISTS[m.method]) };
    case "prompts/get":
      return { status: 200, body: rpcError(m.id, -32602, `Unknown prompt: ${String(m.params?.name ?? "")}`) };
    case "resources/read":
      return { status: 200, body: rpcError(m.id, -32002, "Resource not found", { uri: m.params?.uri }) };
    default:
      return { status: 200, body: rpcError(m.id, -32601, `Method not found: ${m.method}`) };
  }
}

async function handleModern(m: JsonRpcMessage, req: Request, env: Env, ctx: ExecutionContext, auth: McpAuth, origin: string): Promise<Outcome> {
  const bad = shapeError(m);
  if (bad) return bad;
  // 2026-07-28 defines no client notifications over HTTP; accept and ignore any.
  if (m.id === undefined) return { status: 202 };
  const reqMeta = m.params?._meta;
  if (!reqMeta || typeof reqMeta !== "object" || Array.isArray(reqMeta)) {
    return { status: 400, body: rpcError(m.id, -32602, "Invalid params: _meta with io.modelcontextprotocol/protocolVersion and clientCapabilities is required") };
  }
  const metaVersion = reqMeta[META_VERSION];
  if (typeof metaVersion !== "string" || !metaVersion) {
    return { status: 400, body: rpcError(m.id, -32602, `Invalid params: _meta.${META_VERSION} is required`) };
  }
  const caps = reqMeta[META_CLIENT_CAPS];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return { status: 400, body: rpcError(m.id, -32602, `Invalid params: _meta.${META_CLIENT_CAPS} is required`) };
  }
  const headerVersion = req.headers.get("MCP-Protocol-Version");
  if (!headerVersion) return { status: 400, body: rpcError(m.id, -32020, "Header mismatch: MCP-Protocol-Version header is required") };
  if (headerVersion !== metaVersion) {
    return { status: 400, body: rpcError(m.id, -32020, `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match _meta protocolVersion '${String(metaVersion ?? "")}'`) };
  }
  {
    const methodHeader = req.headers.get("Mcp-Method");
    if (methodHeader === null) return { status: 400, body: rpcError(m.id, -32020, "Header mismatch: Mcp-Method header is required") };
    if (methodHeader !== m.method) return { status: 400, body: rpcError(m.id, -32020, `Header mismatch: Mcp-Method '${methodHeader}' does not match '${String(m.method)}'`) };
    if (m.method === "tools/call" || m.method === "resources/read" || m.method === "prompts/get") {
      const nameHeader = req.headers.get("Mcp-Name");
      const bodyName = m.method === "resources/read" ? m.params?.uri : m.params?.name;
      if (nameHeader === null) return { status: 400, body: rpcError(m.id, -32020, "Header mismatch: Mcp-Name header is required") };
      const decoded = decodeHeaderValue(nameHeader);
      if (decoded === null || decoded !== bodyName) {
        return { status: 400, body: rpcError(m.id, -32020, `Header mismatch: Mcp-Name does not match the request body`) };
      }
    }
  }
  if (!MODERN_VERSIONS.includes(String(metaVersion))) {
    return {
      status: 400,
      body: rpcError(m.id, -32022, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: metaVersion }),
    };
  }
  const meta = { [META_SERVER_INFO]: SERVER_INFO };
  switch (m.method) {
    case "server/discover":
      return {
        status: 200,
        body: rpcResult(m.id, {
          resultType: "complete",
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: {}, prompts: {}, resources: {} },
          instructions: INSTRUCTIONS,
          ttlMs: 3_600_000,
          cacheScope: "private",
          _meta: meta,
        }),
      };
    case "tools/list":
      return {
        status: 200,
        body: rpcResult(m.id, { resultType: "complete", tools: listTools(auth.scopes.has(WRITE_SCOPE)), ttlMs: 3_600_000, cacheScope: "private", _meta: meta }),
      };
    case "tools/call": {
      const out = await callTool(m.params, env, ctx, auth, origin);
      if ("error" in out) return { status: 200, body: rpcError(m.id, out.error.code, out.error.message) };
      return { status: 200, body: rpcResult(m.id, { resultType: "complete", ...out.result, _meta: meta }) };
    }
    case "prompts/list":
    case "resources/list":
    case "resources/templates/list":
      return { status: 200, body: rpcResult(m.id, { resultType: "complete", ...EMPTY_LISTS[m.method], ttlMs: 3_600_000, cacheScope: "private", _meta: meta }) };
    case "prompts/get":
      return { status: 200, body: rpcError(m.id, -32602, `Unknown prompt: ${String(m.params?.name ?? "")}`) };
    case "resources/read":
      return { status: 200, body: rpcError(m.id, -32602, "Resource not found", { uri: m.params?.uri }) };
    default:
      return { status: 404, body: rpcError(m.id, -32601, `Method not found: ${String(m.method)}`) };
  }
}

let cachedReader: { env: Env; reader: AssetReader } | undefined;

/** One reader per isolate so tools can cache parsed assets (the catalog) across requests. */
function assetReader(env: Env): AssetReader {
  if (cachedReader?.env !== env) {
    cachedReader = { env, reader: { fetch: (path: string) => env.ASSETS.fetch(new Request(new URL(path, "https://assets.invalid").toString())) } };
  }
  return cachedReader.reader;
}

// This server's functionality is in tools; prompts and resources are declared but empty.
const EMPTY_LISTS: Record<string, Record<string, unknown[]>> = {
  "prompts/list": { prompts: [] },
  "resources/list": { resources: [] },
  "resources/templates/list": { resourceTemplates: [] },
};

type CallOutcome = { result: ToolResult } | { error: { code: number; message: string } };

async function callTool(params: any, env: Env, ctx: ExecutionContext, auth: McpAuth, origin: string): Promise<CallOutcome> {
  const name = params?.name;
  if (typeof name !== "string") return { error: { code: -32602, message: "Invalid params: name is required" } };
  const tool = getTool(name);
  if (!tool) return { error: { code: -32602, message: `Unknown tool: ${name}` } };
  if (tool.write && !auth.scopes.has(WRITE_SCOPE)) {
    return { error: { code: -32602, message: `Tool ${name} changes data, but this client was authorized read-only. Reconnect it with write access.` } };
  }
  const args = params?.arguments ?? {};
  if (typeof args !== "object" || Array.isArray(args) || args === null) return { error: { code: -32602, message: "Invalid params: arguments must be an object" } };
  const problems = validate(tool.inputSchema, args);
  if (problems.length) {
    return { result: { content: [{ type: "text", text: `Invalid arguments for ${name}:\n- ${problems.join("\n- ")}` }], isError: true } };
  }
  try {
    const toolCtx: ToolContext = {
      lark: await LarkClient.create(env, ctx, origin),
      origin,
      assets: assetReader(env),
    };
    return { result: await tool.handler(args, toolCtx) };
  } catch (e) {
    return { result: { content: [{ type: "text", text: describeError(e, origin) }], isError: true } };
  }
}

export function describeError(e: unknown, origin: string): string {
  if (e instanceof ToolInputError) return e.message;
  if (e instanceof LarkNotConnectedError) return `${e.message} Website: ${origin}/`;
  if (e instanceof LarkError) {
    const parts = [e.message];
    if (e.hint) parts.push(e.hint);
    if (e.logId) parts.push(`(log_id: ${e.logId})`);
    return parts.join("\n");
  }
  console.error("tool error", e instanceof Error ? e.message : String(e));
  return `Internal error: ${e instanceof Error ? e.message : "unexpected failure"}`;
}
