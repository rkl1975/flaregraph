# ADR-0009: Agent-Ready Repository Layout, Unified Error Envelope & Deterministic CI Ratchet

- **Status:** `Accepted`
- **Date:** 2026-12-12
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #64, Epic #44, Epic #49, Epic #54, Epic #59
- **Affected Subsystems:** Agent Orientation, Type Generation, REST/MCP Error Handling, Service Layer, CI/CD, Invariant Ratchet, Test Harness
- **Amends (Without Mutating Immutable ADRs):** `ADR-0006`, `ADR-0007`

---

## 1. Context and Problem Statement

A 6-agent parallel codebase review (3 Claude Opus 5.5 High + 3 Gemini 4 Neon High) identified structural friction that slows AI coding agents, bloats context windows, and allows silent regressions:

1. **Cold-start orientation & generated type bloat:** No root `AGENTS.md` exists, `docs/local-agent-setup.md` is mistaken for contributor guidance, and `worker-configuration.d.ts` (17,025 lines / 656 KB) duplicates `@cloudflare/workers-types` already loaded in `tsconfig.json`.
2. **CI/deploy blind spots:** `scripts/lint-invariants.py` migration immutability relies on `origin/main...HEAD`, which is bypassed by shallow (`depth: 1`) CI checkouts; `.github/workflows/deploy.yml` triggers on `push` in parallel with `ci.yml` instead of gating on CI success; the 132-line SPDX license audit is inline in `ci.yml`; and `tests/invariants.test.ts` duplicates a weaker subset of `scripts/lint-invariants.py`.
3. **Service monolith & live REST/MCP error drift:** `src/services/graphiti.ts` (2,623 lines, 17% of `src/`, 46 direct `.prepare(` calls) is a single-file bottleneck; `src/routes/core.ts:handleRouteError` and `src/mcp/tools.ts:toolErrorResult` drifted so MCP leaks raw `err.message` and `provider_request_failed` messages that REST masks; 18 `as never` casts disable type checking at route-to-service boundaries; `services/` imports scope guards from HTTP `middleware/auth.ts`; and `src/vector/client.ts` imports production constants from `src/vector/mock.ts`.
4. **Test duplication & Miniflare overhead:** `tests/helpers/` holds only a 14-line re-export while 18+ test files duplicate migrations, incomplete `DELETE FROM` table resets (omitting `groups`), auth/vector stubs, and run pure-TS unit tests inside Miniflare.

## 2. Decision Drivers

- **Driver 1 (Agent Efficiency & Context Cost):** Give AI agents a <120-line cold-start map, eliminate 16,900+ lines of redundant generated types, and decompose the service god-file into small domain modules.
- **Driver 2 (Security & Transport Parity):** Guarantee identical error sanitization across REST and MCP, enforce static D1 `tenant_id` scoping, and prevent staging from pointing at production resources.
- **Driver 3 (Deterministic Single-Path Verification):** Run the exact same `verify` / `verify:fast` commands locally and in CI, lock migrations via content checksums independent of Git clone depth, and gate deploys on green CI.

## 3. Considered Options

1. **Option 1 (Chosen):** Execute a 4-milestone phased overhaul (`M9` Orientation & Types -> `M10` CI/CD & Invariant Ratchet -> `M11` Domain Service Split & Unified Errors -> `M12` Shared Test Fixtures & Vitest Node/Workers Split).
2. **Option 2:** Add `AGENTS.md` and docs fixes only, leaving `graphiti.ts`, duplicated error mappers, shallow-clone migration checks, and test boilerplate intact.
3. **Option 3:** Big-bang rewrite of services, tests, and CI in a single milestone PR.

## 4. Decision Outcome

**Chosen option:** **Option 1: Phased 4-Milestone Overhaul (`M9`-`M12`)**, because each milestone delivers immediate, independently verifiable value with minimal regression blast radius:

- **Agent Orientation & Type Hygiene (`M9`, Epic #44):**
  - Add root `AGENTS.md` (~100 lines) + `CLAUDE.md` pointer; rename `docs/local-agent-setup.md` -> `docs/client-integration.md`; add `docs/reference/schema.md`; unify Runbooks `01` & `03` onto `wrangler.local.jsonc`.
  - Generate `worker-configuration.d.ts` via `wrangler types --include-runtime=false` (~115 lines), keeping `@cloudflare/workers-types` as the sole runtime types source, and check freshness via `--check`.
  - Remove unused `VECTOR_DIMENSIONS` Wrangler var (single `768` constant moves to `src/vector/constants.ts` in `M11`), remove shadowed `/health` in `src/routes/core.ts`, and move `isFeatureFlagEnabled` to `src/config/flags.ts`.
- **CI/CD & Deterministic Ratchet (`M10`, Epic #49):**
  - Commit `migrations/CHECKSUMS` (SHA-256 per SQL file) so migration immutability works at any Git depth; keep `scripts/lint-invariants.py` as the single static invariant engine backed by stdlib `scripts/test_lint_invariants.py` unit tests (slimming `tests/invariants.test.ts` to runtime checks).
  - Add ratchet rules for `WITHOUT ROWID`, sequential migration numbers, `-staging` D1/Vectorize names, queue tuning parity, `<REPLACE_WITH_*>` `database_id` placeholders, optional `wrangler.local.jsonc` parity, workflow `class_name` exports, static D1 `tenant_id` scoping, and `docs/reference/api-and-mcp.md` + `migrations/` doc parity.
  - Extract `scripts/check-licenses.py`, add single shell-operator-free `npm run verify:fast` and `npm run verify` scripts (`.factory.toml`-compatible), invoke them from `ci.yml` (`fetch-depth: 0`), and gate `deploy.yml` on CI via `workflow_run` + `/mcp`-aware `scripts/smoke-test.sh`.
- **Domain Service Split & Unified Errors (`M11`, Epic #54):**
  - Introduce `src/services/errors.ts` (`toErrorEnvelope`) as the single error mapper for REST and MCP, fixing `provider_request_failed`, `SQLITE_CONSTRAINT`, and unhandled error drift.
  - Split `src/services/graphiti.ts` into `src/services/{runtime,episodes,search,groups,synthesis,admin,import}.ts` with `graphiti.ts` kept as a thin barrel re-export; accept `unknown` inputs at service boundaries to eliminate all 18 `as never` casts.
  - Extract `src/auth/scopes.ts` (ending `services -> middleware` inversion), `src/routes/_shared.ts`, `src/db/{types,batch}.ts`, `src/vector/constants.ts` (decoupling `client.ts` from `mock.ts`), and `src/types/workflows.ts` (breaking `types -> workflows` inversion).
  - Explicitly document intentional REST-only routes (`POST /v1/episodes/batch`, `GET /v1/communities`, and the 7 `/v1/admin/*` operational routes, out of 24 `/v1/*` routes + `/health`) versus the 15-tool REST+MCP parity surface (documented in `M9` and enforced in `M10`/`M12`).
- **Test Fixtures, Layout & Vitest Split (`M12`, Epic #59):**
  - Build composable `tests/helpers/{db,auth,app,vectors,ai,workflows}.ts` (`resetAllTables` covering every table including `groups`), expand `tests/e2e/mcp-rest-parity.test.ts` from 11 to all 15 MCP tools, mirror `src/` domains under `tests/` with `tests/README.md`, and split `vitest.config.ts` into `unit` (Node) + `workers` (Miniflare) projects plus `test:related` and `test:changed`.

### Consequences

- **Positive:**
  - Agents orient in 1 file (~100 lines) instead of 6-10 files and stop burning search tokens on 16,900 lines of duplicate runtime types.
  - Eliminates live MCP error-message leakage and shallow-clone CI migration bypass.
  - Faster inner loop via `npm run verify:fast`, `npm run test:unit`, and `npm run test:related`.
- **Negative / Trade-offs:**
  - `M10` touches `.github/workflows/**` and `scripts/**` (protected paths in `.factory.toml`), requiring human-supervised PR review rather than unattended worker auto-integration.
  - `M12` moves test files via `git mv`, creating one-time diff noise; isolated in its own final milestone after code refactors stabilize.
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Positive (unified error redaction across MCP/REST, static D1 `tenant_id` lint, staging resource isolation, CI-gated deploys).
  - **Monthly Cloud / AI Cost Impact:** $0/month additional spend; reduces AI coding token consumption and CI compute time.

## 5. Pros and Cons of the Options

### Option 1: Phased 4-Milestone Overhaul (`M9`-`M12`)
- **Good, because** each milestone has clear acceptance criteria, clean dependency ordering, and keeps production behavior 100% backward compatible via thin re-exports.
- **Bad, because** it spans 4 PRs/milestones rather than a quick patch.

### Option 2: Docs-Only Fixes
- **Good, because** it ships in under an hour.
- **Bad, because** it leaves live MCP error leakage, shallow-clone migration bypass, CI-racing deploys, and the 2,623-line service monolith unresolved.

### Option 3: Single Big-Bang PR
- **Good, because** everything changes at once.
- **Bad, because** mixing CI/workflow changes, service splits, and test file moves makes review and rollback risky.

## 6. Verification & Rollback Plan

- **Verification:** `M9` validates offline via `typecheck`, `lint`, `types:check`, `invariants`, and `test`; `M10`-`M12` validate via single-command `npm run verify` (`typecheck`, `lint`, `types:check`, `invariants`, `invariants:test`, `check:licenses`, `test`) plus 15-tool REST/MCP parity and error-envelope parity tests.
- **Rollback / Migration:** No D1 schema migrations are added; `src/services/graphiti.ts` remains a barrel re-export; each milestone PR can be reverted independently with zero data impact.
