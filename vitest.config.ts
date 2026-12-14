import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Audited pure-TypeScript unit suites with zero `cloudflare:*` or Miniflare dependencies.
// Any new `*.unit.test.ts` file is automatically routed to the fast Node `unit` project
// and excluded from the Miniflare `workers` project below so no test runs twice.
const PURE_NODE_UNIT_TESTS = [
  "tests/**/*.unit.test.ts",
  "tests/ai/ai-providers.test.ts",
  "tests/config/config-env.test.ts",
  "tests/db/db-batch.test.ts",
  "tests/security/ingest-hygiene.test.ts",
  "tests/tooling/architecture-layers.test.ts",
];

function resolveMaxWorkers(): number | undefined {
  const explicit = process.env.VITEST_MAX_WORKERS;
  if (explicit) {
    const parsed = Number.parseInt(explicit, 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }

  const parallelRaw = process.env.FACTORY_PARALLELISM;
  if (parallelRaw) {
    const parallel = Math.max(1, Number.parseInt(parallelRaw, 10) || 1);
    const cpus = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
    const ramCap = Math.max(1, Math.floor(os.totalmem() / (4 * 1024 ** 3) / parallel));
    return Math.max(1, Math.min(Math.floor(cpus / parallel), ramCap));
  }

  return undefined;
}

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = fs.existsSync(migrationsPath) ? await readD1Migrations(migrationsPath) : [];
  const maxWorkers = resolveMaxWorkers();

  return {
    test: {
      ...(maxWorkers !== undefined ? { maxWorkers } : {}),
      testTimeout: 15_000,
      hookTimeout: 30_000,
      projects: [
        {
          test: {
            name: "unit",
            environment: "node",
            include: PURE_NODE_UNIT_TESTS,
          },
        },
        {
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
                  // Override wrangler.jsonc's production queue flag so add_memory / episode
                  // routes dispatch AddEpisodeWorkflow synchronously and deterministically in
                  // tests; queue-specific suites opt back into FEATURE_INGEST_QUEUE: "true".
                  FEATURE_INGEST_QUEUE: "false",
                },
              },
            }),
          ],
          test: {
            name: "workers",
            include: ["tests/**/*.test.ts"],
            exclude: PURE_NODE_UNIT_TESTS,
            testTimeout: 15_000,
            hookTimeout: 30_000,
          },
        },
      ],
    },
  };
});
