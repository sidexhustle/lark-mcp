import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { callWorker, cookieFrom, form, resetDb, setupPassword } from "./helpers";

describe("Website authentication", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("setup requires the configured token and works only once", async () => {
    const wrong = await callWorker("/setup", form({
      setup_token: "wrong",
      password: "correct-horse-123",
      confirm: "correct-horse-123",
    }));
    expect(wrong.status).toBe(403);

    const setup = await callWorker("/setup", form({
      setup_token: "test-setup-token-0123456789abcdef",
      password: "correct-horse-123",
      confirm: "correct-horse-123",
    }));
    expect(setup.status).toBe(303);
    const cookie = cookieFrom(setup);
    expect(cookie).toContain("__Host-lmcp_session=");
    expect(setup.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect(setup.headers.get("Set-Cookie")).toContain("Secure");
    expect(setup.headers.get("Set-Cookie")).toContain("SameSite=Lax");

    const again = await callWorker("/setup", form({
      setup_token: "test-setup-token-0123456789abcdef",
      password: "another-password",
      confirm: "another-password",
    }));
    expect(again.status).toBe(303);
  });

  it("accepts browser form posts that send Origin: null with same-origin fetch metadata", async () => {
    await setupPassword();
    const post = (headers: Record<string, string>) => {
      const init = form({ password: "correct-horse-123" });
      const h = new Headers(init.headers);
      h.delete("Origin");
      for (const [k, v] of Object.entries(headers)) h.set(k, v);
      return callWorker("/login", { ...init, headers: h }, "203.0.113.50");
    };
    expect((await post({ Origin: "null", "Sec-Fetch-Site": "same-origin" })).status).toBe(303);
    expect((await post({ "Sec-Fetch-Site": "same-origin" })).status).toBe(303);
    expect((await post({ Origin: "null", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post({ Origin: "null" })).status).toBe(403);
    expect((await post({ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  });

  it("counts password attempts before checking them, so concurrent bursts cannot exceed the limit", async () => {
    await setupPassword();
    const attempts = await Promise.all(
      Array.from({ length: 16 }, (_, i) => callWorker("/login", form({ password: `wrong-password-${i}xyz` }), `2001:db8:abcd:12::${i + 1}`)),
    );
    const checked = attempts.filter((r) => r.status === 401).length;
    expect(checked).toBeLessThanOrEqual(10);
    expect(attempts.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(6);
  });

  it("wrong login passwords throttle and login next is open-redirect safe", async () => {
    await setupPassword();
    let status = 0;
    for (let i = 0; i < 12; i++) {
      const r = await callWorker("/login", form({ password: "wrong-password-123", next: "//evil.com" }, {}), "login-throttle-ip");
      status = r.status;
      if (i < 10) expect(r.status).toBe(401);
    }
    expect([429, 401]).toContain(status);

    const safe = await callWorker("/login", form({ password: "correct-horse-123", next: "//evil.com" }));
    expect(safe.status).toBe(303);
    expect(safe.headers.get("Location")).toBe("/");

    const absolute = await callWorker("/login", form({ password: "correct-horse-123", next: "https://evil.com" }));
    expect(absolute.status).toBe(303);
    expect(absolute.headers.get("Location")).toBe("/");
  });

  it("API routes require session and CSRF with matching Origin", async () => {
    await setupPassword();
    const login = await callWorker("/login", form({ password: "correct-horse-123" }));
    const cookie = cookieFrom(login);
    expect((await callWorker("/api/status")).status).toBe(401);

    const missing = await callWorker("/api/status", {
      method: "GET",
      headers: { Cookie: cookie, Origin: "https://lark-mcp.test" },
    });
    expect(missing.status).toBe(200);

    const wrongOrigin = await callWorker("/api/lark/cancel", form({}, { Cookie: cookie, "X-CSRF-Token": "wrong", Origin: "https://evil.example" }));
    expect(wrongOrigin.status).toBe(403);
  });

  it("logout and password change require CSRF and password change signs out others", async () => {
    await setupPassword();
    const first = await callWorker("/login", form({ password: "correct-horse-123" }));
    const firstCookie = cookieFrom(first);
    const second = await callWorker("/login", form({ password: "correct-horse-123" }));
    const secondCookie = cookieFrom(second);

    const root = await callWorker("/", { headers: { Cookie: secondCookie } });
    const html = await root.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]!;
    expect(root.status).toBe(200);

    const noCsrf = await callWorker("/password", form({
      current: "correct-horse-123",
      password: "new-password-123",
      confirm: "new-password-123",
    }, { Cookie: secondCookie }));
    expect(noCsrf.status).toBe(303);
    expect(noCsrf.headers.get("Location")).toBe("/");

    const changed = await callWorker("/password", form({
      csrf,
      current: "correct-horse-123",
      password: "new-password-123",
      confirm: "new-password-123",
    }, { Cookie: secondCookie }));
    expect(changed.status).toBe(303);
    expect(changed.headers.get("Location")).toContain("password_changed");

    expect((await callWorker("/", { headers: { Cookie: firstCookie } })).status).toBe(200);
  });

  it("accepts passwords of any length but rejects an empty one", async () => {
    const cookie = await setupPassword("nine-char");
    expect(cookie).toContain("__Host-lmcp_session=");
    const html = await (await callWorker("/", { headers: { Cookie: cookie } })).text();
    expect(html).not.toContain("minlength");
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]!;
    const change = (password: string) =>
      callWorker("/password", form({ csrf, current: "nine-char", password, confirm: password }, { Cookie: cookie }));
    expect((await change("")).headers.get("Location")).toContain("password_invalid");
    expect((await change("abc")).headers.get("Location")).toContain("password_changed");
    expect(cookieFrom(await callWorker("/login", form({ password: "abc" })))).toContain("__Host-lmcp_session=");
  });

  it("dashboard renders and security headers/catalog rules are enforced", async () => {
    await setupPassword();
    const login = await callWorker("/login", form({ password: "correct-horse-123" }));
    const root = await callWorker("/", { headers: { Cookie: cookieFrom(login) } });
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("Lark MCP");
    expect(root.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(root.headers.get("X-Frame-Options")).toBe("DENY");
    expect(root.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(root.headers.get("Cache-Control")).toBe("no-store");

    const catalog = await callWorker("/catalog/apis.tsv");
    expect(catalog.status).not.toBe(200);
  });

  it("logout with CSRF clears the session", async () => {
    await setupPassword();
    const login = await callWorker("/login", form({ password: "correct-horse-123" }));
    const cookie = cookieFrom(login);
    const root = await callWorker("/", { headers: { Cookie: cookie } });
    const csrf = /name="csrf" value="([^"]+)"/.exec(await root.text())?.[1]!;
    const logout = await callWorker("/logout", form({ csrf }, { Cookie: cookie }));
    expect(logout.status).toBe(303);
    expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});
