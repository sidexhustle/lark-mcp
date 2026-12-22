import { describe, expect, it } from "vitest";
import { imTools } from "../../src/tools/im";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_im_send_message", () => {
  it("sends text as user", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/im/v1/messages", () => ({
      message_id: "om_1", chat_id: "oc_1", create_time: "1700000000",
    }));
    const tool = imTools.find((t) => t.name === "lark_im_send_message")!;
    const res = await tool.handler({ chat_id: "oc_1", text: "Hello", uuid: "u1" }, lark.ctx());
    expect(lark.calls[0]).toMatchObject({
      method: "POST",
      path: "/open-apis/im/v1/messages",
      query: { receive_id_type: "chat_id" },
      identity: "user",
    });
    expect(lark.calls[0]!.body).toMatchObject({ receive_id: "oc_1", msg_type: "text", uuid: "u1" });
    expect(res.structuredContent).toMatchObject({ message_id: "om_1", chat_id: "oc_1" });
  });

  it("sends markdown and validates no multiple content", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/im/v1/messages", () => ({ message_id: "om_2", chat_id: "oc_1", create_time: "1700000000" }));
    const tool = imTools.find((t) => t.name === "lark_im_send_message")!;
    await tool.handler({ open_id: "ou_1", markdown: "**Hello**" }, lark.ctx());
    expect(lark.calls[0]!.body).toMatchObject({ msg_type: "post", receive_id: "ou_1" });
    expect(String((lark.calls[0]!.body as any).content)).toContain('"tag":"md"');
    await expect(tool.handler({ chat_id: "oc_1", text: "A", markdown: "B" }, lark.ctx())).rejects.toThrow("only one");
  });

  it("uses reply endpoint", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/im/v1/messages/om_parent/reply", () => ({ message_id: "om_reply", chat_id: "oc_1" }));
    const tool = imTools.find((t) => t.name === "lark_im_send_message")!;
    await tool.handler({ chat_id: "oc_1", text: "Reply", reply_to_message_id: "om_parent", reply_in_thread: true, identity: "bot" }, lark.ctx());
    expect(lark.calls[0]).toMatchObject({ identity: "bot", body: { msg_type: "text", reply_in_thread: true } });
  });
});

describe("lark_im_list_messages", () => {
  it("resolves P2P chat and lists history", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/im/v1/chat_p2p/batch_query", () => ({ chats: [{ chat_id: "oc_p2p" }] }))
      .on("GET", "/open-apis/im/v1/messages", () => ({
        items: [{ message_id: "om_1", create_time: "1700000000", sender: { id: "ou_1", sender_type: "user", name: "Alice" }, msg_type: "text", body: { content: "{\"text\":\"hello\"}" } }],
        has_more: true,
        page_token: "pt_1",
      }));
    const tool = imTools.find((t) => t.name === "lark_im_list_messages")!;
    const res = await tool.handler({ user_id: "ou_1", start_time: "2023-11-14T22:13:20Z", order: "asc", limit: 20 }, lark.ctx());
    expect(lark.calls[0]!.body).toEqual({ chatter_ids: ["ou_1"] });
    expect(lark.calls[1]!.query).toMatchObject({ container_id: "oc_p2p", sort_type: "ByCreateTimeAsc", page_size: 20 });
    expect(res.structuredContent).toMatchObject({ has_more: true, page_token: "pt_1" });
  });

  it("rejects bad time range", async () => {
    const tool = imTools.find((t) => t.name === "lark_im_list_messages")!;
    await expect(tool.handler({ chat_id: "oc_1", start_time: "2026-01-02", end_time: "2026-01-01" }, new FakeLark().ctx())).rejects.toThrow("cannot be later");
  });
});

describe("lark_im_search_messages and chats", () => {
  it("searches, fetches details and paginates", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/im/v1/messages/search", () => ({ message_ids: ["om_1"], has_more: true, page_token: "pt_1" }))
      .on("GET", "/open-apis/im/v1/messages/mget", () => ({ items: [{ message_id: "om_1", msg_type: "text", content: "{\"text\":\"incident\"}" }] }));
    const tool = imTools.find((t) => t.name === "lark_im_search_messages")!;
    const res = await tool.handler({ query: "incident", chat_id: "oc_1", limit: 10 }, lark.ctx());
    expect(lark.calls[0]!.body).toEqual({ query: "incident", filter: { chat_ids: ["oc_1"] } });
    expect(lark.calls[1]!.query).toMatchObject({ message_ids: ["om_1"] });
    expect(res.structuredContent).toMatchObject({ has_more: true, page_token: "pt_1" });
  });

  it("uses chat search endpoint and propagates LarkError", async () => {
    const lark = new FakeLark().on("POST", "/open-apis/im/v2/chats/search", () => {
      throw larkError(99991672, "permission denied");
    });
    const tool = imTools.find((t) => t.name === "lark_im_list_chats")!;
    await expect(tool.handler({ query: "team" }, lark.ctx())).rejects.toMatchObject({ code: 99991672 });
  });
});
