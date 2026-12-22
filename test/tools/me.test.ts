import { describe, expect, it } from "vitest";
import { meTools } from "../../src/tools/me";
import { FakeLark } from "../helpers/fake-lark";

describe("lark_me", () => {
  it("returns the connected profile", async () => {
    const lark = new FakeLark();
    const tool = meTools.find((t) => t.name === "lark_me")!;
    const res = await tool.handler({}, lark.ctx());
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ open_id: "ou_me", name: "Test User", email: "me@example.com", tenant_key: "t_1", brand: "lark" });
    expect(lark.calls).toHaveLength(0);
  });
});
