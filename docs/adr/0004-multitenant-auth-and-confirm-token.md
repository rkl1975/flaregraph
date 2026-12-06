# ADR-0004: Multi-Tenant API Keys, Edge Zero Trust & Two-Phase confirm_token

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #PENDING_F2
- **Affected Subsystems:** Auth Middleware, Multi-Tenancy, Destructive Guardrails, Logging

---

## 1. Context and Problem Statement

`graphiti-cf` will be accessed over the public internet by MCP agents, scripts, and potentially multiple tenants or projects. Exposed memory graphs and LLM ingestion endpoints risk unauthorized data access, cross-tenant leakage, accidental `clear_graph` wipeouts by AI agents, and runaway LLM spend.

## 2. Decision Drivers

- **Driver 1 (Tenant Isolation):** Cryptographically verify every caller and derive `tenant_id` solely from the server-side API key record.
- **Driver 2 (Agent Safety):** Prevent AI agents from accidentally executing destructive commands (`clear_graph`, bulk deletes, key revocation) in a single unconfirmed tool call.
- **Driver 3 (Defense in Depth):** Support optional Cloudflare Access Service Tokens at the edge before requests even consume Worker invocations.

## 3. Considered Options

1. **Option 1 (Chosen):** Multi-tenant scoped API keys (`SHA-256` hashed in D1 + `timingSafeEqual`), optional Cloudflare Access (`workers_dev = false`), and two-phase `dry_run` -> `HMAC-SHA256` single-use `confirm_token` guardrails for destructive operations.
2. **Option 2:** Single shared static bearer token in Worker secrets with no scopes or confirmation tokens.
3. **Option 3:** Full OAuth 2.1 / OIDC identity provider built into the Worker.

## 4. Decision Outcome

**Chosen option:** **Option 1: Multi-Tenant Scoped API Keys + Optional Cloudflare Access + Two-Phase `confirm_token`**, because it delivers strong multi-tenant isolation, agent-safe destructive guardrails, and zero-trust edge protection with zero extra third-party auth cost.

### Consequences

- **Positive:**
  - Compromised or revoked tenant keys cannot affect other tenants or escalate from `read` to `write`/`admin`.
  - Two-phase `confirm_token` (10-minute TTL, bound to `tenant_id`, `key_id`, `action`, and canonical params hash, atomically consumed in D1) eliminates accidental graph wipes.
  - Structured logger redacts `Authorization`, `CF-Access-Client-Secret`, and key prefixes.
- **Negative / Trade-offs:**
  - Destructive MCP/REST calls require two round trips (`dry_run: true`, then execute with `confirm_token`).
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Enforced at middleware + repository + Vectorize metadata filter layers.
  - **Monthly Cloud / AI Cost Impact:** $0/month (Cloudflare Access is free up to 50 users + Service Tokens).

## 5. Pros and Cons of the Options

### Option 1: Scoped D1 API Keys + Optional Access + Two-Phase `confirm_token`
- **Good, because** it supports multi-tenancy, least-privilege scopes, and safe agent tool calling natively at $0 cost.
- **Bad, because** it requires an initial admin bootstrap step to mint the first tenant key.

### Option 2: Single Static Bearer Token
- **Good, because** implementation is trivial.
- **Bad, because** it cannot isolate tenants, cannot enforce read-only keys, and offers no safeguard against accidental `clear_graph`.

### Option 3: Custom OAuth 2.1 Server
- **Good, because** it supports interactive browser SSO flows.
- **Bad, because** it adds major complexity unnecessary for MCP/API agent clients when Cloudflare Access already handles Zero Trust.

## 6. Verification & Rollback Plan

- **Verification:** Dedicated security test matrix verifying allowed, cross-tenant denied, scope escalation denied, expired token denied, and replayed `confirm_token` denied cases.
- **Rollback / Migration:** Keys can be revoked instantly in D1; `BOOTSTRAP_ADMIN_TOKEN` and `CONFIRM_TOKEN_SECRET` can be rotated via `wrangler secret put`.
