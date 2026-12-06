# ADR-0007: 6-Check CI/CD Security Suite, Invariant Ratchet & 3-Tier Testing

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #2, Epic #27
- **Affected Subsystems:** CI/CD, Security Scanning, Testing, Staging

---

## 1. Context and Problem Statement

Because `graphiti-cf` handles private personal/multi-tenant memory graphs and API secrets, regressions in tenant isolation, leaked credentials, edited D1 migrations, or broken deployments would be high impact. We need fast, deterministic CI/CD guardrails tailored to a private TypeScript Cloudflare Workers repository without unnecessary AI PR review overhead.

## 2. Decision Drivers

- **Driver 1 (Security & Supply Chain):** Catch leaked secrets, vulnerable npm packages, and misconfigured GitHub Actions permissions automatically before merge.
- **Driver 2 (Deterministic Hygiene):** Enforce invariants (migration immutability, shell syntax, docs references) in <1s with zero AI token spend.
- **Driver 3 (Safe Deploys):** Validate changes offline (Vitest pool), on an isolated `staging` Worker, and with post-deploy `/health` verification + auto-rollback.

## 3. Considered Options

1. **Option 1 (Chosen):** 6-check GitHub Actions suite (`gitleaks`, `npm audit` + license allowlist check, `tsc` + Biome + `scripts/lint-invariants.py`, `trivy` filesystem/SBOM scan, `Dependabot`, and `staging -> main` deploy with `/health` probe + `wrangler rollback`), excluding `run-gemini-cli` PR review; paired with 3-tier testing (`@cloudflare/vitest-plugin` with `remoteBindings: false` + injected `MockVectorize`, security/tenant test matrix, and isolated `env.staging` Worker with explicit `d1_databases`, `vectorize`, `ai`, `vars`, and staging-suffixed `workflows`).
2. **Option 2:** Minimal CI (`tsc` + `vitest` only) with manual local `wrangler deploy`.
3. **Option 3:** 7-check suite including automated `run-gemini-cli` PR review.

## 4. Decision Outcome

**Chosen option:** **Option 1: 6-Check Security Suite + Deterministic Invariant Ratchet + 3-Tier Testing**, per user preference to maximize deterministic security and test coverage while omitting automated Gemini PR review.

### Consequences

- **Positive:**
  - Every PR is scanned for secrets, CVEs, lint/type errors, and invariant violations in under 2 minutes.
  - `staging` Worker uses isolated D1 and Vectorize bindings so production memory graphs are never touched during testing.
  - Failed `/health` probes trigger automatic `wrangler rollback`.
- **Negative / Trade-offs:**
  - Requires configuring scoped `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in GitHub Environments (`staging` and `production`).
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Security test matrix blocks PR merges if any cross-tenant or `confirm_token` check regresses.
  - **Monthly Cloud / AI Cost Impact:** $0/month (within GitHub Actions free private-repo minutes and Cloudflare Free Tier).

## 5. Pros and Cons of the Options

### Option 1: 6-Check Suite + Invariant Ratchet + 3-Tier Testing
- **Good, because** it provides defense-in-depth CI/CD with zero ongoing AI token cost.
- **Bad, because** initial setup includes configuring GitHub Environments and staging D1/Vectorize bindings.

### Option 2: Minimal CI + Manual Deploy
- **Good, because** setup takes 5 minutes.
- **Bad, because** secret leaks, edited migrations, or broken deploys are easy to miss.

### Option 3: 7-Check Suite with Gemini PR Review
- **Good, because** it adds automated AI code review comments.
- **Bad, because** the user explicitly opted out of automated Gemini PR review for this repository.

## 6. Verification & Rollback Plan

- **Verification:** Run `scripts/lint-invariants.py`, `npm test`, and `npm run lint` locally and in CI on PR #1 and all subsequent PRs.
- **Rollback / Migration:** Workflows and `wrangler.jsonc` are versioned in Git; failed deploys automatically invoke `wrangler rollback`.
