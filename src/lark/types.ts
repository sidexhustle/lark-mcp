/** Lark brand: Lark international (larksuite.com) or Feishu (feishu.cn). */
export type Brand = "lark" | "feishu";

/** Identity used for an Open API call: the connected user (user_access_token) or the app bot (tenant_access_token). */
export type Identity = "user" | "bot";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type QueryValue = string | number | boolean | null | undefined | Array<string | number | boolean>;

export interface LarkRequest {
  method: HttpMethod;
  /** Open API path, must start with `/open-apis/`, e.g. `/open-apis/im/v1/messages`. Path params must already be URL-encoded (use `encodeURIComponent`). */
  path: string;
  query?: Record<string, QueryValue>;
  /** JSON request body. */
  body?: unknown;
  /** Defaults to `user`. */
  identity?: Identity;
}

/** Standard Lark Open API envelope (`code` is always 0 here; non-zero codes throw {@link LarkError}). */
export interface LarkResponse<T = any> {
  code: number;
  msg: string;
  data: T;
  logId?: string;
}

export interface PaginateOptions {
  /** Key of the array inside `data` holding page items. Default `items`. */
  itemsKey?: string;
  /** Page size sent as `page_size` (query for GET, also query for POST unless `pageSizeInBody`). */
  pageSize?: number;
  /** Stop after this many pages (default 5, hard cap 20). */
  maxPages?: number;
  /** Stop once this many items were collected. */
  maxItems?: number;
  /** Start from this page token. */
  pageToken?: string;
}

export interface PageResult<T> {
  items: T[];
  hasMore: boolean;
  /** Token to continue from when `hasMore` is true. */
  pageToken?: string;
}

/** Profile of the connected Lark user, cached from the authorization step. */
export interface LarkUserProfile {
  openId: string;
  name: string;
  email?: string;
  avatarUrl?: string;
  tenantKey?: string;
}

/**
 * Lark Open API client bound to the owner's connection. Tools only use this interface,
 * never raw tokens. Implementations handle token refresh, retries and error mapping.
 */
export interface LarkApi {
  readonly brand: Brand;
  /** e.g. `https://open.larksuite.com` */
  readonly openBase: string;
  /** Web host used for building document/user links, e.g. `https://www.larksuite.com`. */
  readonly webBase: string;
  /** Performs a JSON Open API call. Throws {@link LarkError} for HTTP errors and non-zero `code`. */
  request<T = any>(req: LarkRequest): Promise<LarkResponse<T>>;
  /** Follows `has_more` / `page_token` pagination and concatenates `data[itemsKey]`. */
  paginate<T = any>(req: LarkRequest, opts?: PaginateOptions): Promise<PageResult<T>>;
  /** The connected user. */
  me(): Promise<LarkUserProfile>;
}

/** Error returned by Lark (non-zero `code`) or by the transport. */
export class LarkError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly logId?: string;
  /** Scopes Lark reported as missing (from `permission_violations`). */
  readonly missingScopes: string[];
  /** Extra guidance for the model/user (e.g. how to grant a missing permission). */
  hint?: string;

  constructor(
    message: string,
    opts: { code?: number; httpStatus?: number; logId?: string; missingScopes?: string[]; hint?: string } = {},
  ) {
    super(message);
    this.name = "LarkError";
    this.code = opts.code ?? -1;
    this.httpStatus = opts.httpStatus ?? 0;
    this.logId = opts.logId;
    this.missingScopes = opts.missingScopes ?? [];
    this.hint = opts.hint;
  }
}

/** Thrown when Lark is not connected or the user must re-authorize on the website. */
export class LarkNotConnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LarkNotConnectedError";
  }
}
