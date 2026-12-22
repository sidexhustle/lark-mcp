import { describe, expect, it } from "vitest";
import { contactTools } from "../../src/tools/contact";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_contact_search", () => {
  it("searches and shapes compact users", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/contact/v3/users/search", () => ({
      items: [{ id: "ou_1", localized_name: "Alice", department: "Sales", mail_address: "alice@example.com", meta_data: { mail_address: "alice@example.com" } }],
      has_more: true,
      page_token: "pt_1",
    }));
    const tool = contactTools.find((t) => t.name === "lark_contact_search")!;
    const res = await tool.handler({ query: "Alice", limit: 5 }, lark.ctx());
    expect(lark.calls[0]).toMatchObject({ method: "POST", identity: "user", query: { page_size: 5 } });
    expect(res.structuredContent).toEqual({
      users: [{ open_id: "ou_1", name: "Alice", email: "alice@example.com", department_names: ["Sales"], departments: ["Sales"] }],
      has_more: true,
      page_token: "pt_1",
    });
  });

  it("validates empty query", async () => {
    const tool = contactTools.find((t) => t.name === "lark_contact_search")!;
    await expect(tool.handler({ query: " " }, new FakeLark().ctx())).rejects.toThrow("query is required");
  });
});

describe("lark_contact_get_user", () => {
  it("infers open_id and uses basic_batch", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/contact/v3/users/basic_batch", () => ({
      users: [{ open_id: "ou_1", name: "Alice", en_name: "Alice", email: "alice@example.com", job_title: "Engineer" }],
    }));
    const tool = contactTools.find((t) => t.name === "lark_contact_get_user")!;
    const res = await tool.handler({ user_id: "ou_1" }, lark.ctx());
    expect(lark.calls[0]).toMatchObject({
      method: "POST",
      path: "/open-apis/contact/v3/users/basic_batch",
      query: { user_id_type: "open_id" },
      body: { user_ids: ["ou_1"] },
      identity: "user",
    });
    expect(res.structuredContent).toMatchObject({ open_id: "ou_1", name: "Alice", job_title: "Engineer" });
  });

  it("propagates LarkError", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/contact/v3/users/basic_batch", () => {
      throw larkError(99991672, "permission denied", ["contact:user.basic_profile:readonly"]);
    });
    const tool = contactTools.find((t) => t.name === "lark_contact_get_user")!;
    await expect(tool.handler({ user_id: "ou_1" }, lark.ctx())).rejects.toMatchObject({ code: 99991672 });
  });
});
