# ADR-0005: Durable Workflow Orchestration for Ingestion & Community Detection

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #17
- **Affected Subsystems:** Cloudflare Workflows, Episode Ingestion, Communities, DLQ

---

## 1. Context and Problem Statement

Graphiti's `add_memory` (`add_episode`) pipeline chains multiple LLM calls (entity extraction, entity resolution, fact/edge extraction, contradiction/invalidation detection), embedding generation, and D1/Vectorize writes. Running this inside a single synchronous Cloudflare Worker request risks exceeding the Free Tier 50-subrequest limit, timing out MCP clients, or leaving partial graph state on transient LLM errors. Similarly, `build_communities` iterates over graph clusters and generates LLM summaries.

## 2. Decision Drivers

- **Driver 1 (Free-Tier Limits):** Stay within 10 ms CPU and 50 subrequests per step on the Cloudflare Free Plan.
- **Driver 2 (Durability & Idempotency):** Retry transient LLM/network errors automatically without duplicating entities or edges.
- **Driver 3 (Observability):** Capture unrecoverable ingestion failures in a queryable D1 Dead-Letter Queue (`ingestion_dlq`) for inspection and replay.

## 3. Considered Options

1. **Option 1 (Chosen):** Cloudflare Workflows (`AddEpisodeWorkflow` and `BuildCommunitiesWorkflow`) with fine-grained `step.do` stages and a D1 `ingestion_dlq` table.
2. **Option 2:** Synchronous execution inside the HTTP/MCP Worker handler.
3. **Option 3:** Cloudflare Queues consumer (requires Workers Paid plan).

## 4. Decision Outcome

**Chosen option:** **Option 1: Cloudflare Workflows + D1 DLQ**, because Workflows are included on the Free Tier, give each `step.do` a fresh 10 ms CPU budget and unlimited wall-clock wait time for LLM calls, and provide built-in retries.

### Consequences

- **Positive:**
  - Minimum-spend Graphiti-tier ingestion: `AddEpisodeWorkflow` uses `content_sha256` dedup, optional `DecisionProvider` noise triage, **single-pass** combined entity+fact extraction via Graphiti-tier `ExtractionProvider` (1 generative LLM call instead of 3), deterministic-first entity resolution (exact normalized name + `>= 0.90` auto-merge / `< 0.72` new, `DecisionProvider` only in `0.72-0.90` band), conditional edge invalidation (`DecisionProvider` only when candidate conflicts exist, out-of-order safe), and chunked steps (`<= 15` entities/step; `<= 5` communities/step in `BuildCommunitiesWorkflow`, keeping adjacency inside D1 to respect the 1 MiB step payload and 50-subrequest Free limits).
  - `BuildCommunitiesWorkflow` and `summarize_saga` are strictly on-demand (zero automatic background LLM spend).
  - Permanent failures land in `ingestion_dlq` (with redacted errors) and replay atomically (`WHERE replayed_at IS NULL` using authoritative DLQ `tenant_id`/`group_id`).
- **Negative / Trade-offs:**
  - Ingestion is eventually consistent (typically a few seconds after `add_memory` returns); direct `add_triplet` remains synchronous for immediate writes.
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** `tenant_id` and `group_id` are passed into immutable Workflow params from the authenticated request context.
  - **Monthly Cloud / AI Cost Impact:** $0/month on Cloudflare Workflows Free Tier.

## 5. Pros and Cons of the Options

### Option 1: Cloudflare Workflows + D1 DLQ
- **Good, because** it is Free Tier compatible, durable, and cleanly isolates each LLM stage.
- **Bad, because** Workflow state retention on Free Tier is 3 days (mitigated by persisting permanent state in D1).

### Option 2: Synchronous Worker Handler
- **Good, because** writes are immediately visible in the same HTTP response.
- **Bad, because** multi-LLM chains frequently hit Free Tier subrequest limits and MCP client timeouts.

### Option 3: Cloudflare Queues
- **Good, because** it provides high-throughput pub/sub buffering.
- **Bad, because** Cloudflare Queues requires the paid Workers plan and lacks multi-step durable checkpointing.

## 6. Verification & Rollback Plan

- **Verification:** Step-level unit tests for each Workflow stage, idempotency tests (re-running same episode UUID), and DLQ capture/replay tests.
- **Rollback / Migration:** Workflow definitions version alongside Worker deploys; failed payloads remain safely in `ingestion_dlq` for replay.
