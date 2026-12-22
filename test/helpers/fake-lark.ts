import type { LarkApi, LarkRequest, LarkResponse, LarkUserProfile, PageResult, PaginateOptions } from "../../src/lark/types";
import { LarkError } from "../../src/lark/types";
import type { AssetReader, ToolContext } from "../../src/mcp/types";

export interface RecordedCall extends LarkRequest {}

type Handler = (req: LarkRequest) => unknown | Promise<unknown>;

/**
 * In-memory LarkApi for tool unit tests.
 *
 *   const lark = new FakeLark().on("POST", "/open-apis/im/v1/messages", (req) => ({ message_id: "om_1" }));
 *   const res = await tool.handler(args, lark.ctx());
 *   expect(lark.calls[0].body).toEqual(...);
 *
 * A handler returns the `data` payload; throw a LarkError (see `larkError`) to simulate API failures.
 * Unmatched requests throw, so tests fail loudly on unexpected calls.
 */
export class FakeLark implements LarkApi {
  readonly brand = "lark" as const;
  readonly openBase = "https://open.larksuite.com";
  readonly webBase = "https://www.larksuite.com";
  readonly calls: RecordedCall[] = [];
  private readonly routes: Array<{ method: string; path: string | RegExp; handler: Handler }> = [];
  profile: LarkUserProfile = { openId: "ou_me", name: "Test User", email: "me@example.com", tenantKey: "t_1" };

  on(method: string, path: string | RegExp, handler: Handler): this {
    this.routes.push({ method, path, handler });
    return this;
  }

  async request<T = any>(req: LarkRequest): Promise<LarkResponse<T>> {
    this.calls.push(structuredClone(req));
    const route = this.routes.find(
      (r) => r.method === req.method && (typeof r.path === "string" ? r.path === req.path : r.path.test(req.path)),
    );
    if (!route) throw new Error(`FakeLark: unexpected ${req.method} ${req.path}`);
    const data = await route.handler(req);
    return { code: 0, msg: "success", data: data as T };
  }

  async paginate<T = any>(req: LarkRequest, opts: PaginateOptions = {}): Promise<PageResult<T>> {
    const itemsKey = opts.itemsKey ?? "items";
    const maxPages = opts.maxPages ?? 5;
    const items: T[] = [];
    let pageToken = opts.pageToken;
    for (let page = 0; page < maxPages; page++) {
      const query = { ...(req.query ?? {}), ...(opts.pageSize ? { page_size: opts.pageSize } : {}), ...(pageToken ? { page_token: pageToken } : {}) };
      const res = await this.request<any>({ ...req, query });
      items.push(...((res.data?.[itemsKey] as T[]) ?? []));
      pageToken = res.data?.page_token ?? res.data?.next_page_token;
      const hasMore = Boolean(res.data?.has_more) && Boolean(pageToken);
      if (!hasMore || (opts.maxItems && items.length >= opts.maxItems)) {
        return { items: opts.maxItems ? items.slice(0, opts.maxItems) : items, hasMore, pageToken: hasMore ? pageToken : undefined };
      }
    }
    return { items, hasMore: true, pageToken };
  }

  async me(): Promise<LarkUserProfile> {
    return this.profile;
  }

  ctx(assets?: Record<string, unknown>): ToolContext {
    const reader: AssetReader = {
      async fetch(path: string) {
        if (assets && path in assets) {
          const value = assets[path];
          return typeof value === "string"
            ? new Response(value, { headers: { "content-type": "text/plain; charset=utf-8" } })
            : new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    };
    return { lark: this, origin: "https://lark-mcp.test", assets: reader };
  }
}

/** Convenience for simulating Lark API failures inside FakeLark handlers. */
export function larkError(code: number, msg: string, missingScopes: string[] = []): LarkError {
  return new LarkError(`Lark API error ${code}: ${msg}`, { code, httpStatus: 400, missingScopes });
}
