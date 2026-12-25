# Handoff Review Report - PR #71 (`M11: Domain Service Split, Unified Errors & Config Cleanup`)

- **Reviewed PR:** [rkl1975/flaregraph#71](https://github.com/rkl1975/flaregraph/pull/71) (`feat/m11-domain-service-split-unified-errors-config-cleanup` -> `main`)
- **Audit Report Path:** `docs/audits/2026-12-12-pr-71-m11-service-split.md`
- **Linked Milestone & Issues:** Milestone `M11` (`#11`) | Epic [#54](https://github.com/rkl1975/flaregraph/issues/54) (`F11`) | Stories [#55](https://github.com/rkl1975/flaregraph/issues/55) (`S11.1`), [#56](https://github.com/rkl1975/flaregraph/issues/56) (`S11.2a`), [#67](https://github.com/rkl1975/flaregraph/issues/67) (`S11.2b`), [#57](https://github.com/rkl1975/flaregraph/issues/57) (`S11.3`), [#58](https://github.com/rkl1975/flaregraph/issues/58) (`S11.4a`), [#65](https://github.com/rkl1975/flaregraph/issues/65) (`S11.4b`)
- **Base Commit SHA (`main`):** `07fee08a9c23c8083054660c4c545e5f08f1f06d`
- **Stage 1 Audited Head Commit SHA:** `1fedb23b5835e127e2ce26577e91ab3ce5cd5427`
- **Stage 2 Remediation Head Commit SHA:** `487d4f607a12457e1e244dc003a71a43945395c0`
- **Review Panel:** 3 independent sharded read-only Stage 1 reviewers (Provenance, Layering & Types `#54`-`#57` | Services, Security & Error Parity `#67`, `#58`, `#65` | Tests, Architecture Enforcement & Docs) + independent Stage 2 Victory Audit & Report Verifier
- **Repo Isolation Check:** `VERIFIED` (zero edits to `docs/adr/**`, `scripts/**`, `.github/**`, `migrations/**`, `.factory.toml`, `package.json`, `package-lock.json`, `.env*`, or `*spec*.md`; zero local host paths in tracked files)

---

## 1. Merge Readiness Verdict

**Verdict:** `Ready` *(0 Critical, 0 High, 0 Medium, 0 Open Low; `L-01` through `L-08` resolved in `487d4f607a12457e1e244dc003a71a43945395c0`, `L-09` handled automatically on squash-merge)*

All 7 linked GitHub issues (`#54`, `#55`, `#56`, `#67`, `#57`, `#58`, `#65`) pass full acceptance-criteria traceability. All 8 code/test/doc polish findings (`L-01` through `L-08`) were resolved cleanly in `487d4f607a12457e1e244dc003a71a43945395c0` and passed the full CI-parity `npm run verify` gate (`90` Biome files, invariants `226.0ms`, `27/27` Python tests, `327` licensed packages, `27/27` Miniflare Vitest files / `177/177` tests) plus `gitleaks`.

---

## 2. Feature / Stories / Tasks Traceability Table

| Milestone / Feature | Epic | Story / Issue | Tasks / Sub-Issues | PR(s) | Status | Verification / Notes |
| :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| `M11: Domain Service Split, Unified Errors & Config Cleanup` | `#54` | `#54` (`F11`) | `#55`, `#56`, `#67`, `#57`, `#58`, `#65` | `#71` | `Pass` | All ADR-0009 M11 goals delivered; zero edits under `scripts/**` or protected paths. |
| `M11` | `#54` | `#55` (`S11.1`) | `vector/constants.ts`, `types/workflows.ts`, `types/env.ts`, `config/env.ts`, `WorkflowStepLike` | `#71` | `Pass` | [src/vector/constants.ts](../../src/vector/constants.ts), [src/types/workflows.ts](../../src/types/workflows.ts), [src/types/env.ts](../../src/types/env.ts), [src/config/env.ts](../../src/config/env.ts), and `tests/config-env.test.ts` (moved to `tests/config/config-env.test.ts` in M12; promoted to [tests/config/env.unit.test.ts](../../tests/config/env.unit.test.ts) in M18) verified; direct `AddEpisodeParams` imports updated (`L-08`). |
| `M11` | `#54` | `#56` (`S11.2a`) | Mechanical extraction of `src/auth/scopes.ts` & `src/routes/_shared.ts` | `#71` | `Pass` | [src/auth/scopes.ts](../../src/auth/scopes.ts) imports only `./keys` (zero `src/middleware/` imports); [src/routes/_shared.ts](../../src/routes/_shared.ts) centralizes route helpers (`readJsonBody` tightened in `L-04`). |
| `M11` | `#54` | `#67` (`S11.2b`) | Unified `services/errors.ts` (`toErrorEnvelope` + `parseInput`), MCP `runTool` & parity/sentinel tests | `#71` | `Pass` | [src/services/errors.ts](../../src/services/errors.ts) (importing leaf [src/ai/errors.ts](../../src/ai/errors.ts) per `L-02`) drives both REST and all 15 MCP tools; `tests/e2e/mcp-rest-parity.test.ts` (split under [tests/e2e/](../../tests/e2e/) in M12; error/sentinel cases now in [tests/e2e/mcp-rest-errors-and-sentinel.test.ts](../../tests/e2e/mcp-rest-errors-and-sentinel.test.ts)) covers all 8 `AIProviderError` codes + REST/MCP `depsFactory` throws (`L-06`) + 15-tool/24-route `SECRET_SENTINEL` sweep. |
| `M11` | `#54` | `#57` (`S11.3`) | Consolidate `src/db/types.ts`, `src/db/batch.ts` & deduplicate `normalizeEntityName` | `#71` | `Pass` | [src/db/types.ts](../../src/db/types.ts) (all 11 table interfaces), [src/db/batch.ts](../../src/db/batch.ts), [src/graph/entity-resolution.ts](../../src/graph/entity-resolution.ts), [src/graph/edge-invalidation.ts](../../src/graph/edge-invalidation.ts) (`L-03`), and `tests/db-batch.test.ts` (moved to `tests/db/db-batch.test.ts` in M12; promoted to [tests/db/batch.unit.test.ts](../../tests/db/batch.unit.test.ts) in M18) verified. |
| `M11` | `#54` | `#58` (`S11.4a`) | Split `graphiti.ts` into acyclic domain modules, architecture tests & doc sync | `#71` | `Pass` | [src/services/graphiti.ts](../../src/services/graphiti.ts) is 73 lines (<80, barrel-only); all 9 domain modules <550 lines (max `episodes.ts` 523, `import.ts` 521, `admin.ts` 513 after `L-01`); `tests/architecture-layers.test.ts` (moved to `tests/tooling/architecture-layers.test.ts` in M12; promoted to [tests/tooling/architecture-layers.unit.test.ts](../../tests/tooling/architecture-layers.unit.test.ts) in M18) hardened (`L-05`); [AGENTS.md](../../AGENTS.md) & [docs/architecture-and-design.md](../../docs/architecture-and-design.md) (`L-07`) synced. |
| `M11` | `#54` | `#65` (`S11.4b`) | `input: unknown` services, remove 18 `as never` + Workflow casts & route `try/catch` | `#71` | `Pass` | All 24 services accept `unknown` + `parseInput`; 0 `as never` casts, 0 `as unknown as Workflow` casts, 0 redundant route `try/catch`, 0 `z.coerce` calls; `parseBooleanQuery` & `parseOptionalIntQuery` verified; all 15 literal `server.registerTool(...)` calls preserved in [src/mcp/tools.ts](../../src/mcp/tools.ts). |

---

## 3. Scope & Provenance Table

| Category | Details | Assessment |
| :--- | :--- | :--- |
| **In-Scope Code, Test & Doc Files (`54` files + this audit report)** | `46` files under `src/` (`src/ai/*`, `src/auth/scopes.ts`, `src/config/env.ts`, `src/db/*`, `src/graph/*`, `src/index.ts`, `src/mcp/*`, `src/middleware/*`, `src/routes/*`, `src/search/fts.ts`, `src/services/*`, `src/types/*`, `src/vector/*`, `src/workflows/*`), `5` files under `tests/` (`architecture-layers.test.ts` (moved to [tests/tooling/architecture-layers.unit.test.ts](../../tests/tooling/architecture-layers.unit.test.ts)), `config-env.test.ts` (moved to [tests/config/env.unit.test.ts](../../tests/config/env.unit.test.ts)), `db-batch.test.ts` (moved to [tests/db/batch.unit.test.ts](../../tests/db/batch.unit.test.ts)), `e2e/mcp-rest-parity.test.ts`, `mcp.test.ts` (moved to [tests/mcp/mcp.test.ts](../../tests/mcp/mcp.test.ts) in M12)), and `3` docs ([AGENTS.md](../../AGENTS.md), [docs/architecture-and-design.md](../../docs/architecture-and-design.md), [docs/reference/api-and-mcp.md](../../docs/reference/api-and-mcp.md)) | Exact 1:1 match to Stories `#55`, `#56`, `#67`, `#57`, `#58`, `#65` and approved Stage 2 polish fixes (`L-01` through `L-08`). |
| **Out-of-Scope Files** | None (`0`) | Clean. |
| **Protected / Immutable Files** | `docs/adr/**`, `scripts/**`, `.github/**`, `migrations/**`, `.factory.toml`, `.gitattributes`, `.gitleaksignore`, `.env*`, `*spec*.md` | `0` edits; `100%` `sfa guard` compliant. |
| **Dependencies** | `package.json` & `package-lock.json` untouched | Zero new runtime or dev dependencies. |
| **Merge Commit Messages (`L-09`)** | 6 local factory merge commits in `main..HEAD` contain sandbox worktree paths in commit messages (zero local paths in tracked files) | Resolved cleanly by squash-merging PR `#71` into `main`. |

---

## 4. Before / After Remediation Table (All 9 Stage 1 Findings)

| ID | Severity | Location | Before (Stage 1 @ `1fedb23`) | After (Stage 2 @ `487d4f6`) | Status |
| :--- | :---: | :--- | :--- | :--- | :---: |
| `L-01` | Low | [src/services/admin.ts](../../src/services/admin.ts) | Redundant inline cast on `assertCanMintKey`, unused `type Scope`, and unreachable duplicate `allowedGroupIds` guard block (`543` lines). | Direct `assertCanMintKey(...)` call, removed unused `type Scope` and dead duplicate guard block (`513` lines). | `Fixed` |
| `L-02` | Low | [src/services/errors.ts](../../src/services/errors.ts) | Imported `AIProviderError` via `../ai/provider` barrel instead of leaf `../ai/errors`. | Changed to direct `import { AIProviderError } from "../ai/errors";`. | `Fixed` |
| `L-03` | Low | [src/graph/edge-invalidation.ts](../../src/graph/edge-invalidation.ts) | Kept private `chunkArray` copy and imported `EdgeRecord` from `../db/tenants`. | Imported `chunkArray` from `../db/batch` and `EdgeRecord` from `../db/types`; deleted local `chunkArray`. | `Fixed` |
| `L-04` | Low | [src/routes/_shared.ts](../../src/routes/_shared.ts) | `readJsonBody` caught any error from `c.req.json()` as `400 invalid_json`. | Aligned with `readOptionalJsonBody`: reads `c.req.text()` outside `try` and maps only `err instanceof SyntaxError` to `400 invalid_json`. | `Fixed` |
| `L-05` | Low | `tests/architecture-layers.test.ts` (moved to `tests/tooling/architecture-layers.test.ts` in M12; promoted to [tests/tooling/architecture-layers.unit.test.ts](../../tests/tooling/architecture-layers.unit.test.ts) in M18) | `DYNAMIC_IMPORT_RE` skipped second-arg/template dynamic imports, `.js` fallback appended `.ts` after `.js`, and Rules 3/6 omitted `foundation -> middleware` and `ai/embeddings -> vector/mock`. | Tightened regex and `.js -> .ts` fallback; extended Rules 3 and 6 with synthetic negative tests covering `src/auth/scopes.ts -> src/middleware/auth.ts` and `src/ai/embeddings.ts -> src/vector/mock.js`. | `Fixed` |
| `L-06` | Low | `tests/e2e/mcp-rest-parity.test.ts` (split under [tests/e2e/](../../tests/e2e/) in M12; error/sentinel cases now in [tests/e2e/mcp-rest-errors-and-sentinel.test.ts](../../tests/e2e/mcp-rest-errors-and-sentinel.test.ts)) | Test 9f omitted `400 unsupported_provider` and Test 10c tested `throwingFactoryApp` only on REST. | Added `400 unsupported_provider` to `aiCases` (all 8 `AIProviderErrorCode` values covered) and `POST /mcp` test against `throwingFactoryApp`. | `Fixed` |
| `L-07` | Low | [docs/reference/api-and-mcp.md](../../docs/reference/api-and-mcp.md), [docs/architecture-and-design.md](../../docs/architecture-and-design.md) | `api-and-mcp.md` §3 omitted `400 unsupported_provider`, `404 tool_not_found`, and REST allowlisted fields; `architecture-and-design.md` §1/§7 cited pre-split paths. | Documented `unsupported_provider`, `tool_not_found`, and allowlisted extra fields in §3; updated §1/§7 prose for `src/services/*` and `src/auth/scopes.ts`. | `Fixed` |
| `L-08` | Low | [src/index.ts](../../src/index.ts), [src/workflows/ingest-queue.ts](../../src/workflows/ingest-queue.ts) | Imported `AddEpisodeParams` via `src/workflows/add-episode.ts` compatibility re-export. | Updated both imports to canonical `src/types/workflows.ts`. | `Fixed` |
| `L-09` | Low | `git log main..HEAD` | 6 factory merge commit messages embed sandbox worktree paths (tracked files have zero local paths). | Resolved cleanly by squash-merging PR `#71` into `main`. | `Squash-Merge` |

---

## 5. CI & Verification Matrix

| Check | Environment | Commit | Result | Notes |
| :--- | :--- | :---: | :---: | :--- |
| `npm run verify` (`FG_DIFF_BASE=$(git rev-parse main) FG_REQUIRE_DIFF_BASE=1`) | Cloud sandbox | `487d4f6` | `PASS` (`25s`) | `typecheck`, `lint` (`90` files), `types:check`, `invariants` (`226.0ms`), `invariants:test` (`27/27`), `check:licenses` (`327` packages), `test` (`27/27` files / `177/177` tests) |
| `gitleaks detect --redact --log-opts="main..HEAD"` | Cloud sandbox | `487d4f6` | `PASS` (`166ms`) | `7 commits scanned`, `no leaks found` |
| `CI / Typecheck, Lint, Invariants, Licenses & Tests` | GitHub Actions | `1fedb23` | `PASS` (`54s`) | Re-runs automatically on PR `#71` after Stage 2 push |
| `CI / Secret Scan (Gitleaks)` | GitHub Actions | `1fedb23` | `PASS` (`7s`) | Re-runs automatically on PR `#71` after Stage 2 push |
| `CI / Trivy Vulnerability Scan & SBOM` | GitHub Actions | `1fedb23` | `PASS` (`18s`) | Re-runs automatically on PR `#71` after Stage 2 push |
| `CI / Dependency Vulnerability Audit` | GitHub Actions | `1fedb23` | `PASS` (`19s`) | Re-runs automatically on PR `#71` after Stage 2 push |

---

## 6. Drafted PR Review Comment

```markdown
## Handoff Review Summary (PR #71)

- **Audit Report:** [docs/audits/2026-12-12-pr-71-m11-service-split.md](https://github.com/rkl1975/flaregraph/blob/<audit-commit-sha>/docs/audits/2026-12-12-pr-71-m11-service-split.md)
- **Verdict:** Ready (0 Critical / 0 High / 0 Medium / 0 Open Low; Low polish items `L-01` through `L-08` resolved in `487d4f607a12457e1e244dc003a71a43945395c0`, `L-09` resolved on squash-merge)
- **Traceability:** `#54` (F11), `#55` (S11.1), `#56` (S11.2a), `#67` (S11.2b), `#57` (S11.3), `#58` (S11.4a), `#65` (S11.4b) -> `7/7 Pass`
- **Verification:** `npm run verify` (`typecheck`, `lint`, `types:check`, `invariants`, `27/27` Python tests, `327` licensed packages, `27/27` Vitest files / `177/177` tests) + `gitleaks` (`0` leaks) + independent Victory Audit passed.
```
