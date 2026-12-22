import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only key material; production values are Worker secrets.
            MASTER_KEY: "dGVzdC1tYXN0ZXIta2V5LWZvci1sYXJrLW1jcC10ZXN0cy0wMQ",
            SETUP_TOKEN: "test-setup-token-0123456789abcdef",
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // Several integration tests hash passwords repeatedly; allow for CPU contention in parallel runs.
    testTimeout: 30_000,
  },
});
