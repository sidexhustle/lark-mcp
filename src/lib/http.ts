export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly expose = true,
  ) {
    super(message);
  }
}

const BASE_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  // "same-origin" keeps URLs private from other sites while letting browsers send a real Origin
  // header on our own form posts ("no-referrer" makes them send "Origin: null").
  "Referrer-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cache-Control": "no-store",
};

export interface CspOptions {
  /** Extra form-action sources (e.g. an OAuth client's redirect origin). */
  formAction?: string[];
}

export function htmlHeaders(csp: CspOptions = {}): Headers {
  const formAction = ["'self'", ...(csp.formAction ?? [])].join(" ");
  const h = new Headers(BASE_HEADERS);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  );
  h.set("X-Frame-Options", "DENY");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  return h;
}

export function html(body: string, status = 200, csp?: CspOptions, extra?: HeadersInit): Response {
  const h = htmlHeaders(csp);
  if (extra) new Headers(extra).forEach((v, k) => h.append(k, v));
  return new Response(body, { status, headers: h });
}

export function json(data: unknown, status = 200, extra?: HeadersInit): Response {
  const h = new Headers(BASE_HEADERS);
  h.set("Content-Type", "application/json; charset=utf-8");
  if (extra) new Headers(extra).forEach((v, k) => h.set(k, v));
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function text(body: string, status = 200, extra?: HeadersInit): Response {
  const h = new Headers(BASE_HEADERS);
  h.set("Content-Type", "text/plain; charset=utf-8");
  if (extra) new Headers(extra).forEach((v, k) => h.set(k, v));
  return new Response(body, { status, headers: h });
}

export function redirect(location: string, status = 303, extra?: HeadersInit): Response {
  const h = new Headers(BASE_HEADERS);
  h.set("Location", location);
  if (extra) new Headers(extra).forEach((v, k) => h.append(k, v));
  return new Response(null, { status, headers: h });
}

/** CORS for token-authenticated endpoints (no cookies are ever accepted cross-origin). */
export function withCors(resp: Response, request: Request): Response {
  const h = new Headers(resp.headers);
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id");
  if (request.method === "OPTIONS") {
    h.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    const reqHeaders = request.headers.get("Access-Control-Request-Headers");
    h.set("Access-Control-Allow-Headers", reqHeaders && /^[\w\-, ]{1,1000}$/.test(reqHeaders) ? reqHeaders : "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name");
    h.set("Access-Control-Max-Age", "86400");
  }
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

/** Reads a request body as text, enforcing a byte limit. */
export async function readBody(request: Request, maxBytes: number): Promise<string> {
  const len = Number(request.headers.get("Content-Length") ?? "NaN");
  if (Number.isFinite(len) && len > maxBytes) throw new HttpError(413, "Request body too large");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function readForm(request: Request, maxBytes = 16_384): Promise<URLSearchParams> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    throw new HttpError(415, "Expected application/x-www-form-urlencoded");
  }
  return new URLSearchParams(await readBody(request, maxBytes));
}

export async function readJson<T = unknown>(request: Request, maxBytes = 65_536): Promise<T> {
  const body = await readBody(request, maxBytes);
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "0.0.0.0";
}

export function getCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("Cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** True when a state-changing browser request comes from our own origin (or a non-browser client without Origin). */
export function sameOrigin(request: Request, origin: string): boolean {
  const o = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if (o && o !== "null") return o === origin;
  // Privacy settings can make browsers send "Origin: null"; Fetch Metadata still tells us the source.
  if (site) return site === "same-origin" || (site === "none" && !o);
  return !o;
}
