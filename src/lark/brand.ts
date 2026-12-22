import type { Brand } from "./types";

export interface BrandHosts {
  /** Open Platform / API host. */
  open: string;
  /** Accounts host (OAuth, device flows, token endpoint). */
  accounts: string;
  /** Web host used as a fallback for document links. */
  web: string;
  label: string;
}

export const BRANDS: Record<Brand, BrandHosts> = {
  lark: {
    open: "https://open.larksuite.com",
    accounts: "https://accounts.larksuite.com",
    web: "https://www.larksuite.com",
    label: "Lark (larksuite.com)",
  },
  feishu: {
    open: "https://open.feishu.cn",
    accounts: "https://accounts.feishu.cn",
    web: "https://www.feishu.cn",
    label: "Feishu (feishu.cn)",
  },
};

export function parseBrand(value: unknown, fallback: Brand = "lark"): Brand {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "lark" || v === "larksuite") return "lark";
  if (v === "feishu") return "feishu";
  return fallback;
}
