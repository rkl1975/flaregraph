# FlareGraph Test Suite

Tests are organized to mirror `src/` domains so editing any source module points directly to its matching test files.

## Domain Mapping (`src/` -> `tests/`)

| Source Path | Primary Test File(s) |
| --- | --- |
| `src/ai/` | `tests/ai/decisions.unit.test.ts`, `tests/ai/embeddings.unit.test.ts`, `tests/ai/extraction.unit.test.ts`, `tests/ai/provider.unit.test.ts`, `tests/ai/ssrf.unit.test.ts` |
| `src/auth/` | `tests/auth/cloudflare-access.unit.test.ts`, `tests/security/auth-matrix-tenants-and-keys.test.ts`, `tests/security/auth-matrix-access-and-headers.test.ts` |
| `src/config/` | `tests/config/env.unit.test.ts` |
| `src/db/` | `tests/db/schema.test.ts`, `tests/db/batch.unit.test.ts`, `tests/db/types.unit.test.ts`, `tests/db/dlq.test.ts`, `tests/db/tenants-and-import.test.ts`, `tests/workflows/add-episode-edges.test.ts` |
| `src/graph/` | `tests/graph/communities.unit.test.ts`, `tests/graph/edge-invalidation.test.ts`, `tests/graph/entity-resolution.test.ts`, `tests/graph/sagas.test.ts`, `tests/graph/text.unit.test.ts`, `tests/graph/triplets.test.ts`, `tests/workflows/add-episode-entities.test.ts`, `tests/workflows/add-episode-edges.test.ts`, `tests/workflows/build-communities.test.ts` |
| `src/index.ts` | `tests/routes/health.test.ts`, `tests/e2e/mcp-rest-core-workflows.test.ts`, `tests/e2e/mcp-rest-destructive-admin.test.ts`, `tests/e2e/mcp-rest-errors-and-sentinel.test.ts`, `tests/e2e/mcp-rest-isolation-and-parsing.test.ts`, `tests/e2e/clear-graph-groups.test.ts`, `tests/tooling/architecture-layers.unit.test.ts` |
| `src/lib/` | `tests/lib/canonical-json.unit.test.ts`, `tests/lib/collections.unit.test.ts`, `tests/lib/crypto.unit.test.ts`, `tests/lib/secret-patterns.unit.test.ts` |
| `src/mcp/` | `tests/mcp/mcp.test.ts`, `tests/e2e/mcp-rest-core-workflows.test.ts`, `tests/e2e/mcp-rest-destructive-admin.test.ts`, `tests/e2e/mcp-rest-errors-and-sentinel.test.ts`, `tests/e2e/mcp-rest-isolation-and-parsing.test.ts` |
| `src/middleware/` | `tests/security/auth-matrix-tenants-and-keys.test.ts`, `tests/security/auth-matrix-access-and-headers.test.ts`, `tests/observability/observability-logging.test.ts` |
| `src/observability/` | `tests/observability/redact-and-logger.unit.test.ts`, `tests/observability/observability-logging.test.ts` |
| `src/routes/` | `tests/routes/health.test.ts`, `tests/routes/destructive-input.test.ts`, `tests/e2e/mcp-rest-core-workflows.test.ts`, `tests/e2e/mcp-rest-destructive-admin.test.ts`, `tests/e2e/mcp-rest-errors-and-sentinel.test.ts`, `tests/e2e/mcp-rest-isolation-and-parsing.test.ts`, `tests/e2e/access-and-import-regressions.test.ts`, `tests/e2e/clear-graph-groups.test.ts` |
| `src/schemas/` | `tests/schemas/schemas.unit.test.ts`, `tests/mcp/mcp.test.ts`, `tests/e2e/mcp-rest-core-workflows.test.ts`, `tests/e2e/mcp-rest-destructive-admin.test.ts`, `tests/e2e/mcp-rest-errors-and-sentinel.test.ts`, `tests/e2e/mcp-rest-isolation-and-parsing.test.ts` |
| `src/search/` | `tests/search/fts.unit.test.ts`, `tests/search/fts.test.ts`, `tests/search/hybrid.unit.test.ts`, `tests/search/hybrid-search.test.ts`, `tests/search/search-rerank.unit.test.ts`, `tests/search/search-rerank.test.ts`, `tests/search/traversal.test.ts` |
| `src/security/` | `tests/security/auth-matrix-confirm-tokens.test.ts`, `tests/security/auth-matrix-access-and-headers.test.ts`, `tests/security/auth-matrix-tenants-and-keys.test.ts`, `tests/security/ingest-hygiene.unit.test.ts` |
| `src/services/` | `tests/services/admin-and-status-hardening.test.ts`, `tests/services/delete-episode-pruning.test.ts`, `tests/services/dlq.test.ts`, `tests/services/episodes-ingest.test.ts`, `tests/services/errors.unit.test.ts`, `tests/services/groups.test.ts`, `tests/services/runtime.unit.test.ts`, `tests/e2e/mcp-rest-core-workflows.test.ts`, `tests/e2e/mcp-rest-destructive-admin.test.ts`, `tests/e2e/mcp-rest-errors-and-sentinel.test.ts`, `tests/e2e/mcp-rest-isolation-and-parsing.test.ts`, `tests/e2e/access-and-import-regressions.test.ts`, `tests/e2e/clear-graph-groups.test.ts`, `tests/workflows/reembed-graph.test.ts` |
| `src/types/` | `tests/config/env.unit.test.ts`, `tests/tooling/architecture-layers.unit.test.ts` |
| `src/vector/` | `tests/vector/vector-client.unit.test.ts`, `tests/vector/vector-constants.unit.test.ts`, `tests/vector/vector-mock.unit.test.ts` |
| `src/workflows/` | `tests/workflows/add-episode-entities.test.ts`, `tests/workflows/add-episode-edges.test.ts`, `tests/workflows/add-episode-steps.test.ts`, `tests/workflows/build-communities.test.ts`, `tests/workflows/ingest-queue.unit.test.ts`, `tests/workflows/ingest-queue.test.ts`, `tests/workflows/reembed-graph.test.ts`, `tests/workflows/scheduled-communities.test.ts` |
| `migrations/` | `tests/db/schema.test.ts`, `tests/tooling/python/test_invariants_migrations.py` |
| `scripts/`, `scripts/lib/` (shared Node & Bash libraries) & repo invariants | `tests/tooling/architecture-layers.unit.test.ts`, `tests/tooling/probe-tls-pqc.unit.test.ts`, `tests/tooling/update-deps.unit.test.ts`, `tests/tooling/python/test_invariants_sql_tenant.py`, `tests/tooling/python/test_invariants_wrangler.py`, `tests/tooling/python/test_invariants_github_actions.py`, `tests/tooling/python/test_invariants_migrations.py`, `tests/tooling/python/test_invariants_hygiene_docs.py`, `tests/tooling/python/test_smoke_test.py`, `tests/tooling/python/test_deploy_workflow.py`, `tests/tooling/python/test_heartbeat.py`, `tests/tooling/python/test_check_licenses.py`, `tests/tooling/python/test_verify.py`, `tests/tooling/python/test_shell_scripts.py` |
| `.github/workflows/deploy.yml` | `tests/tooling/python/test_deploy_workflow.py`, `tests/tooling/python/test_invariants_github_actions.py` |
| `tests/helpers/` | `tests/helpers/pure.unit.test.ts`, `tests/helpers/fixtures.test.ts` |
| `tests/tooling/python/` | `tests/tooling/python/_helpers.py` (shared fixtures and HTTP stub helpers for Python tooling tests) |

Note: Tooling tests live under `tests/tooling/`, and Python stdlib unittest suites live under `tests/tooling/python/` (run via `npm run invariants:test`).

## Shared Fixtures (`tests/helpers/*` & Domain Fixtures)

Shared helpers are split into pure Node-safe modules, Workers/Miniflare runtime modules, and domain-local fixture modules so pure unit tests never pull in `cloudflare:test` or `cloudflare:workers`:

### Pure Helpers (`tests/helpers/pure.ts`)
Safe to import from both the `unit` (Node) and `workers` (Miniflare) Vitest projects:
- `tests/helpers/constants.ts`: shared deterministic timestamps (`DEFAULT_TEST_NOW_MS`, `DEFAULT_TEST_NOW_ISO`).
- `tests/helpers/vectors.ts`: deterministic 768-dim vector builders (`makeBasisVector`, `makeDeterministicVector`, `makeWeightedVector`, `normalizeUnitVector`, `VECTOR_DIMENSIONS`).
- `tests/helpers/mock-vectorize.ts`: in-memory offline `MockVectorize` binding (`MockVectorize`, `MockVectorizeOptions`, `MockVectorizeDetails`) with zero `cloudflare:*` imports.
- `tests/helpers/ai.ts`: configurable offline mock providers (`createMockAIProviders`, `createMockEmbeddingProvider`, `createMockExtractionProvider`, `createMockDecisionProvider`, `createTestAIProviders`).
- `tests/helpers/workflows.ts`: inline `WorkflowStepLike` recorder (`createRecordingStep`) and stub Workflow bindings (`createStubWorkflowBindings`).
- `tests/helpers/auth-context.ts`: pure synthetic `AuthContext` builders (`makeApiKeyAuth`, `makeBootstrapAuth`, re-exported from `pure.ts` and `auth.ts`).

### Workers / Miniflare Helpers
Import only from tests running under the `workers` Vitest project:
- `tests/helpers/env.ts`: test-only Worker environment types (`TestD1Migration`, `TestEnvBindings`, `TestAppEnv = AppEnv & TestEnvBindings`) keeping `TEST_MIGRATIONS` out of `src/types/env.ts`.
- `tests/helpers/auth.ts`: D1-backed API key minting (`mintTestKey`) plus re-exported `makeApiKeyAuth` / `makeBootstrapAuth`.
- `tests/helpers/db.ts`: idempotent `ensureTestMigrations`, FK-safe `resetAllTables` (clearing all user tables including `groups`), `seedTenant`, and re-exported `DEFAULT_TEST_NOW_MS` / `DEFAULT_TEST_NOW_ISO` (uses `cloudflare:test`).
- `tests/helpers/app.ts`: full Worker harness (`createTestHarness`), `restRequest`, `postMcpRpc`, and `callMcpTool` (uses `cloudflare:workers`).

### Domain-Local Fixture Helpers
- `tests/ai/_fixtures.ts`: pure AI unit test helpers (`makeTestEnv`, `makeVector`, `makeMockAiBinding`).
- `tests/e2e/_parity-helpers.ts`: topic-aligned embedding generator and REST/MCP parity assertion helpers for E2E suites.
- `tests/search/fixtures.ts`: D1 entity/edge insertion helpers (`SEARCH_TEST_NOW_ISO`, `insertEntity`, `insertEdge`).
- `tests/security/_auth-matrix-helpers.ts`: security middleware harness (`createSecurityHarness`, `makeTestEnv`).
- `tests/workflows/fixtures.ts`: workflow AI mock builder and D1 seed helpers (`WORKFLOW_TEST_NOW_ISO`, `makeMockAi`, `seedEpisodeRow`, `seedEntityRow`).
- `tests/tooling/python/_helpers.py`: shared Python test fixtures (`load_script_module`, `make_valid_wrangler`, proxy env keys, and HTTP stub helpers).

## Vitest Projects (`unit` vs `workers`)

`vitest.config.ts` splits the suite into two disjoint offline projects so pure TypeScript tests run in Node without booting Miniflare and no test executes twice:

- **`unit` (Node):** Runs `PURE_NODE_UNIT_TESTS = ["tests/**/*.unit.test.ts"]`. Zero files in `unit` may import `cloudflare:*` (directly or transitively). Run automatically as part of `npm run verify:fast`.
- **`workers` (Miniflare):** Runs `["tests/**/*.test.ts"]` with `exclude: PURE_NODE_UNIT_TESTS`, `remoteBindings: false`, `TEST_MIGRATIONS`, synthetic secrets, `CF_ACCESS_ENABLED: "false"`, and `FEATURE_INGEST_QUEUE: "false"` (overridden for deterministic synchronous workflow dispatch unless a test opts in).

## Running Tests

```bash
npm run verify:fast     # Typecheck, Biome lint, types:check, invariants, invariants:test, and test:unit
npm run invariants:test # Stdlib Python unittest suites under tests/tooling/python/
npm run test:unit     # Fast pure-TypeScript Node unit suites (zero Miniflare boot)
npm run test:workers  # Offline Miniflare Workers/D1 integration suites
npm run test:related -- src/routes/core.ts  # Run suites covering specific source files
npm run test:changed  # Run suites affected vs origin/main (fallback: npx vitest run --changed HEAD~1)
npm test              # Full offline Vitest suite (Node unit + Miniflare workers projects)
```
