# Handoff Review Report - PR #69 (`M10: CI/CD Hardening & Deterministic Invariant Ratchet`)

- **Reviewed PR:** [rkl1975/flaregraph#69](https://github.com/rkl1975/flaregraph/pull/69) (`feat/m10-ci-cd-hardening-deterministic-invariant-ratchet` -> `main`)
- **Audit Report Path:** `docs/audits/2026-12-12-pr-69-m10-ci-invariants.md`
- **Linked Milestone & Issues:** Milestone `M10` (`#10`) | Epic [#49](https://github.com/rkl1975/flaregraph/issues/49) | Stories [#50](https://github.com/rkl1975/flaregraph/issues/50) (`S10.1a`), [#66](https://github.com/rkl1975/flaregraph/issues/66) (`S10.1b`), [#51](https://github.com/rkl1975/flaregraph/issues/51) (`S10.4`), [#52](https://github.com/rkl1975/flaregraph/issues/52) (`S10.2`), [#53](https://github.com/rkl1975/flaregraph/issues/53) (`S10.3`)
- **Base Commit SHA (`main`):** `93071f9c56d1ee734b47613bc946d1809a415d39`
- **Stage 1 Audited Head Commit SHA:** `26d23a0c45f32b659acd9e59aeb643c10e40872f`
- **Stage 2 Remediation Head Commit SHA:** `6bdfc4635dca45f27aa20fd6dc1d3356fb34123b`
- **Review Panel:** 3 independent sharded read-only Stage 1 reviewers (Provenance & AC Traceability | Security, CI/CD & SQL Ratchet | Tests & Docs Alignment) + independent Stage 2 Victory Audit & Report Verifier
- **Repo Isolation Check:** `VERIFIED` (zero tracked `*spec*.md`, `wrangler.local.jsonc`, `.env*`, or local host paths; immutable `docs/adr/**` untouched)

---

## 1. Merge Readiness Verdict

**Verdict:** `Ready` *(0 Critical, 0 High, 0 Open Medium, 0 Open Low; 13 findings fixed in `6bdfc4635dca45f27aa20fd6dc1d3356fb34123b`, 1 finding `L-01` intentionally retained on branch for PR commit-range Gitleaks and scheduled for cleanup in the post-M10 governance PR)*

All 6 linked GitHub issues (`#49`, `#50`, `#66`, `#51`, `#52`, `#53`) pass full acceptance-criteria traceability. All 7 Medium findings (`M-01` through `M-07`) and 6 code/doc/test Low findings (`L-02` through `L-07`) were resolved in commit `6bdfc4635dca45f27aa20fd6dc1d3356fb34123b` with regression tests and passed the full CI-parity `npm run verify` gate (`27/27` Python unit tests, `327` licensed packages, `24/24` Miniflare Vitest files / `156/156` tests) plus `gitleaks`.

---

## 2. Feature / Stories / Tasks Traceability Table

| Milestone / Feature | Epic | Story / Issue | Tasks / Sub-Issues | PR(s) | Status | Verification / Notes |
| :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| `M10: CI/CD Hardening & Deterministic Invariant Ratchet` | `#49` | `#49` (`F10`) | `#50`, `#66`, `#51`, `#52`, `#53` | `#69` | `Pass` | All ADR-0009 M10 goals delivered; post-M10 `.factory.toml`/`.gitattributes`/`CODEOWNERS`/`.gitleaksignore` governance PR cleanly separated. |
| `M10` | `#49` | `#50` (`S10.1a`) | Migration checksums, wrangler/deploy/gitignore invariants + fixtures | `#69` | `Pass` | [migrations/CHECKSUMS](../../migrations/CHECKSUMS) (`4/4` raw-byte SHA-256 match); [scripts/lint-invariants.py](../../scripts/lint-invariants.py) tracked/local parity, workflow exports, `.gitignore`, block/multi-line `on:` and all-job `deploy.yml` guards (`L-06`), `WITHOUT ROWID` in `src/` (`L-02`), and expanded fixtures (`M-06`, `L-07`) verified. |
| `M10` | `#49` | `#66` (`S10.1b`) | Static SQL `tenant_id` parser, hash-only allowlist, doc/MCP/npm-run & em-dash | `#69` | `Pass` | All 8 hashes in [scripts/tenant-global-allowlist.txt](../../scripts/tenant-global-allowlist.txt) verified 1:1 against live `src/`; hardened builders (`M-01`), parenthesized `OR` + `AND tenant_id = ?` (`M-02`), and multi-statement / set-op / comma-join / quoted-table / unbroken-literal / `.exec` checks (`M-03`) verified with per-line assertions. |
| `M10` | `#49` | `#51` (`S10.4`) | CI-gated `deploy.yml`, `/mcp` + read-only `smoke-test.sh`, Runbook 01 sync | `#69` | `Pass` | [deploy.yml](../../.github/workflows/deploy.yml) `workflow_run` fork/PR/path guards, early `workflow_dispatch` `refs/heads/main` guard (`L-05`), `environment.url` removed alongside `::add-mask::` (`M-04`), env-based `API_KEY` (`L-05`), [smoke-test.sh](../../scripts/smoke-test.sh) multi-event SSE parsing (`L-05`), [01-setup.md](../../docs/runbooks/01-setup.md) synced, and negative/SSE probe tests added (`M-07`). |
| `M10` | `#49` | `#52` (`S10.2`) | Slim `tests/invariants.test.ts` & audit `test_lint_invariants.py` | `#69` | `Pass` | `tests/invariants.test.ts` (moved to `tests/tooling/invariants.test.ts` in M12; `TEST_MIGRATIONS` assertions merged into [tests/db/schema.test.ts](../../tests/db/schema.test.ts) in M18) keeps only Miniflare `TEST_MIGRATIONS` assertions; restored `package.json` runtime Node-DB-driver check and `strip_jsonc` tests (`M-05`) in `scripts/test_lint_invariants.py` (split under [tests/tooling/python/](../../tests/tooling/python/) in M13); `27/27` Python tests pass in `~4.4s`. |
| `M10` | `#49` | `#53` (`S10.3`) | `check-licenses.py`, `verify.mjs`, unified `ci.yml`, docs sync | `#69` | `Pass` | [scripts/check-licenses.py](../../scripts/check-licenses.py) hardened SPDX parser (`L-04`, `327` packages), [scripts/verify.mjs](../../scripts/verify.mjs) Windows-safe `npm_execpath` invocation (`L-06`), unified [ci.yml](../../.github/workflows/ci.yml) running `npm run verify`, and [AGENTS.md](../../AGENTS.md) / [README.md](../../README.md) / [CONTRIBUTING.md](../../CONTRIBUTING.md) / [docs/reference/schema.md](../../docs/reference/schema.md) (`L-03`) synced. |

---

## 3. Scope & Provenance Table

| Category | Details | Assessment |
| :--- | :--- | :--- |
| **In-Scope Code, CI, Test & Doc Files (`19/20` + this audit report)** | [migrations/CHECKSUMS](../../migrations/CHECKSUMS), [scripts/lint-invariants.py](../../scripts/lint-invariants.py), [scripts/tenant-global-allowlist.txt](../../scripts/tenant-global-allowlist.txt), [scripts/check-licenses.py](../../scripts/check-licenses.py), [scripts/verify.mjs](../../scripts/verify.mjs), [scripts/smoke-test.sh](../../scripts/smoke-test.sh), `scripts/test_lint_invariants.py` (split under [tests/tooling/python/](../../tests/tooling/python/) in M13), `scripts/test_smoke_test.py` (moved to [tests/tooling/python/test_smoke_test.py](../../tests/tooling/python/test_smoke_test.py) in M13), `scripts/test_check_licenses.py` (moved to [tests/tooling/python/test_check_licenses.py](../../tests/tooling/python/test_check_licenses.py) in M13), `scripts/test_verify.py` (moved to [tests/tooling/python/test_verify.py](../../tests/tooling/python/test_verify.py) in M13), [.github/workflows/ci.yml](../../.github/workflows/ci.yml), [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml), `tests/invariants.test.ts` (moved to `tests/tooling/invariants.test.ts` in M12; `TEST_MIGRATIONS` assertions merged into [tests/db/schema.test.ts](../../tests/db/schema.test.ts) in M18), [package.json](../../package.json), [AGENTS.md](../../AGENTS.md), [README.md](../../README.md), [CONTRIBUTING.md](../../CONTRIBUTING.md), [docs/runbooks/01-setup.md](../../docs/runbooks/01-setup.md), [docs/reference/schema.md](../../docs/reference/schema.md) | Direct 1:1 match to Stories `#50`, `#66`, `#51`, `#52`, `#53` and approved Stage 2 remediations. |
| **Retained Branch Allowlist (`1/20`)** | [.gitleaksignore](../../.gitleaksignore) lines 3-5 (commit `26d23a0`) | Narrow fingerprints for synthetic test key in historical branch commit `3b57727` (`scripts/test_smoke_test.py`). Intentionally retained during PR `#69` so PR commit-range Gitleaks stays green; scheduled for removal in the post-M10 governance PR after squash-merge (`L-01`). |
| **Protected / Immutable Files** | `docs/adr/**` (`0` edits), `.factory.toml` (`0` edits), `.gitattributes` (`0` edits), `.env*` / `*spec*.md` / `wrangler.local.jsonc` (`0` tracked) | Clean. `scripts/**` and `.github/workflows/**` explicitly authorized for human-supervised M10 PR. |
| **Dependencies** | [package.json](../../package.json) adds 4 scripts (`invariants:test`, `check:licenses`, `verify:fast`, `verify`); `package-lock.json` untouched | Zero new runtime or dev dependencies. |
| **Deliberate Spec Clarifications** | [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) uses `gh api repos/.../git/ref/heads/${SRC_BRANCH}` instead of `git ls-remote` because checkout sets `persist-credentials: false` | Security-positive improvement (works cleanly on both public and private repositories). |

---

## 4. Before / After Remediation Table (All 14 Stage 1 Findings)

| ID | Severity | Location | Before (Stage 1 @ `26d23a0`) | After (Stage 2 @ `6bdfc46`) | Status |
| :--- | :---: | :--- | :--- | :--- | :---: |
| `M-01` | Medium | [scripts/lint-invariants.py](../../scripts/lint-invariants.py) | `_conditions_builder_has_tenant` returned a single bool propagated into CTEs/UNIONs/subqueries, substituted any `${var.join(...)}` (even `.join(' OR ')`), and scanned unstripped SQL comments. | Replaced with `_verified_conditions_builders` returning `set[str]` after comment stripping, validating literal array elements via `_has_valid_tenant_predicate`, and substituting only exact `${<verifiedName>.join(" AND ")}`. | `Fixed` |
| `M-02` | Medium | [scripts/lint-invariants.py](../../scripts/lint-invariants.py) | `WHERE (group_id = ? OR group_id IS NULL) AND tenant_id = ?` falsely failed because recursing on unwrapped term 1 returned immediately on non-tautology `reason`. | Short-circuits immediately only on tautology errors; retains `last_reason` and inspects remaining `AND` terms. Verified passing & failing regression tests. | `Fixed` |
| `M-03` | Medium | [scripts/lint-invariants.py](../../scripts/lint-invariants.py) | Bypass edge cases: multi-statement `;`, comma joins, quoted/schema tables, `EXCEPT`/`INTERSECT`, `tenant_id IN (tenant_id)`, `tenant_id = ${raw}`, string concatenation, and non-`*db` `.exec(var)` receivers. | Added top-level `;` & `EXCEPT`/`INTERSECT` splits, quoted/schema-prefixed/comma-join table extraction, tightened `IN (?)` & predicate regex, `_extract_single_string_literal`, and local-const resolution before `RegExp.exec` skip heuristic. | `Fixed` |
| `M-04` | Medium | [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) | Setting `environment.url: ${{ steps.target.outputs.worker_url }}` alongside `::add-mask::` caused GitHub Actions to emit a secret-skip warning and drop the URL. | Removed `environment.url` while preserving `::add-mask::` on `CLEAN_URL`/`HOST_PART` and `worker_url` output for downstream health/smoke steps (user-approved choice). | `Fixed` |
| `M-05` | Medium | [scripts/lint-invariants.py](../../scripts/lint-invariants.py), `scripts/test_lint_invariants.py` (split under [tests/tooling/python/](../../tests/tooling/python/) in M13) | Slimming `tests/invariants.test.ts` dropped `package.json` runtime `"dependencies"` Node-DB-driver checks and `strip_jsonc` unit tests. | Added `package.json` `"dependencies"` check for `neo4j-driver`/`ioredis`/`falkordb` in `check_local_paths_and_src_imports` plus unit tests for both and `strip_jsonc`. | `Fixed` |
| `M-06` | Medium | `scripts/test_lint_invariants.py` (split under [tests/tooling/python/](../../tests/tooling/python/) in M13) | Missing fixtures for ``FROM ${tbl}``, unscoped CTE/`UNION`, per-line assertions in `src/bad.ts`, gitignored vs force-tracked `wrangler.local.jsonc`, passing `scripts/ok.sh`, and committed `CHECKSUMS` tamper. | Added all fixtures and per-line assertions for all 30 bad SQL lines in `src/bad.ts`, `with_git=True` gitignored vs `git add -f`, `scripts/ok.sh`, and committed `FG_DIFF_BASE` tamper tests. | `Fixed` |
| `M-07` | Medium | `scripts/test_smoke_test.py` (moved to [tests/tooling/python/test_smoke_test.py](../../tests/tooling/python/test_smoke_test.py) in M13) | No negative HTTP probe tests (`clear -> 200`, missing `Allow: POST`, empty `tools: []`, half-set Access env vars) and no SSE `POST /mcp` response test. | Parameterized `SmokeStubServer` and added negative fail-closed tests plus single-event and multi-event SSE tests. | `Fixed` |
| `L-01` | Low | [.gitleaksignore](../../.gitleaksignore) | Lines 3-5 allowlist historical branch commit `3b57727` synthetic smoke key; becomes orphaned after squash-merge. | Intentionally retained on PR `#69` branch (user-approved) so PR commit-range Gitleaks stays green; queued for cleanup in the post-M10 governance PR after squash-merge. | `Deferred (Tracked)` |
| `L-02` | Low | [scripts/lint-invariants.py](../../scripts/lint-invariants.py), `scripts/test_lint_invariants.py` (split under [tests/tooling/python/](../../tests/tooling/python/) in M13) | `AGENTS.md` stated `WITHOUT ROWID` is enforced in both `src/` and `migrations/`, but only `migrations/` was scanned. | Added `WITHOUT_ROWID_RE` scan to `check_sql_and_src_patterns` (deduplicated in `run_all_checks`) with `src/` regression test. | `Fixed` |
| `L-03` | Low | [docs/reference/schema.md](../../docs/reference/schema.md) | Line 42 contained stale `"static scripts/lint-invariants.py check planned for M10"` note. | Updated line 42 to document active `[no-without-rowid]` enforcement in `scripts/lint-invariants.py`. | `Fixed` |
| `L-04` | Low | [scripts/check-licenses.py](../../scripts/check-licenses.py), `scripts/test_check_licenses.py` (moved to [tests/tooling/python/test_check_licenses.py](../../tests/tooling/python/test_check_licenses.py) in M13) | `TOKEN_RE` tokenized `"MIT ORMIT"` as `"MIT OR MIT"`, malformed `OR` / unclosed `(` failed open, and empty `packages` (`checked == 0`) passed. | Tightened `TOKEN_RE`, added `_SpdxParseError` fail-closed parsing, enforced `isinstance(packages, dict)` and `checked > 0`, and added edge-case + CLI tests. | `Fixed` |
| `L-05` | Low | [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml), [scripts/smoke-test.sh](../../scripts/smoke-test.sh) | `workflow_dispatch` production branch guard ran after environment checkout, `smoke-test.sh` received key via `--api-key` CLI argv, and SSE parsing joined all `data:` lines across events. | Added `inputs.environment != 'production' || github.ref == 'refs/heads/main'` in `jobs.deploy.if:`, switched to `API_KEY="$SMOKE_TEST_API_KEY"` env var, and parsed SSE frames per event block/line. | `Fixed` |
| `L-06` | Low | [scripts/lint-invariants.py](../../scripts/lint-invariants.py), [scripts/verify.mjs](../../scripts/verify.mjs) | `check_deploy_workflow_guards` missed `on:\n  - push`, multi-line flow `on: [...]`, `>+`/`|+` scalars, and non-`deploy` jobs; `verify.mjs` spawned `npm.cmd` on Windows Node 22+. | Hardened YAML trigger/job guard inspection for all jobs and block/flow forms, and switched `verify.mjs` to `process.execPath` + `process.env.npm_execpath` when present. | `Fixed` |
| `L-07` | Low | `scripts/test_lint_invariants.py` (split under [tests/tooling/python/](../../tests/tooling/python/) in M13) | Missing minor fixtures for git-diff migration `M`/`D`, `triggers.crons` mismatch, malformed `0002-bad.sql`, missing `jobs.deploy.if:`, and passing fenced bash `npm run`. | Added all 5 targeted fixtures to `scripts/test_lint_invariants.py`. | `Fixed` |

---

## 5. CI & Verification Matrix

| Check | Environment | Commit | Result | Notes |
| :--- | :--- | :---: | :---: | :--- |
| `npm run verify` (`FG_DIFF_BASE=$(git rev-parse main) FG_REQUIRE_DIFF_BASE=1`) | Cloud sandbox | `6bdfc46` | `PASS` | `typecheck`, `lint` (`70` files), `types:check`, `invariants` (`190.7ms`), `invariants:test` (`27/27` in `4.44s`), `check:licenses` (`327` packages), `test` (`24/24` files / `156/156` tests) |
| `gitleaks detect --redact --log-opts="main..HEAD"` | Cloud sandbox | `6bdfc46` | `PASS` (`143ms`) | `7 commits scanned`, `no leaks found` |
| `CI / Typecheck, Lint, Invariants, Licenses & Tests` | GitHub Actions | `26d23a0` | `PASS` (`47s`) | Re-runs automatically on PR `#69` after Stage 2 push |
| `CI / Secret Scan (Gitleaks)` | GitHub Actions | `26d23a0` | `PASS` (`8s`) | Re-runs automatically on PR `#69` after Stage 2 push |
| `CI / Trivy Vulnerability Scan & SBOM` | GitHub Actions | `26d23a0` | `PASS` (`19s`) | Re-runs automatically on PR `#69` after Stage 2 push |
| `CI / Dependency Vulnerability Audit` | GitHub Actions | `26d23a0` | `PASS` (`15s`) | Re-runs automatically on PR `#69` after Stage 2 push |

---

## 6. Drafted PR Review Comment

```markdown
## Handoff Review Summary (PR #69)

- **Audit Report:** [docs/audits/2026-12-12-pr-69-m10-ci-invariants.md](https://github.com/rkl1975/flaregraph/blob/<audit-commit-sha>/docs/audits/2026-12-12-pr-69-m10-ci-invariants.md)
- **Verdict:** Ready (0 Critical / 0 High / 0 Open Medium / 0 Open Low; 13/14 Stage 1 findings fixed in `6bdfc4635dca45f27aa20fd6dc1d3356fb34123b`, `L-01` `.gitleaksignore:3-5` retained for branch commit-range Gitleaks and tracked for post-squash governance cleanup)
- **Traceability:** `#49` (F10), `#50` (S10.1a), `#66` (S10.1b), `#51` (S10.4), `#52` (S10.2), `#53` (S10.3) -> `6/6 Pass`
- **Verification:** `npm run verify` (`typecheck`, `lint`, `types:check`, `invariants`, `27/27` Python tests, `327` licensed packages, `24/24` Vitest files / `156/156` tests) + `gitleaks` (`7` commits, `0` leaks) + independent Victory Audit passed.
```
