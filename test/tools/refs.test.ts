import { describe, expect, it } from "vitest";
import { parseDocRef } from "../../src/tools/_refs";

describe("parseDocRef", () => {
  it("parses web URLs", () => {
    expect(parseDocRef("https://acme.larksuite.com/docx/AbCdEf123456?from=x")).toEqual({ type: "docx", token: "AbCdEf123456", params: { from: "x" } });
    expect(parseDocRef("https://acme.feishu.cn/wiki/Wk123456789")).toMatchObject({ type: "wiki", token: "Wk123456789" });
    expect(parseDocRef("https://acme.larksuite.com/sheets/Sh1234567?sheet=0b12")).toMatchObject({ type: "sheet", params: { sheet: "0b12" } });
    expect(parseDocRef("https://acme.larksuite.com/base/Ba1234567?table=tbl1&view=vew1")).toMatchObject({ type: "bitable", params: { table: "tbl1", view: "vew1" } });
    expect(parseDocRef("https://acme.larksuite.com/drive/folder/Fo1234567")).toMatchObject({ type: "folder", token: "Fo1234567" });
  });
  it("parses typed ids and bare tokens", () => {
    expect(parseDocRef("wiki:Wk123456789")).toMatchObject({ type: "wiki", token: "Wk123456789" });
    expect(parseDocRef("Dx1234567890")).toMatchObject({ type: "docx", token: "Dx1234567890" });
    expect(parseDocRef("Sh1234567890", "sheet")).toMatchObject({ type: "sheet" });
  });
  it("rejects garbage", () => {
    expect(() => parseDocRef("")).toThrow();
    expect(() => parseDocRef("https://example.com/foo")).toThrow(/Unrecognised/);
    expect(() => parseDocRef("../../etc")).toThrow();
  });
});
