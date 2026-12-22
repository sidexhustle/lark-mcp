import { describe, expect, it } from "vitest";
import { esc } from "../../src/web/html";
import { setupPage, loginPage, dashboardPage, consentPage, errorPage } from "../../src/web/views";
import type { ConnectionView } from "../../src/lark/connection";

const connection: ConnectionView = {
  status: "disconnected",
  brand: "lark",
  brandLabel: "Lark",
  scopeCount: 0,
  canSendAsUser: false,
};

describe("web escaping", () => {
  it("escapes every HTML special character", () => {
    expect(esc(`<script>"x"&'y'`)).toBe("&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;");
    expect(esc("`")).toBe("&#96;");
  });

  it("escapes names, URLs, hosts, notices and errors", () => {
    const name = `<img src=x onerror="bad">&'`;
    const redirect = `https://evil.example/<x>"`;
    const consent = consentPage({
      clientName: name,
      clientId: `<script>id`,
      clientKind: "cimd",
      clientHost: `example.com/<x>`,
      redirectUri: redirect,
      redirectHost: `evil.example/<x>`,
      requestToken: `a<&"`,
      csrf: `x<&"`,
      needsPassword: true,
      writeRequested: true,
      error: `<script>alert(1)</script>`,
    });
    expect(consent).not.toContain("<script>");
    expect(consent).toContain("&lt;img");
    expect(consent).toContain("&lt;script&gt;");
    expect(consent).toContain("evil.example/&lt;x&gt;");

    const dashboard = dashboardPage({
      origin: "https://example.com",
      mcpUrl: `https://example.com/mcp?<x>"`,
      csrf: `<x>&"`,
      connection: { ...connection, status: "connected", user: { name, email: `<x@example.com>`, avatarUrl: `javascript:alert(1)` }, lastError: `<script>bad</script>` },
      flow: null,
      clients: [{ clientId: `<id>`, name, kind: "dcr", host: `host/<x>`, scopes: ["lark.read"], createdAt: 1 }],
      addScopes: [`<scope>`],
      notice: { kind: "error", text: `<script>notice</script>` },
    });
    expect(dashboard).not.toContain("<script>");
    expect(dashboard).toContain("&lt;img");
    expect(dashboard).toContain("&lt;x@example.com&gt;");
  });
});

describe("web forms and pages", () => {
  it("renders setup, login and password field names", () => {
    expect(setupPage({ tokenConfigured: true })).toContain('name="setup_token"');
    expect(setupPage({ tokenConfigured: true })).toContain('name="password"');
    expect(setupPage({ tokenConfigured: true })).toContain('name="confirm"');
    expect(setupPage({ tokenConfigured: false })).toContain("SETUP_TOKEN");
    expect(loginPage({ next: "/oauth" })).toContain('name="password"');
    expect(loginPage({ next: "/oauth" })).toContain('name="next"');
    expect(loginPage({ next: "/oauth" })).not.toContain('name="username"');
  });

  it("includes CSRF where required", () => {
    const page = dashboardPage({ origin: "https://example.com", mcpUrl: "https://example.com/mcp", csrf: "csrf-secret", connection, flow: null, clients: [], addScopes: [] });
    expect(page).toMatch(/name="csrf" value="csrf-secret"/);
    expect(page).toContain('action="/logout"');
    expect(page).toContain('action="/password"');
  });

  it("renders consent variants", () => {
    const base = { clientName: "Test", clientId: "id", redirectUri: "https://client.example/cb", redirectHost: "client.example", requestToken: "req" };
    const readOnly = consentPage({ ...base, clientKind: "dcr", needsPassword: false, writeRequested: false });
    expect(readOnly).toContain("read-only access");
    expect(readOnly).not.toContain('name="password"');
    expect(readOnly).toContain('value="approve"');
    expect(readOnly).toContain('value="deny"');

    const write = consentPage({ ...base, clientKind: "cimd", clientHost: "client.example", needsPassword: true, writeRequested: true, csrf: "csrf" });
    expect(write).toContain("verified client domain");
    expect(write).toContain('name="allow_write"');
    expect(write).toContain('name="password"');
    expect(write).toContain('name="csrf"');
    // Browsers only submit controls inside the <form>: the write opt-in must be part of it.
    const formHtml = write.slice(write.indexOf("<form"), write.indexOf("</form>"));
    for (const field of ['name="allow_write"', 'name="password"', 'name="csrf"', 'name="request"']) expect(formHtml).toContain(field);
    expect(formHtml).toMatch(/value="deny"[^>]*formnovalidate/);
  });

  it("renders dashboard states and client setup", () => {
    expect(dashboardPage({ origin: "https://example.com", mcpUrl: "https://example.com/mcp", csrf: "c", connection, flow: null, clients: [], addScopes: [] })).toContain("Not connected");
    expect(dashboardPage({ origin: "https://example.com", mcpUrl: "https://example.com/mcp", csrf: "c", connection: { ...connection, status: "app_only" }, flow: null, clients: [], addScopes: [] })).toContain("App created");
  });

  it("renders error pages", () => {
    expect(errorPage("<title>", "<message>")).toContain("&lt;title&gt;");
  });
});
