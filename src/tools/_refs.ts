import type { LarkApi } from "../lark/types";
import { ToolInputError } from "./_shared";

export type DocType = "docx" | "doc" | "wiki" | "sheet" | "bitable" | "file" | "folder" | "mindnote" | "slides";

export interface DocRef {
  type: DocType;
  token: string;
  /** Query parameters from the URL (e.g. `sheet`, `table`, `view`). */
  params: Record<string, string>;
}

const PATH_TYPES: Array<[RegExp, DocType]> = [
  [/^\/docx\/([A-Za-z0-9_-]+)/, "docx"],
  [/^\/docs\/([A-Za-z0-9_-]+)/, "doc"],
  [/^\/doc\/([A-Za-z0-9_-]+)/, "doc"],
  [/^\/wiki\/([A-Za-z0-9_-]+)/, "wiki"],
  [/^\/sheets\/([A-Za-z0-9_-]+)/, "sheet"],
  [/^\/base\/([A-Za-z0-9_-]+)/, "bitable"],
  [/^\/file\/([A-Za-z0-9_-]+)/, "file"],
  [/^\/drive\/folder\/([A-Za-z0-9_-]+)/, "folder"],
  [/^\/mindnotes\/([A-Za-z0-9_-]+)/, "mindnote"],
  [/^\/slides\/([A-Za-z0-9_-]+)/, "slides"],
];

const TYPE_PREFIX = /^(docx|doc|wiki|sheet|bitable|file|folder|mindnote|slides):([A-Za-z0-9_-]+)$/;

/**
 * Parses a Lark/Feishu document reference: a web URL (`https://x.larksuite.com/docx/<token>`,
 * `/wiki/`, `/sheets/`, `/base/`, `/file/`, `/drive/folder/`, `/mindnotes/`, `/slides/`), a typed id
 * (`docx:<token>`), or a bare token (typed as `fallback`, default `docx`).
 */
export function parseDocRef(input: string, fallback: DocType = "docx"): DocRef {
  const raw = String(input ?? "").trim();
  if (!raw) throw new ToolInputError("Document reference is empty");
  const typed = TYPE_PREFIX.exec(raw);
  if (typed) return { type: typed[1] as DocType, token: typed[2]!, params: {} };
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ToolInputError(`Not a valid URL: ${raw}`);
    }
    const params = Object.fromEntries(url.searchParams.entries());
    for (const [re, type] of PATH_TYPES) {
      const m = re.exec(url.pathname);
      if (m) return { type, token: m[1]!, params };
    }
    throw new ToolInputError(`Unrecognised Lark document URL: ${raw}`);
  }
  if (!/^[A-Za-z0-9_-]{6,}$/.test(raw)) throw new ToolInputError(`Not a Lark document token or URL: ${raw}`);
  return { type: fallback, token: raw, params: {} };
}

export interface WikiNode {
  space_id: string;
  node_token: string;
  obj_token: string;
  obj_type: string;
  title?: string;
  parent_node_token?: string;
  has_child?: boolean;
  url?: string;
}

/** Resolves a wiki node token to the underlying object (docx, sheet, bitable, ...). */
export async function resolveWikiNode(lark: LarkApi, nodeToken: string): Promise<WikiNode> {
  const nodeByToken = await lark.request<{ node?: WikiNode } | WikiNode>({
    method: "GET",
    path: "/open-apis/wiki/v2/spaces/node_by_token",
    query: { token: nodeToken },
  }).catch(() => undefined);
  if (nodeByToken) {
    const data = nodeByToken.data as { node?: WikiNode } | WikiNode;
    const node = ("node" in data && data.node) ? data.node : data as WikiNode;
    if (node?.node_token || node?.obj_token || node?.space_id) return node;
  }
  const res = await lark.request<{ node: WikiNode }>({
    method: "GET",
    path: "/open-apis/wiki/v2/spaces/get_node",
    query: { token: nodeToken, obj_type: "wiki" },
  });
  return res.data.node;
}

/** Builds a web URL for a document when Lark does not return one. */
export function docUrl(lark: LarkApi, type: DocType, token: string): string {
  const path: Record<DocType, string> = {
    docx: "docx",
    doc: "docs",
    wiki: "wiki",
    sheet: "sheets",
    bitable: "base",
    file: "file",
    folder: "drive/folder",
    mindnote: "mindnotes",
    slides: "slides",
  };
  return `${lark.webBase}/${path[type]}/${token}`;
}
