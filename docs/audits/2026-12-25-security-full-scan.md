# Security Findings Report: Full-Repo Security Scan Triage (2026-12-25)

- **Repository:** `rkl1975/flaregraph` (public)
- **Baseline Commit SHA:** `main` @ `ec1a02a`
- **Date:** `2026-12-25`
- **Source:** Hybrid full-repository `/security-scan` (5 local deterministic tools + 4 parallel read-only AI audit lenses) followed by 3-verifier `/security-triage`
- **Overall Risk:** `Medium`
- **Containment Status:** `Not Required`
- **Tracking PR:** `Pending` (opened on branch `fix/security-full-scan`)
- **Tracking Tickets:** `#180, #181, #182, #183, #184, #185, #186, #187, #188, #189, #190, #191, #192, #193, #194, #195, #196, #197, #198, #199`
- **Document Classification:** `Sanitized (Safe for Repo/PR)`

---

## 1. Executive Summary

A read-only full-repository security scan and independent 3-verifier triage of `rkl1975/flaregraph` at `main` @ `ec1a02a` evaluated 24 AI-lens findings and 111 raw deterministic hits (`gitleaks`, `trivy`, `ruff`, `npm-audit`, `osv-scanner`). Zero Critical or confirmed High vulnerabilities and zero dependency CVEs were found. Twenty findings were confirmed (`2` Medium, `18` Low), one was already fixed on the automated CI path, and eight were dismissed as false positives or intentional documented design. Six findings initially flagged as Medium were re-rated to Low based on bounded blast radius and clean live workflows and queries. GitHub Dependabot, Code Scanning, and Secret Scanning APIs were skipped because those features are disabled on the repository.

- **Confirmed:** `20` (`Critical: 0`, `High: 0`, `Medium: 2`, `Low: 18`)
- **Already Fixed:** `1` (`DISM-004` CI path)
- **Dismissed / False Positive:** `8` (`DISM-001`..`DISM-003`, `DISM-005`..`DISM-009`)

---

## 2. Immediate Containment Actions

None required. No active leaked credentials, public admin endpoints, or unauthenticated write routes were found.

---

## 3. Confirmed Findings

### SEC-001: Concurrent TOCTOU Cross-Group Entity Overwrite & Vectorize Retagging in `addTriplet`

- **Severity:** `Medium`
- **Status:** `Fixed in PR`
- **Location:** [`src/graph/triplet-store.ts`](../../src/graph/triplet-store.ts), [`src/graph/triplets.ts`](../../src/graph/triplets.ts)
- **Category / CWE:** TOCTOU Race Condition / Broken Object-Level Authorization (`CWE-367`, `CWE-639`)
- **GitHub Ticket:** `#180`

**Summary & Fix:** Guarded `entityUpsertSql` with an atomic `group_id` `CASE ... ELSE NULL` abort on conflict, moved `vectorize.upsertRecords` strictly after `db.batch` using a pending `text_sha256` sentinel stamped post-upsert, and guarded edge inserts with `ON CONFLICT(tenant_id, uuid) DO UPDATE ... WHERE edges.group_id != excluded.group_id` plus post-conflict re-verification. Added regression tests in [`tests/graph/triplets.test.ts`](../../tests/graph/triplets.test.ts).

### SEC-002: Redaction Bypasses in `redactText()` and `redactObject()`

- **Severity:** `Medium`
- **Status:** `Fixed in PR`
- **Location:** [`src/observability/redact.ts`](../../src/observability/redact.ts)
- **Category / CWE:** Sensitive Information in Logs (`CWE-532`)
- **GitHub Ticket:** `#181`

**Summary & Fix:** Added 10 omitted credential field names (`apiKey`, `apikey`, `access_token`, `refresh_token`, `client_secret`, `confirmToken`, `cf_access_client_secret`, `set-cookie`, `proxy-authorization`, `x-auth-token`), expanded leading prefix classes for quote/bracket/brace delimiters, added a linear-time JSON-escaped nested key/value pattern, and extended query parameter redaction. Added regression tests in [`tests/observability/redact-and-logger.unit.test.ts`](../../tests/observability/redact-and-logger.unit.test.ts).

### SEC-003: Caller-Supplied Type Hints in System Prompt & Unvalidated DLQ Replay Hints

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/workflows/add-episode-steps.ts`](../../src/workflows/add-episode-steps.ts), [`src/services/dlq.ts`](../../src/services/dlq.ts)
- **Category / CWE:** Direct Prompt Injection (`CWE-77`, `CWE-94`)
- **GitHub Ticket:** `#182`

**Summary & Fix:** Moved `entityTypes` and `edgeTypes` out of `buildExtractionSystemPrompt` into `buildExtractionUserPrompt` under `preferred_entity_types` / `preferred_edge_types` with untrusted-data framing, and enforced `BoundedTypeHintRecordSchema` validation on DLQ replay (`409 dlq_payload_invalid`).

### SEC-004: Unescaped Community/Saga Prompts, Unbounded Community Summary & Missing Framing

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/workflows/build-communities-steps.ts`](../../src/workflows/build-communities-steps.ts), [`src/graph/sagas.ts`](../../src/graph/sagas.ts), [`src/workflows/add-episode-pipeline.ts`](../../src/workflows/add-episode-pipeline.ts), [`src/graph/edge-candidates.ts`](../../src/graph/edge-candidates.ts), [`src/graph/entity-resolution.ts`](../../src/graph/entity-resolution.ts), [`src/ai/decisions/shared.ts`](../../src/ai/decisions/shared.ts)
- **Category / CWE:** Indirect Prompt Injection (`CWE-77`)
- **GitHub Ticket:** `#183`

**Summary & Fix:** Switched community and saga prompts to structured JSON payloads, capped `CommunitySummarySchema.summary` and `summarizeSaga` output at 4,000 characters, and added explicit untrusted-data framing across extraction, synthesis, and decision prompts/instructions.

### SEC-005: Exact Global `vector_count` Restricted to `bootstrap` Admin

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/services/status.ts`](../../src/services/status.ts), [`docs/reference/api-and-mcp.md`](../../docs/reference/api-and-mcp.md)
- **Category / CWE:** Information Exposure / Cross-Tenant Side-Channel (`CWE-200`)
- **GitHub Ticket:** `#184`

**Summary & Fix:** Restricted exact global `vector_count` in `GET /v1/status` and MCP `get_status` strictly to `auth.kind === "bootstrap"` and updated API docs and parity tests.

### SEC-006: Expiring Tenant `admin` Keys Cannot Mint Non-Expiring or Longer-Lived Keys

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/auth/types.ts`](../../src/auth/types.ts), [`src/auth/keys.ts`](../../src/auth/keys.ts), [`src/middleware/auth.ts`](../../src/middleware/auth.ts), [`src/auth/scopes.ts`](../../src/auth/scopes.ts), [`src/services/admin.ts`](../../src/services/admin.ts)
- **Category / CWE:** Credential Lifetime Escalation (`CWE-613`, `CWE-269`)
- **GitHub Ticket:** `#185`

**Summary & Fix:** Propagated `expiresAt` on `AuthContext`, rejected already-past `expires_at` (`400 invalid_input`), and blocked expiring `api_key` principals from minting keys with `null` or later `expires_at` (`403 expiry_exceeded`).

### SEC-007: Outbound AI/JWKS Response Byte Caps & Cloudflare Access JWKS Hardening

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/lib/http.ts`](../../src/lib/http.ts), [`src/ai/embeddings.ts`](../../src/ai/embeddings.ts), [`src/ai/extraction/gemini.ts`](../../src/ai/extraction/gemini.ts), [`src/ai/extraction/openai.ts`](../../src/ai/extraction/openai.ts), [`src/ai/decisions/gemini.ts`](../../src/ai/decisions/gemini.ts), [`src/ai/decisions/openai.ts`](../../src/ai/decisions/openai.ts), [`src/ai/decisions/jev.ts`](../../src/ai/decisions/jev.ts), [`src/auth/cloudflare-access.ts`](../../src/auth/cloudflare-access.ts)
- **Category / CWE:** SSRF Hardening & Unbounded Resource Consumption (`CWE-918`, `CWE-770`)
- **GitHub Ticket:** `#186`

**Summary & Fix:** Added pure leaf bounded-read and capped-stream helpers in `src/lib/http.ts` applied across AI providers and JWKS fetches, plus strict bare-hostname validation, `redirect: "manual"` with 3xx rejection, and a 10s timeout on `fetchJwksForDomain`.

### SEC-008: Secret Pattern Gaps for Encrypted PEMs, PGP Keys, `_`-Prefixed & Colon Bearer Tokens

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/lib/secret-patterns.ts`](../../src/lib/secret-patterns.ts)
- **Category / CWE:** Sensitive Information Exposure (`CWE-532`, `CWE-200`)
- **GitHub Ticket:** `#187`

**Summary & Fix:** Added `PRIVATE KEY BLOCK` support and armor/encryption header handling for truncated PEMs, switched leading `\b` to `(?<![A-Za-z0-9])` on non-PEM token rules, and extended `BEARER_TOKEN_RULE` for colon-delimited segments without capturing trailing prose.

### SEC-009: Recursive Redaction-Marker Checks on Replayed DLQ Secondary Fields & Type Hints

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`src/services/dlq.ts`](../../src/services/dlq.ts)
- **Category / CWE:** Insufficient Verification on Replay (`CWE-532`, `CWE-345`)
- **GitHub Ticket:** `#188`

**Summary & Fix:** Converted `containsRedactionMarker` to a recursive object/array/key/value scan covering all secondary fields when `episodeRow` is absent, and always checking `entityTypes`/`edgeTypes` regardless of `episodeRow` presence (`409 dlq_payload_redacted`).

### SEC-010: Signal Traps (`HUP`, `INT`, `TERM`) for Shell Script Temp-Dir Cleanup

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/heartbeat.sh`](../../scripts/heartbeat.sh), [`scripts/smoke-test.sh`](../../scripts/smoke-test.sh), [`scripts/probe-gemini-decisions.sh`](../../scripts/probe-gemini-decisions.sh), [`scripts/setup-dev.sh`](../../scripts/setup-dev.sh)
- **Category / CWE:** Incomplete Cleanup (`CWE-459`)
- **GitHub Ticket:** `#189`

**Summary & Fix:** Added `HUP` (`129`), `INT` (`130`), and `TERM` (`143`) exit traps alongside `trap cleanup EXIT` across all four shell scripts.

### SEC-011: Normalized `SMOKE_ACCESS_REQUIRED` & Production Empty-Key Fail-Closed

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml)
- **Category / CWE:** Not Failing Securely (`CWE-636`, `CWE-755`)
- **GitHub Ticket:** `#190`

**Summary & Fix:** Trimmed and lowercased `SMOKE_ACCESS_REQUIRED`, rejected values outside `"" | "true" | "false"`, and failed closed when `TARGET_ENV=production` and `SMOKE_TEST_API_KEY` is empty.

### SEC-012: Restrict Manual `staging` Dispatch Refs to `staging` and `main`

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml)
- **Category / CWE:** Incorrect Authorization (`CWE-863`, `CWE-284`)
- **GitHub Ticket:** `#191`

**Summary & Fix:** Restricted manual `workflow_dispatch` `staging` deploys to `refs/heads/staging` or `refs/heads/main` in both `jobs.deploy.if` and the bash guard.

### SEC-013: GitHub Actions Invariant Scanner Blind Spots

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/invariants/github_actions.py`](../../scripts/invariants/github_actions.py), [`scripts/invariants/gh_deploy_guards.py`](../../scripts/invariants/gh_deploy_guards.py)
- **Category / CWE:** CI Guardrail Bypass / Expression Injection (`CWE-78`, `CWE-863`)
- **GitHub Ticket:** `#192`

**Summary & Fix:** Enforced `pull_request_target` bans, `run:` `${{ ... }}` interpolation checks (inline and block-scalar), and `actions/checkout` `persist-credentials: false` across all workflows; triggered deploy guards by `workflow_run` presence; and validated `on.workflow_run.workflows` and `branches`.

### SEC-014: Static D1 `tenant_id` Scoping Invariant Bypasses

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/invariants/sql_tenant/analyzer.py`](../../scripts/invariants/sql_tenant/analyzer.py), [`scripts/invariants/sql_tenant/__init__.py`](../../scripts/invariants/sql_tenant/__init__.py), [`src/services/clear.ts`](../../src/services/clear.ts), [`src/services/groups.ts`](../../src/services/groups.ts), [`src/services/status.ts`](../../src/services/status.ts)
- **Category / CWE:** CI Tenant-Isolation Guardrail Bypass (`CWE-863`, `CWE-639`)
- **GitHub Ticket:** `#193`

**Summary & Fix:** Migrated `clear.ts`, `groups.ts`, and `status.ts` to verified `conditions.join(" AND ")`, removed blind name-based exemptions, added `INSERT ... ON CONFLICT DO UPDATE` guard checking, enforced per-alias `tenant_id` scoping on multi-table joins (with `rowid` handling for external-content FTS5), and matched bracket-notation `prepare`/`exec` calls.

### SEC-015: Leading-Dash Rejection & `--end-of-options` on `FG_DIFF_BASE` Git Calls

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/invariants/common.py`](../../scripts/invariants/common.py), [`scripts/invariants/migrations.py`](../../scripts/invariants/migrations.py), [`scripts/invariants/repo_hygiene.py`](../../scripts/invariants/repo_hygiene.py)
- **Category / CWE:** Argument / Option Injection (`CWE-88`)
- **GitHub Ticket:** `#194`

**Summary & Fix:** Rejected leading-dash and whitespace refs in `git_ref_exists` / `resolve_diff_base` and added `--end-of-options` before revision arguments.

### SEC-016: Enforce `preview_urls: false` & Prod `workers_dev: false` in `wrangler.local.jsonc` Invariants

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/invariants/wrangler_common.py`](../../scripts/invariants/wrangler_common.py), [`scripts/invariants/wrangler_local.py`](../../scripts/invariants/wrangler_local.py)
- **Category / CWE:** Configuration Security Bypass (`CWE-276`, `CWE-16`)
- **GitHub Ticket:** `#195`

**Summary & Fix:** Required `preview_urls: false` under Access lock and unconditionally required `workers_dev: false` and `preview_urls: false` on top-level production in `wrangler.local.jsonc` (preserving optional `workers_dev: true` on non-Access staging).

### SEC-017: Opt-In `--sync-allow-scripts` & Full `npm audit` in `scripts/update-deps.mjs`

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/update-deps.mjs`](../../scripts/update-deps.mjs), [`scripts/lib/deps-planner.mjs`](../../scripts/lib/deps-planner.mjs), [`scripts/lib/deps-planner.d.mts`](../../scripts/lib/deps-planner.d.mts)
- **Category / CWE:** Dependency Lifecycle Script Supply Chain (`CWE-829`, `CWE-1395`)
- **GitHub Ticket:** `#196`

**Summary & Fix:** Switched `npm install` to `--ignore-scripts`, gated `allowScripts` pin rewriting and `npm rebuild` behind `--sync-allow-scripts`, and aligned `npm audit` to `--audit-level=high` across all dependencies.

### SEC-018: Connection and Total Timeouts on `curl` in `scripts/setup-dev.sh`

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/setup-dev.sh`](../../scripts/setup-dev.sh)
- **Category / CWE:** Uncontrolled Resource Consumption (`CWE-400`)
- **GitHub Ticket:** `#197`

**Summary & Fix:** Added `--connect-timeout 15 --max-time 120` to the pinned `gitleaks` download call.

### SEC-019: Path Containment in `scripts/check-licenses.py` & Strict `episode_uuid` Validation in `scripts/heartbeat.sh`

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`scripts/check-licenses.py`](../../scripts/check-licenses.py), [`scripts/heartbeat.sh`](../../scripts/heartbeat.sh)
- **Category / CWE:** Path Traversal / URL Path Injection (`CWE-22`)
- **GitHub Ticket:** `#198`

**Summary & Fix:** Rejected absolute or escaping lockfile paths in `check-licenses.py` before reading `package.json`, and restricted `episode_uuid` in `heartbeat.sh` to `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` excluding `.` and `..`.

### SEC-020: Strict `vars.WORKER_URL` Validation Before Workflow Commands & Outputs

- **Severity:** `Low`
- **Status:** `Fixed in PR`
- **Location:** [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml)
- **Category / CWE:** Workflow Output Injection (`CWE-74`, `CWE-93`)
- **GitHub Ticket:** `#199`

**Summary & Fix:** Rejected CR, LF, and whitespace characters and validated `https://` URL syntax before `::add-mask::` and `$GITHUB_OUTPUT` writes.

---

## 4. Dismissed / False Positives & Already Fixed

- **DISM-001 (`SCAN-019`):** `False Positive` (intentional, documented, contract-tested intra-tenant `403 group_forbidden`; cross-tenant lookups return `404`).
- **DISM-002 (`SCAN-021`):** `False Positive` (tracked `wrangler.jsonc` is an intentional non-deployable open-source template enforced by invariants and ADR-0008).
- **DISM-003 (`SCAN-023`):** `False Positive` (pure JSON API/MCP server with zero HTML responses and API security headers already enabled).
- **DISM-004 (`SCAN-020`):** `Already Fixed` (CI path in `deploy.yml` already passes `API_KEY` via env var; CLI flag retained as intentional manual UX).
- **DISM-005 (`NOISE-001`):** `False Positive` (`gitleaks` hit in historical commit `d95eba9f9a26` was synthetic placeholder test data).
- **DISM-006 (`NOISE-002`):** `False Positive` (valid `.gitleaksignore` suppression for a removed historical synthetic test fixture).
- **DISM-007 (`NOISE-003`):** `False Positive` (`ruff S105` hit on a synthetic local mock token in `tests/tooling/python/test_heartbeat.py`).
- **DISM-008 (`NOISE-004`):** `False Positive` (`ruff S603`/`S607` list-argv `shell=False` calls in `scripts/invariants/`).
- **DISM-009 (`NOISE-005`):** `False Positive` (`ruff S101`/`S603`/`S607` test-only assertions and `shell=False` calls in `tests/tooling/python/`).

---

## 5. Verification & Closure Checklist

- [x] Immediate containment actions verified (none required)
- [x] All 20 confirmed findings tracked in flat GitHub issues (`#180`..`#199`)
- [x] Fixes implemented with regression tests covering allowed and denied paths
- [x] Systemic bug classes guarded by deterministic invariant checks (`scripts/lint-invariants.py`)
- [ ] Full `npm run verify`, `gitleaks protect --staged --no-banner`, and independent read-only security review passed
- [ ] Single PR opened referencing and closing `#180`..`#199`

**Residual Risk / Deferrals:**
GitHub Dependabot, Code Scanning, and Secret Scanning remain disabled on the repository; enabling them in GitHub repository settings is recommended for continuous automated coverage.
