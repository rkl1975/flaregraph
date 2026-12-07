import fs from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = fs.existsSync(migrationsPath) ? await readD1Migrations(migrationsPath) : [];

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BOOTSTRAP_ADMIN_TOKEN: "test-bootstrap-token-32-bytes-minimum!!",
            API_KEY_PEPPER: "test-api-key-pepper-32-bytes-minimum!!",
            CONFIRM_TOKEN_SECRET: "test-confirm-secret-32-bytes-minimum!!",
            CF_ACCESS_ENABLED: "false",
            FEATURE_INGEST_QUEUE: "false",
          },
        },
      }),
    ],
    test: {
      testTimeout: 15_000,
      hookTimeout: 15_000,
    },
  };
});
