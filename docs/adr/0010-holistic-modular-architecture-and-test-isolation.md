# ADR-0010: Holistic Modular Architecture, Shared Libraries & Strict Test Isolation

- **Status:** `Accepted`
- **Date:** 2026-12-25
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** Epic #128 (`M13`), Epic #133 (`M14`), Epic #138 (`M15`), Epic #144 (`M16`), Epic #150 (`M17`), Epic #155 (`M18`)
- **Affected Subsystems:** `src/lib/`, Foundation Layers (`config`, `observability`, `security`, `schemas`, `auth`, `middleware`, `db`), `src/vector/`, `src/ai/`, `src/graph/`, `src/search/`, `src/workflows/`, `src/services/`, `scripts/`, `tests/`, Vitest Configuration
- **Amends (Without Mutating Immutable ADRs):** `ADR-0007`, `ADR-0009`

---

## 1. Context and Problem Statement

A holistic audit of all 136 tracked code, script, and test files (55 in `src/`, 27 in `scripts/`, 54 in `tests/`) revealed structural drift across runtime boundaries, module cohesion, shared utilities, and test layout:

1. **Test-only code and unguarded hooks in production `src/`:**
   - `src/vector/mock.ts` (469 lines) is bundled into production and eagerly instantiated via `getSharedMockVectorize()` across `src/services/runtime.ts` and all 3 Workflow entrypoints, gated by `env.TEST_MIGRATIONS` (`TestD1Migration` / `TestEnvBindings` live in `src/types/env.ts`).
   - `src/ai/provider.ts` carries `createMockAIProviders` (duplicating `tests/helpers/vectors.ts:makeDeterministicVector`) and an unguarded mutable `globalTestAIProvidersHook` / `setTestAIProvidersHook` / `getTestAIProvidersHook` (~56% of the file is test-only).
   - `src/workflows/build-communities.ts` contains a catch branch inspecting `err.provider === "mock"`; `src/workflows/add-episode.ts` carries dead-in-production `AddEpisodeHooks`; `src/middleware/auth.ts` exposes a module-global `jwksCache` with a test-only `clearJwksCache()` export.
2. **Test files inside `scripts/` and duplicated tooling logic:** All 5 Python unittest suites (`scripts/test_*.py`, 1,495 lines) live alongside production scripts, `scripts/invariants/sql_tenant.py` (839 lines) and `wrangler.py` (511 lines) bundle multiple subsystems, `scripts/verify.mjs` imports from `scripts/probe-tls-pqc.mjs`, and `smoke-test.sh` / `heartbeat.sh` duplicate URL validation, `curl -K` setup, and `/health` + SSE parsing.
3. **Cross-cutting duplication and multi-concern modules in `src/`:** Crypto/base64url helpers, canonical JSON, secret regexes (with `AIza`/GitHub/AWS/private-key drift between `ingest-hygiene.ts` and `logger.ts`), `chunkArray`, `parseJsonStringArray`, and `compareLex` are duplicated across layers; `src/ai/decisions.ts` imports from `src/ai/extraction.ts`; `src/graph/edge-invalidation.ts` duplicates entity upsert SQL omitting `attributes = excluded.attributes`; `src/search/hybrid.ts` duplicates facts/nodes orchestration; `src/workflows/reembed-graph.ts` duplicates 3 keyset loops; pure graph LPA clustering lives behind `cloudflare:workers` in `build-communities.ts`; and rank-3 services (`admin.ts`, `episodes.ts`, `import.ts`, `clear.ts`, `search.ts`) mix distinct domains.
4. **Conflated test suites & hardcoded Vitest overrides:** Five pure-TS suites use `.test.ts` instead of `.unit.test.ts` (forcing hardcoded entries in `vitest.config.ts`), several Miniflare suites mix pure Node assertions (and unrelated modules) with D1 integration tests, `tests/observability/observability-logging.unit.test.ts` actually tests `src/search/rerank.ts`, and `tests/graph/groups-registry.test.ts` actually tests `src/services/groups.ts`.

## 2. Decision Drivers

- **Driver 1 (Security & Fail-Closed Production Runtime):** Guarantee zero test doubles, zero unguarded global test hooks, and zero `TEST_MIGRATIONS` fallback gates in production Workers; fail closed with `new AuthError(503, "server_misconfigured", ...)` whenever `env.DB` or `env.VECTORIZE` is absent (checked before any D1 lookup in `ReembedGraphWorkflow.run()`).
- **Driver 2 (Cohesive Modularity & Shared Libraries):** Decompose every multi-concern file by logical responsibility (not line-count thresholds), extract genuine shared leaf libraries (`src/lib/`, `scripts/lib/`, domain-local shared modules, test fixtures), and eliminate internal backwards-compatibility shims.
- **Driver 3 (Invariant Safety & Inner-Loop Velocity):** Preserve `sql_tenant.py` intra-file scoping, protected `scripts/tenant-global-allowlist.txt` hashes, `docs_mcp.py`, `wrangler.py`, and `.github/workflows/deploy.yml` anchors while promoting pure unit tests into Node `*.unit.test.ts` under `npm run verify:fast`.

## 3. Considered Options

1. **Option 1 (Chosen - Option A):** Strict fail-closed production runtime (`src/vector/mock.ts` moved completely to `tests/helpers/mock-vectorize.ts`), all recommended splits including `schemas/graphiti.ts`, `observability/logger.ts`, `services/clear.ts`, and `services/search.ts`, shared libraries across `src/lib/`, `scripts/lib/`, and domain layers, executed across 6 phased milestones (`M13`-`M18`).
2. **Option 2 (Option B):** Retain offline `npm run dev:local` mock fallback in `src/vector/binding.ts` behind an explicit non-test flag.
3. **Option 3:** Split only files exceeding 1,000 lines, leaving test doubles in `src/` and multi-concern modules intact.

## 4. Decision Outcome

**Chosen option:** **Option 1 (Option A): Strict Fail-Closed Production Runtime & Phased Holistic Modularization (`M13`-`M18`, 35 stories)**, because:

- **Tooling Test Extraction & Shared Script Libraries (`M13`, Epic #128):** Move `scripts/test_*.py` to `tests/tooling/python/` (adding `_helpers.py`, splitting `test_lint_invariants.py` by subsystem, preserving the `invariants:test` script name, and protecting `/tests/tooling/` in `.github/CODEOWNERS`); decompose `scripts/invariants/{sql_tenant,wrangler,hygiene,github_actions}.py` (exporting composite `check_local_paths_and_src_imports(root)` from `scripts/invariants/__init__.py` for protected `scripts/lint-invariants.py`); extract `scripts/lib/{node-version,node-cli,deps-planner,tls-probe}.{mjs,d.mts}` (deleting root `.d.mts` shims and adding the `/scripts/**/*.mjs` raw glob to `architecture-layers.test.ts` in `M13`) and `scripts/lib/http-probe-common.sh`.
- **Production Test-Double Removal (`M14`, Epic #133):** Move only `MockVectorize`, `MockVectorizeOptions`, and `MockVectorizeDetails` to `tests/helpers/mock-vectorize.ts` (deleting `src/vector/mock.ts`, dead proxy helpers including `resolveVectorizeBinding` / `getSharedMockVectorize`, and obsolete `tests/vector/vector-client.test.ts`); move `TestD1Migration` / `TestEnvBindings` (`TestAppEnv`) to `tests/helpers/env.ts`; move `createMockAIProviders` to `tests/helpers/ai.ts`; remove `globalTestAIProvidersHook`, `TestAIProvidersHook`, `err.provider === "mock"`, `AddEpisodeHooks`, `useMockVectorize`, `env.TEST_MIGRATIONS` checks, and `clearJwksCache()`; expose `protected resolveProviders(tenant)` on `BuildCommunitiesWorkflow` (compatible with `Object.create()` tests); instantiate one shared `createJwksCache()` in `createApp()` across `/v1/*` and `/mcp` (never caching unresolved `fetch()` Promises across workerd requests); enforce `new AuthError(503, "server_misconfigured", ...)` for missing `DB` or `VECTORIZE` across `src/services/runtime.ts` and all 3 Workflows (before `getTenantById()` in `ReembedGraphWorkflow.run()`); enforce repo-wide `src-no-test-doubles-or-test-env` (via `stripCommentsAndStrings()` plus comment-stripped `TEST_MIGRATIONS` and `provider === "mock"` checks) in `tests/tooling/architecture-layers.test.ts`.
- **Shared `src/lib/` & Foundation Decomposition (`M15`, Epic #138):** Add pure leaf `src/lib/{crypto,canonical-json,secret-patterns,collections}.ts` (enforced via `lib-is-pure-leaf`), with separate `detectPattern` (never `/g`, `Bearer` `{20,}(?![A-Za-z0-9._~+/=-])`, detect order with `bearer_token` last) and `redactPattern` (fresh `RegExp` per call, `Bearer` `+` ordered first, bounded PEM label `[A-Z0-9 ]{0,32}`, two-branch PEM redaction for complete blocks <= 16 KB and truncated unclosed headers, distinct `fgct_[REDACTED]` / `gcfct_[REDACTED]` under `category: "confirm_token"`) and strict `base64UrlToBytes` returning `Uint8Array<ArrayBuffer>`; fold `src/config/flags.ts` into `src/config/env.ts`; split `src/observability/redact.ts` + `logger.ts`; split `src/schemas/graphiti.ts` into `src/schemas/{primitives,core,synthesis,admin}.ts`; split `src/auth/keys.ts` (`types.ts`, `scopes.ts`, `keys.ts`; `src/db/types.ts` -> `../auth/types`), `src/middleware/auth.ts` (`src/auth/cloudflare-access.ts`, `src/middleware/security-headers.ts`, `src/middleware/auth.ts`; deleting L6-11 scope re-exports), and `src/db/tenants.ts` (`tenants.ts`, `api-keys.ts`, `scoped-records.ts`); widen Rule 3 foundation boundaries to `src/security/` and `src/observability/`.
- **AI, Graph & Search Decomposition (`M16`, Epic #144):** Add `src/ai/structured-output.ts` (breaking `decisions -> extraction`) and split `src/ai/extraction/` and `src/ai/decisions/` (with slot entrypoints re-exporting `export type *` from their own `./*/types` and shared classifier prompts in `decisions/shared.ts`); extract `src/graph/{extraction-schema,text,entity-store}.ts` and split `edge-invalidation.ts` (`edge-store`, `fallback-entities` fixing `attributes = excluded.attributes` drift, `edge-candidates`) and `triplets.ts` (`triplet-validation`, `triplet-store`); extract `src/search/{common,hydrate}.ts` and deduplicate `hybrid.ts` onto generic `executeHybridSearch`.
- **Workflow Pipeline Separation & Service Decomposition (`M17`, Epic #150):** Separate pure/D1 `*-steps.ts` and `*-pipeline.ts` modules from thin `cloudflare:workers` `WorkflowEntrypoint` classes (`add-episode.ts`, `build-communities.ts`, `reembed-graph.ts`), extract pure LPA to `src/graph/communities.ts`, deduplicate `reembed-graph-pipeline.ts` using static literal-SQL callbacks (no `${table}` interpolation), extract `src/db/import-statements.ts` (preserving allowlisted SQL hashes and literal `${table}` / `${placeholders}` names verbatim), split rank-3 services (`admin` -> `status`/`admin`/`dlq`; `episodes` -> `episodes`/`episode-delete`; `clear` -> `clear`/`reembed`; `search` -> `search`/`edges`) keeping `src/services/graphiti.ts` under 80 lines (preserving `export type { CommunityRecord, GroupRecord } from "../db/types";`), forbid `src/services/*` from importing `WorkflowEntrypoint` files, and add `createServiceRouter` in `src/routes/_shared.ts`. Rank-0 `src/services/errors.ts` (`ServiceError`, `toErrorEnvelope`) is documented as a permitted cross-cutting error leaf imported by `src/graph/triplets.ts` and `src/workflows/add-episode*.ts` while all higher service ranks (1-4) stay strictly downstream.
- **Test Suite Reorganization & Doc Parity (`M18`, Epic #155):** Split conflated Miniflare suites, dissolve `tests/security/hardening.test.ts`, relocate misplaced unit tests, convert all 5 legacy standalone suites to `*.unit.test.ts`, collapse `vitest.config.ts` `PURE_NODE_UNIT_TESTS` to `["tests/**/*.unit.test.ts"]`, rename `architecture-layers.unit.test.ts` (retaining the `/scripts/**/*.mjs` raw glob added in `M13`), and reconcile `AGENTS.md` (including `ADR-0001..0010`), `README.md` (`ADR-0001..0010` and `dev:local` safety), `CONTRIBUTING.md`, `tests/README.md`, `docs/architecture-and-design.md`, `docs/runbooks/01-setup.md`, and `docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`.

### Consequences

- **Positive:**
  - Smaller production Worker bundle (~580+ lines of mocks/hooks/duplicates removed) and zero eager `MockVectorize` allocation.
  - Closes unguarded `globalTestAIProvidersHook`, `TEST_MIGRATIONS` fallback gate, secret-pattern drift, and `edge-invalidation.ts` entity-upsert drift.
  - Pure unit suites (including LPA clustering, queue math, FTS sanitizer, redaction, error envelope, and JWT verification) execute in Node under `npm run verify:fast`.
- **Negative / Trade-offs:**
  - Under Option A, offline verification uses `npm run verify` / `npm test`. Because `npm run dev:local` passes `--env=""` (targeting production `flaregraph-vec`), interactive remote `wrangler dev` MUST target `--env staging` (`flaregraph-vec-staging`) or a dedicated dev index, never `--env=""` production `flaregraph-vec` (documented in `docs/runbooks/01-setup.md`, `docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`, `README.md`, `CONTRIBUTING.md`, and `AGENTS.md`).
  - Moving Python tooling suites out of `/scripts/` requires adding `/tests/tooling/ @rkl1975` to `.github/CODEOWNERS` (included with this ADR PR). After `M13` merges, add `"scripts/invariants/**"`, `"scripts/lib/**"`, and `"scripts/check-licenses.py"` to `.factory.toml` `extra_protected_paths`.
  - Moving files without internal compatibility shims updates callers directly inside each story, producing larger diffs that are bounded cleanly by 6 sequential milestones and verified per story.
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Positive (fail-closed `VECTORIZE`, unified secret detection/redaction regexes, per-instance JWKS cache, untouched `scripts/tenant-global-allowlist.txt` hashes, repo-wide test-double ban in `src/`).
  - **Monthly Cloud / AI Cost Impact:** $0/month additional spend; reduces Worker bundle size and CI Miniflare boot overhead.

## 5. Pros and Cons of the Options

### Option 1 (Option A): Strict Fail-Closed Prod & Holistic Modularization (`M13`-`M18`)
- **Good, because** production contains zero mock code or test-env gates, every multi-concern file is decomposed cleanly by logical responsibility, and shared libraries eliminate drift across `src/`, `scripts/`, and `tests/`.
- **Bad, because** interactive remote `wrangler dev` requires `--env staging` (`flaregraph-vec-staging`) or a dedicated dev index instead of an offline in-memory fallback (never `--env=""` production `flaregraph-vec`).

### Option 2 (Option B): Retain Offline `dev:local` Vectorize Fallback
- **Good, because** offline `wrangler dev` continues working without remote Vectorize.
- **Bad, because** `MockVectorize` and fallback proxy code remain inside the production `src/` tree and rely on a runtime flag.

### Option 3: Size-Only Split (>1,000 Lines)
- **Good, because** minimal diff churn.
- **Bad, because** leaves 0 `src/` files improved, keeps all test doubles in production, and leaves Python tests inside `scripts/`.

## 6. Verification & Rollback Plan

- **Verification:** Each story runs targeted tests plus `npm run invariants` / `npm run verify:fast`; milestone-closing stories run full `npm run verify` (`typecheck`, `lint`, `types:check`, `invariants`, `invariants:test`, `check:licenses`, `test`). All 6 milestones are validated with `sfa plan` confirming wave ordering, zero cycles, and protected-path clearance.
- **Rollback / Migration:** Zero D1 schema migrations (`migrations/0001..0004` and `migrations/CHECKSUMS` untouched), zero HTTP/MCP/Vectorize wire-format changes, and zero `.github/workflows/**` changes; each milestone PR can be reverted independently with zero data impact.
