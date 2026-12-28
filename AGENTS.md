# FlareGraph Agent Orientation

FlareGraph (`flaregraph.dev`) is a Cloudflare-native TypeScript bi-temporal knowledge graph and Stateless Streamable HTTP MCP server (`POST /mcp`) + REST API (`/v1/*`) backed by Workers, Hono, D1, 768-dim Vectorize, Queues, and Workflows. Requires **Node.js 24.19+** and **Python 3**.

## Commands

```bash
npm run verify:fast     # Fast gate: typecheck, lint, types:check, invariants, invariants:test, test:unit
npm run verify          # Full CI-parity gate (+ check:licenses + npm test)
npm run typecheck       # Strict TypeScript check (tsc --noEmit)
npm run lint            # Biome lint & format check (npm run lint:fix to auto-fix)
npm run types           # Regenerate worker-configuration.d.ts (--include-runtime=false)
npm run types:check     # Verify worker-configuration.d.ts matches wrangler.jsonc
npm run invariants      # Deterministic repo invariant checks (scripts/lint-invariants.py)
npm run invariants:test # Stdlib Python unit tests in tests/tooling/python/
npm run check:licenses  # SPDX dependency license allowlist audit (package-lock.json)
npm run test:unit       # Fast pure-TypeScript Node unit suites (zero Miniflare boot)
npm run test:workers    # Offline Miniflare Workers/D1 integration suites
npm run test:related    # Run suites covering specific files (e.g. npm run test:related -- src/routes/core.ts)
npm run test:changed    # Run suites affected vs origin/main (fallback: npx vitest run --changed HEAD~1)
npm test                # Full offline Vitest suite (Node unit + Miniflare workers projects)
npm run dev:local       # Local Wrangler dev server (--env="" targets production flaregraph-vec; for interactive remote dev use --env staging)
npm run deploy:local    # Deploy Worker using gitignored wrangler.local.jsonc
```

## Directory Map

### `src/`
- `src/index.ts`: Worker entrypoint (`fetch`, `queue`, `scheduled`, Workflow class exports, unauthenticated `GET /health`).
- `src/routes/`: Hono REST route handlers (`core.ts`, `synthesis.ts`, `admin.ts`) and shared route helpers (`_shared.ts`, including `createServiceRouter`).
- `src/mcp/`: Stateless Streamable HTTP MCP server (`server.ts`) and 15 tool bindings (`tools.ts`).
- `src/services/`: Acyclic shared domain services invoked by both REST and MCP (`errors.ts` <- `runtime.ts` <- `groups.ts` <- `status.ts`, `episodes.ts`, `episode-delete.ts`, `search.ts`, `edges.ts`, `synthesis.ts`, `admin.ts`, `dlq.ts`, `clear.ts`, `reembed.ts`, `import.ts` <- `graphiti.ts`, which stays as the permanent compact re-export barrel with selective `groups.ts` and `runtime.ts` exports).
- `src/schemas/`: Domain-aligned Zod input/request validation schemas and identifier/payload bounds (`primitives.ts`, `core.ts`, `synthesis.ts`, `admin.ts`).
- `src/types/`: Worker environment bindings (`env.ts`: `AppEnv` extending generated `Cloudflare.Env`) and shared workflow payload/step types (`workflows.ts`).
- `src/config/`: Typed environment, feature-flag (`isFeatureFlagEnabled`), and numeric config parsers (`env.ts`).
- `src/observability/`: Structured JSON logger (`logger.ts`) and deterministic secret redaction (`redact.ts`).
- `src/workflows/`: Durable Workflows (`add-episode.ts`, `add-episode-pipeline.ts`, `add-episode-steps.ts`, `build-communities.ts`, `build-communities-pipeline.ts`, `build-communities-steps.ts`, `reembed-graph.ts`, `reembed-graph-pipeline.ts`), queue consumer (`ingest-queue.ts`), and cron scheduler (`scheduled-communities.ts`).
- `src/graph/`: Extraction schema & text helpers (`extraction-schema.ts`, `text.ts`), shared write helpers (`write-helpers.ts`), entity store & resolution (`entity-store.ts`, `entity-resolution.ts`), bi-temporal edge invalidation (`edge-store.ts`, `fallback-entities.ts`, `edge-candidates.ts`, `edge-invalidation.ts`), triplets (`triplet-validation.ts`, `triplet-store.ts`, `triplets.ts`), community clustering (`communities.ts`), and sagas (`sagas.ts`).
- `src/search/`: Shared search scope/filter/sort helpers (`common.ts`), D1 hydration & BM25 stripping (`hydrate.ts`), hybrid RRF search (`hybrid.ts`), FTS5 sanitizer (`fts.ts`), iterative level-wise BFS traversal with global deduplication (`traversal.ts`), and BGE/MMR reranking (`rerank.ts`).
- `src/ai/`: 3-slot pluggable AI adapters (`errors.ts`, `provider.ts`, `structured-output.ts`, `workers-ai.ts`, `extraction.ts` + `extraction/{types,gemini,openai,workers-ai}.ts`, `embeddings.ts`, `decisions.ts` + `decisions/{types,shared,gemini,jev,openai,workers-ai}.ts`, `http.ts`, `ssrf.ts`; embeddings are strictly 768-dim).
- `src/auth/`: Core auth types (`types.ts`), keyed `HMAC-SHA256` `fg_` API key hashing and verification (`keys.ts`), transport-agnostic scope/auth guards (`scopes.ts`), and Cloudflare Access RS256 JWKS verification (`cloudflare-access.ts`).
- `src/middleware/`: Layered auth middleware (`auth.ts`), security response headers (`security-headers.ts`), and structured request logging (`logging.ts`).
- `src/security/`: Two-phase `confirm_token` (`fgct_`, `confirm-token.ts`) and ingest secret/group hygiene (`ingest-hygiene.ts`).
- `src/db/`: Canonical D1 row interfaces (`types.ts`), D1 chunking/batch helpers (`batch.ts`), entity/edge hash-stamp builders (`hash-stamps.ts`), import SQL statement builders (`import-statements.ts`), and focused D1 repositories for tenants (`tenants.ts`), API keys (`api-keys.ts`), group-scoped episode/edge lookups (`scoped-records.ts`), and `ingestion_dlq` (`dlq.ts`).
- `src/lib/`: Zero-dependency pure leaf utilities using only Web APIs and JS stdlib (`crypto.ts`, `canonical-json.ts`, `secret-patterns.ts`, `collections.ts`, `http.ts`).
- `src/vector/`: Shared 768-dim vector constants (`constants.ts`) and Vectorize client (`client.ts`).

### `tests/`, `migrations/`, `scripts/`, `docs/`
- `tests/`: Domain-aligned offline Vitest suite (`ai/`, `auth/`, `config/`, `db/`, `e2e/`, `graph/`, `helpers/`, `lib/`, `mcp/`, `observability/`, `routes/`, `schemas/`, `search/`, `security/`, `services/`, `tooling/`, `vector/`, `workflows/`, plus [`tests/README.md`](tests/README.md)) split into Node `unit` and Miniflare `workers` projects, plus `tests/tooling/python/` stdlib Python unittest suites.
- `migrations/`: Forward-only D1 SQL migrations (`0001_initial.sql` through `0006_usage_rate_limits.sql`) plus raw-byte SHA-256 lockfile `migrations/CHECKSUMS`.
- `scripts/`: `lint-invariants.py` (`invariants/`: `common.py`, `docs_mcp.py`, `migrations.py`, `gh_deploy_guards.py`, `github_actions.py`, `repo_hygiene.py`, `src_patterns.py`, `wrangler_common.py`, `wrangler_local.py`, `wrangler.py`, `sql_tenant/{__init__,lexer,ts_extract,analyzer}.py`), shared `lib/` modules (`deps-planner.mjs`, `node-cli.mjs`, `node-version.mjs`, `tls-probe.mjs`, `http-probe-common.sh`, plus `.d.mts` declarations), `check-licenses.py`, `verify.mjs`, `update-deps.mjs`, `probe-tls-pqc.mjs`, `tenant-global-allowlist.txt`, `smoke-test.sh`, `heartbeat.sh`, `bootstrap-worktree.sh`, `doctor.sh`, `setup-dev.sh`, and `probe-gemini-decisions.sh`.
- `docs/`: `architecture-and-design.md`, `client-integration.md` (external MCP/CI setup), `reference/api-and-mcp.md`, `reference/schema.md`, `runbooks/01-setup.md`, `runbooks/03-cloudflare-deploy-and-troubleshooting.md`, and `adr/0001..0010` (immutable accepted ADRs).

## Deterministic Invariants (`scripts/lint-invariants.py`)

Run `npm run verify:fast` (or `npm run invariants`) before every commit. The ratchet enforces:
- **No `datetime('now')`, `INSERT OR REPLACE`, or `WITHOUT ROWID`** in `src/` or `migrations/` (use JS Unix epoch ms / ISO timestamps and `ON CONFLICT ... DO UPDATE`).
- **No Node DB drivers in `src/` or runtime dependencies**: `neo4j-driver`, `ioredis`, and `falkordb` imports are forbidden in `src/` and `package.json` `dependencies`.
- **Forward-only migrations & `migrations/CHECKSUMS`**: Never edit, rename, or delete existing files in `migrations/`; always add strictly sequential `NNNN_<slug>.sql` and append its raw-byte SHA-256 to `migrations/CHECKSUMS` (append-only in git diffs).
- **Static D1 `tenant_id` scoping**: Every `.prepare(...)`/`.exec(...)` touching tenant-owned or `*_fts` tables must include a top-level AND-ed `tenant_id` predicate (no tautologies, ungrouped `OR`, or unscoped scalar subqueries) or match an audited hash in `scripts/tenant-global-allowlist.txt` (hash-only; stale entries fail).
- **`wrangler.jsonc` & `wrangler.local.jsonc` parity**: Top-level and `env.staging` must match on `vars` keys, bindings, `-staging` D1/Vectorize/queue/DLQ/workflow names, queue consumer tuning keys, `triggers.crons`, and `src/index.ts` workflow exports. Tracked `wrangler.jsonc` must use `<REPLACE_WITH_*>` D1 IDs, empty Access AUD/domain, and no `account_id`/`routes`/`route`/`zone_id`/`preview_database_id`. Tracked `env.staging` must set `workers_dev: false` and `preview_urls: false`, and both environments must declare `ANON_RATE_LIMITER` / `TENANT_RATE_LIMITER` `ratelimits` with matching `simple` limits, distinct staging `namespace_id`s, and non-negative integer `TENANT_DAILY_*` vars. When `wrangler.local.jsonc` exists locally, it must use distinct valid staging/prod UUIDs and mandatory Access on both production and staging (`CF_ACCESS_ENABLED: "true"`, `workers_dev: false`, `preview_urls: false`, non-empty AUD/domain) plus the same ratelimit and security-var checks.
- **GitHub Actions & shell safety**: All `uses:` references in `.github/workflows/*.yml` must be 40-hex SHA-pinned, every workflow needs explicit top-level `permissions:` (no `write-all`), `deploy.yml` must gate via `workflow_run` (`event == 'push'`, `head_repository`, `path == '.github/workflows/ci.yml'`) with no direct `push:`/`pull_request_target:`, `run-gemini-cli` is forbidden, and all `.sh` files under `scripts/` and `.github/` must pass `bash -n`.
- **Docs, MCP & hygiene parity**: Every `migrations/*.sql` appears in `docs/architecture-and-design.md`, every `GRAPHITI_MCP_TOOL_NAMES` entry has a literal `server.registerTool(...)` and appears in `docs/reference/api-and-mcp.md`, zero `graphiti-cf` mentions outside `docs/adr/**` without `<!-- legacy-name-ok -->`, all inline/fenced-bash `npm run <script>` doc references exist in `package.json`, no newly added Unicode em dashes (`U+2014`), no local host paths or `file://` URIs, required `.gitignore` entries intact, and never commit `*spec*.md`, `SPEC.md`, or `wrangler.local.jsonc`.

## Architecture & Testing Rules

- **Shared Domain Services**: Both REST routes (`src/routes/*`) and MCP tools (`src/mcp/tools.ts`) delegate to `src/services/*` (re-exported via `src/services/graphiti.ts`, with unified error mapping in `src/services/errors.ts`) so auth, tenant/group isolation, secret hygiene, and two-phase `confirm_token` guardrails stay identical across transports.
- **REST-Only vs MCP Parity Surface**: FlareGraph exposes 24 `/v1/*` routes + `GET /health`. Fifteen routes have 1:1 MCP tool parity; 9 routes are intentionally REST-only: `POST /v1/episodes/batch`, `GET /v1/communities`, and the 7 `/v1/admin/*` operational routes (`tenants`, `keys`, `keys/:id/revoke`, `dlq`, `dlq/:id/replay`, `import`, `reembed`).
- **Adding an MCP Tool**: Implement or reuse the domain service in the appropriate `src/services/*.ts` module and re-export it from `src/services/graphiti.ts`, add the tool name to `GRAPHITI_MCP_TOOL_NAMES` and register its schema/handler in `src/mcp/tools.ts`, update `tests/mcp/mcp.test.ts` and the `tests/e2e/mcp-rest-*.test.ts` parity suites (`mcp-rest-core-workflows.test.ts` and `mcp-rest-errors-and-sentinel.test.ts`), and document it in `docs/reference/api-and-mcp.md`.
- **Vitest Projects & Harness Overrides (`vitest.config.ts`)**: Vitest defines two disjoint offline projects (`unit` in Node matching `PURE_NODE_UNIT_TESTS = ["tests/**/*.unit.test.ts"]` with zero `cloudflare:*` imports, run automatically by `npm run verify:fast`; `workers` in Miniflare matching `["tests/**/*.test.ts"]` with `exclude: PURE_NODE_UNIT_TESTS` and `remoteBindings: false`, so no test runs twice). The `workers` project overrides `FEATURE_INGEST_QUEUE: "false"` (so `add_memory`/episode routes dispatch `AddEpisodeWorkflow` synchronously and deterministically unless a test opts in) plus `CF_ACCESS_ENABLED: "false"`, `TEST_MIGRATIONS`, and synthetic test secrets. In worktrees without `origin/main`, use `npx vitest run --changed HEAD~1` instead of `npm run test:changed`.

## Do Not Read (Token Budget)

- `package-lock.json`
- Generated `worker-configuration.d.ts` (unless specifically inspecting `Cloudflare.Env` bindings; regenerate via `npm run types` and verify with `npm run types:check`).

## Key Documentation Pointers

- System design & sizing: [`docs/architecture-and-design.md`](docs/architecture-and-design.md)
- REST & 15-tool MCP contract: [`docs/reference/api-and-mcp.md`](docs/reference/api-and-mcp.md)
- Live D1 schema & indexes: [`docs/reference/schema.md`](docs/reference/schema.md)
- Architectural decisions: [`docs/adr/README.md`](docs/adr/README.md) (`ADR-0001` through `ADR-0010`; `ADR-0008`, `ADR-0009`, and `ADR-0010` amend earlier immutable ADRs)
- Provisioning & Day-2 ops: [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md) and [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md)
- External MCP client & GitHub Actions setup (not repo contribution): [`docs/client-integration.md`](docs/client-integration.md)
