import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogTools } from "../../src/tools/catalog";
import { FakeLark } from "../helpers/fake-lark";

// Catalog fixtures in the generated TSV format (see scripts/build-catalog.mjs).
const apisTsv = [
  ["calendar.v4.event.create", "POST", "/open-apis/calendar/v4/calendars/:calendar_id/events", "user", "Create a calendar event"],
  ["im.v1.message.create", "POST", "/open-apis/im/v1/messages", "bot", "Send message - Send a message to a user or group chat"],
  ["im.v1.message.list", "GET", "/open-apis/im/v1/messages", "bot,user", "List messages in a chat"],
].map((r) => r.join("\t")).join("\n") + "\n";
const docsTsv = [
  ["Create calendar event", "server-docs/calendar-v4/event/create"],
  ["Send messages", "server-docs/im-v1/message/create"],
].map((r) => r.join("\t")).join("\n") + "\n";

const apiFixture = {
  "im.v1.message.create": {
    name: "im.v1.message.create",
    method: "POST",
    path: "/open-apis/im/v1/messages",
    description: "Send a message to a user or group chat",
    identities: ["bot"],
    query: {
      type: "object",
      properties: {
        receive_id_type: { type: "string", enum: ["open_id", "chat_id"], description: "Recipient ID type" },
      },
      required: ["receive_id_type"],
    },
    body: {
      type: "object",
      properties: {
        receive_id: { type: "string", description: "Recipient ID" },
        msg_type: { type: "string", enum: ["text"], default: "text" },
        content: { type: "string", description: "JSON-serialized message content" },
      },
      required: ["receive_id", "msg_type", "content"],
    },
  },
};

function tools() {
  return {
    search: catalogTools.find((tool) => tool.name === "lark_api_search")!,
    describe: catalogTools.find((tool) => tool.name === "lark_api_describe")!,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("lark_api_search", () => {
  it("ranks name and path matches above description matches and applies limits", async () => {
    const lark = new FakeLark();
    const ctx = lark.ctx({ "/catalog/apis.tsv": apisTsv, "/catalog/docs.tsv": docsTsv });
    const res = await tools().search.handler({ query: "im/v1/messages", limit: 2 }, ctx);
    const data = res.structuredContent as any;
    expect(data.apis[0].name).toBe("im.v1.message.create");
    expect(data.apis.length).toBe(2);
  });

  it("ranks a title match above incidental matches and returns doc pages", async () => {
    const ctx = new FakeLark().ctx({ "/catalog/apis.tsv": apisTsv, "/catalog/docs.tsv": docsTsv });
    const data = (await tools().search.handler({ query: "send message" }, ctx)).structuredContent as any;
    expect(data.apis[0]).toEqual({ name: "im.v1.message.create", method: "POST", path: "/open-apis/im/v1/messages", identities: ["bot"], description: "Send message - Send a message to a user or group chat" });
    expect(data.docs[0]).toEqual({ title: "Send messages", url: "https://open.larksuite.com/document/server-docs/im-v1/message/create" });
  });

  it("defaults and caps limits", async () => {
    const lark = new FakeLark();
    const ctx = lark.ctx({ "/catalog/apis.tsv": apisTsv });
    const res = await tools().search.handler({ query: "message", limit: 99, include_docs: false }, ctx);
    const data = res.structuredContent as any;
    expect(data.apis.length).toBeLessThanOrEqual(30);
  });
});
describe("lark_api_describe", () => {
  it("returns schemas and a ready-to-adapt call example", async () => {
    const lark = new FakeLark();
    const ctx = lark.ctx({
      "/catalog/apis.tsv": apisTsv,
      "/catalog/api/im.v1.message.create.json": apiFixture["im.v1.message.create"],
    });
    const res = await tools().describe.handler({ name: "im.v1.message.create" }, ctx);
    expect(res.structuredContent).toMatchObject({
      name: "im.v1.message.create",
      method: "POST",
      path: "/open-apis/im/v1/messages",
      identities: ["bot"],
      query: apiFixture["im.v1.message.create"].query,
      body: apiFixture["im.v1.message.create"].body,
      call_example: {
        method: "POST",
        path: "/open-apis/im/v1/messages",
        query: { receive_id_type: "open_id" },
        body: { receive_id: "<string>", msg_type: "text", content: "<string>" },
      },
    });
  });

  it("throws an actionable error for an unknown name", async () => {
    const lark = new FakeLark();
    const ctx = lark.ctx({ "/catalog/apis.tsv": apisTsv });
    await expect(tools().describe.handler({ name: "im.v1.unknown" }, ctx)).rejects.toThrow(
      "Unknown API name",
    );
  });

  it("rejects names that are not catalog identifiers", async () => {
    const ctx = new FakeLark().ctx({ "/catalog/apis.tsv": apisTsv });
    await expect(tools().describe.handler({ name: "../../secret" }, ctx)).rejects.toThrow("Invalid API name");
  });

  it("rejects non-allowed doc URLs", async () => {
    const lark = new FakeLark();
    const ctx = lark.ctx();
    for (const url of [
      "http://open.larksuite.com/document/test",
      "https://open.larksuite.com.evil.com/document/test",
      "https://example.com/document/test",
      "https://open.larksuite.com:8443/document/test",
      "https://open.larksuite.com/document.test",
    ]) {
      await expect(tools().describe.handler({ doc_url: url }, ctx)).rejects.toThrow("doc_url");
    }
  });

  it("fetches an allowed document with manual redirects and appends .md", async () => {
    const lark = new FakeLark();
    const ctx = lark.ctx();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("# Message\nSend a message.", { status: 200 }),
    );
    const res = await tools().describe.handler(
      { doc_url: "https://open.larksuite.com/document/server-docs/im-v1/message/create" },
      ctx,
    );
    expect(fetchSpy).toHaveBeenCalledOnce();
    const fetchCall = fetchSpy.mock.calls[0]!;
    expect(fetchCall[0]).toBe(
      "https://open.larksuite.com/document/server-docs/im-v1/message/create.md",
    );
    expect((fetchCall[1] as RequestInit).redirect).toBe("manual");
    expect(res.structuredContent).toMatchObject({
      url: "https://open.larksuite.com/document/server-docs/im-v1/message/create.md",
      markdown: "# Message\nSend a message.",
    });
  });
});
