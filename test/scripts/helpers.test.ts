import { describe, expect, it } from "vitest";
import { pkceChallenge, parseConsentRequest, randomSecret } from "../../scripts/lib/oauth.mjs";
import { replaceJsoncDatabaseId } from "../../scripts/lib/wrangler-config.mjs";

describe("OAuth script helpers", () => {
  it("computes the RFC 7636 challenge", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("parses consent request regardless of input attribute order", () => {
    expect(parseConsentRequest(`<form><input value="a&amp;b" type="hidden" name="request"></form>`)).toBe("a&b");
  });

  it("creates URL-safe secrets", () => {
    const secret = randomSecret(32);
    expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("Wrangler JSONC helper", () => {
  it("replaces an existing database_id minimally", () => {
    const input = `{\n  // keep this\n  "d1_databases": [{ "binding": "DB", "database_id": "old", "database_name": "lark-mcp" }]\n}\n`;
    const output = replaceJsoncDatabaseId(input, "new-id");
    expect(output).toContain('"database_id": "new-id"');
    expect(output).toContain("// keep this");
  });
});
