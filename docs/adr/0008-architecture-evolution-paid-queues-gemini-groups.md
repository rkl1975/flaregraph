# ADR-0008: Architecture Evolution (Workers Paid, Queues, Gemini Defaults, Groups & Open-Source Hygiene)

- **Status:** `Accepted`
- **Date:** 2026-12-12
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #64, Epic #44
- **Affected Subsystems:** Runtime, Storage, FinOps, AI Providers, Ingestion Queues, Auth/Tenancy, MCP Control Plane, CI/CD
- **Amends (Without Mutating Immutable ADRs):** `ADR-0001`, `ADR-0002`, `ADR-0003`, `ADR-0004`, `ADR-0005`, `ADR-0006`, `ADR-0007`

---

## 1. Context and Problem Statement

Between initial design (`2026-12-06`, recorded in `ADR-0001`-`ADR-0007`) and the open-source `flaregraph` Apache-2.0 release (`2026-12-07`), the production system evolved across five dimensions:

1. Live Cloudflare Workers Observability telemetry showed cold `/mcp` requests peaking near ~28 ms CPU and `AddEpisodeWorkflow` steps averaging 19-32 ms CPU, exceeding the 10 ms Free Tier CPU ceiling (`ADR-0001`).
2. High-volume concurrent agent bursts (250+ episodes) required decoupled queue buffering via Cloudflare Queues (`flaregraph-ingest` + DLQ), and scheduled communities plus bulk re-embedding shipped as feature-flagged Workflows (`ADR-0005`).
3. Production defaults shifted from Workers AI to the Gemini 3-slot lineup (`gemini-3.5-flash-lite`, `gemini-embedding-001`, `gemini-decision-1`) while retaining Workers AI, OpenAI, Jev (`@typesafe-ai/sdk`), and allowlisted `openai-compat` (`ADR-0003`).
4. The project was renamed from `graphiti-cf` to `flaregraph`, API keys moved from `gcf_` to `fg_` (retaining `gcf_`/`gcfct_` for legacy secret detection and log redaction), D1 schema expanded with `0002_groups_registry.sql`, `0003_agent_attribution.sql`, and `0004_query_indexes.sql` (`ADR-0002`), and MCP expanded from 13 to 15 tools (`register_group`, `list_groups`) (`ADR-0004`, `ADR-0006`).
5. The repository moved from private to public Apache-2.0, requiring strict separation between placeholder tracked `wrangler.jsonc` and gitignored `wrangler.local.jsonc` (`ADR-0007`).

Because `Accepted` ADRs (`0001`-`0007`) are immutable historical records, this ADR codifies the live architectural baseline so contributors and AI agents have an authoritative decision record without mutating prior ADRs.

## 2. Decision Drivers

- **Driver 1 (Production Reliability):** Eliminate 10 ms CPU ceiling failures on cold MCP/Workflow invocations and buffer burst ingestion safely.
- **Driver 2 (Open-Source Hygiene):** Keep real Cloudflare account IDs, D1 UUIDs, custom routes, and Access AUDs strictly out of tracked Git history.
- **Driver 3 (Historical Integrity):** Preserve `ADR-0001`-`ADR-0007` unchanged while eliminating contradictory architectural guidance for humans and AI agents.

## 3. Considered Options

1. **Option 1 (Chosen):** Leave `ADR-0001`-`ADR-0007` immutable and publish `ADR-0008` as the formal superseding baseline across runtime tier, Queues, AI defaults, `fg_` keys, `groups` registry, 15 MCP tools, and `wrangler.local.jsonc` separation.
2. **Option 2:** Edit `ADR-0001`-`ADR-0007` in place (violates ADR immutability and erases why original Free Tier choices were made).
3. **Option 3:** Document changes only in `README.md` and `docs/architecture-and-design.md` (leaves `docs/adr/` contradicting production).

## 4. Decision Outcome

**Chosen option:** **Option 1: Superseding Baseline ADR (`ADR-0008`)**, locking in the current live architecture:

- **Runtime & FinOps (amends `ADR-0001`):** Standardize on **Cloudflare Workers Paid ($5/month per account)** for 30s CPU headroom and included per-account resource pools (D1, Vectorize 50M queried + 10M stored dimensions/mo, Queues 1M ops/mo, Workflows 500k steps/mo + 1 GB-month storage), with zero Docker/RAM footprint.
- **D1 Schema & Indexes (amends `ADR-0002`):** Extend the bi-temporal D1 schema with forward-only migrations `0002_groups_registry.sql`, `0003_agent_attribution.sql`, and `0004_query_indexes.sql` (adding composite query/partial indexes and dropping redundant single-prefix indexes).
- **3-Slot AI Defaults & Bulk Re-Embed (amends `ADR-0003`):** Default to Gemini (`gemini-3.5-flash-lite` extraction, 768-dim `gemini-embedding-001` embeddings, `gemini-decision-1` decisions), with Workers AI (`@cf/baai/bge-base-en-v1.5`, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/meta/llama-4-scout-17b-16e-instruct`), OpenAI (`gpt-5-mini`, `text-embedding-3-small`), Jev (`@typesafe-ai/sdk` via `TYPESAFE_API_KEY`), and SSRF-allowlisted `openai-compat` as pluggable backends. `ReembedGraphWorkflow` (`FEATURE_BULK_REEMBED`) is implemented and supported. The unread `VECTOR_DIMENSIONS` Wrangler var is retired in favor of the single `768` constant in source (`M9`/`M11`).
- **Identity, Groups & Attribution (amends `ADR-0004`):** Canonical project name is `flaregraph`; minted API keys use `fg_` and confirm tokens use `fgct_` (`gcf_`/`gcfct_` remain recognized strictly as legacy secret/redaction patterns). Tenants may register canonical namespaces in `groups` (`0002_groups_registry.sql`, failing fast with `400 unknown_group`), and episodes record `created_by_key_id` + `agent_id` (`0003_agent_attribution.sql`).
- **Queue-Buffered Ingestion & Scheduled Communities (amends `ADR-0005`):** Enable `FEATURE_INGEST_QUEUE: "true"` via Cloudflare Queues (`flaregraph-ingest` + `flaregraph-ingest-dlq`) feeding idempotent `AddEpisodeWorkflow` instances; support opt-in daily Cron (`0 3 * * *`) scheduled community builds (`FEATURE_SCHEDULED_COMMUNITIES`).
- **15-Tool MCP Surface (amends `ADR-0006`):** Register 15 Stateless Streamable HTTP MCP tools (the original 13 plus `register_group` and `list_groups`) backed by `GRAPHITI_MCP_TOOL_NAMES`.
- **Open-Source Config Separation (amends `ADR-0007`):** Repository is public Apache-2.0. Tracked `wrangler.jsonc` keeps placeholder `<REPLACE_WITH_*>` D1 IDs, empty `CF_ACCESS_AUD`, `CF_ACCESS_ENABLED: "false"`, and zero `account_id`/`routes`; real deployment config lives exclusively in gitignored `wrangler.local.jsonc`.

### Consequences

- **Positive:**
  - Agents and contributors reading `docs/adr/` immediately see the live baseline and why it superseded the v0 Free Tier design.
  - Zero risk of leaking account IDs, D1 UUIDs, or Access AUDs into public Git history.
- **Negative / Trade-offs:**
  - Operators maintain a local gitignored `wrangler.local.jsonc` alongside tracked `wrangler.jsonc`; mitigated by `dev:local`/`deploy:local` scripts and optional local parity linting in `ADR-0009`.
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Strengthened by `groups` registry enforcement, `agent_id` audit trail, and strict `wrangler.local.jsonc` hygiene.
  - **Monthly Cloud / AI Cost Impact:** $5/month Cloudflare Workers Paid baseline (per account, shared across staging + prod) plus usage-based external AI calls (or within Cloudflare Workers AI's 10,000 Neurons/day free allowance if switched to Workers AI, billed per Neuron above that allowance).

## 5. Pros and Cons of the Options

### Option 1: Superseding Baseline ADR (`ADR-0008`)
- **Good, because** it preserves historical immutability while giving a single authoritative amendment record.
- **Bad, because** readers opening an older ADR directly must also check `docs/adr/README.md` to see `ADR-0008`.

### Option 2: Mutate `ADR-0001`-`ADR-0007` In Place
- **Good, because** each older file would reflect today's state.
- **Bad, because** mutating `Accepted` ADRs violates governance invariants and erases architectural history.

### Option 3: Docs-Only Updates Without an ADR
- **Good, because** fewer files to maintain.
- **Bad, because** `docs/adr/` would remain permanently out of sync with production and mislead AI agents.

## 6. Verification & Rollback Plan

- **Verification:** `docs/adr/README.md` indexes `ADR-0008` as amending `0001`, `0003`-`0007`; `docs/architecture-and-design.md` and `docs/runbooks/01-setup.md` / `03-cloudflare-deploy-and-troubleshooting.md` align with `ADR-0008` in Milestone `M9`.
- **Rollback / Migration:** Documentation-only architectural record; revertible via standard Git revert without runtime impact.
