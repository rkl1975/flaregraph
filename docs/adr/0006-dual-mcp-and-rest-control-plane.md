# ADR-0006: Dual Control Plane: Stateless Streamable HTTP MCP (/mcp) & REST (/v1/*)

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #22
- **Affected Subsystems:** MCP Server, REST API, Observability, Status Diagnostics

---

## 1. Context and Problem Statement

`graphiti-cf` must serve both AI coding/chat agents (Claude, Cursor, Antigravity) using the Model Context Protocol and programmatic clients/scripts (including the OrbStack migration tool and admin operations) using standard REST endpoints, while maintaining compatibility with `getzep/graphiti`'s tool names and payload schemas.

## 2. Decision Drivers

- **Driver 1 (Protocol Parity):** Match `getzep/graphiti`'s MCP tool names (`add_memory`, `search_memory_facts`, `search_nodes`, `add_triplet`, `get_episodes`, `delete_episode`, `get_entity_edge`, `delete_entity_edge`, `get_episode_entities`, `build_communities`, `summarize_saga`, `clear_graph`, `get_status`).
- **Driver 2 (Stateless Edge Fit):** Use Streamable HTTP (`/mcp`) without requiring sticky sessions or long-lived WebSocket/SSE connections on the Free Tier.
- **Driver 3 (Observability):** Enable Workers Logs and Traces (`observability.enabled = true`, `traces.enabled = true`) plus `/v1/status` health and Free Tier quota telemetry.

## 3. Considered Options

1. **Option 1 (Chosen):** Unified Hono TypeScript Worker exposing stateless Streamable HTTP MCP at `/mcp` and REST endpoints at `/v1/*`, both delegating to the same Zod-validated service layer.
2. **Option 2:** Separate Workers for MCP and REST.
3. **Option 3:** Stateful Durable Object MCP sessions (legacy SSE transport).

## 4. Decision Outcome

**Chosen option:** **Option 1: Unified Stateless MCP (`/mcp`) + REST (`/v1/*`) Worker**, because sharing one service layer eliminates schema drift, keeps deployment to a single Worker, and fits Cloudflare's stateless edge model cleanly.

### Consequences

- **Positive:**
  - Single auth middleware, single Zod validation layer, and `WebStandardStreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `405` on `GET`/`DELETE /mcp`) so `/mcp` runs natively on Workers without Node `http`.
  - Full REST parity including `GET /v1/episodes/:uuid/entities`, and destructive ops collect IDs and call `VECTORIZE.deleteByIds()` before removing D1 rows.
  - `/v1/status` returns tenant-scoped D1 counts for `read` keys and reserves exact global `VECTORIZE.describe()` counts for `admin` scope (with coarse capacity warning).
- **Negative / Trade-offs:**
  - Legacy SSE-only MCP clients would need a Streamable HTTP bridge; modern clients (2025/2026 spec) support Streamable HTTP natively.
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Identical API key + scope + `confirm_token` enforcement across both `/mcp` and `/v1/*`.
  - **Monthly Cloud / AI Cost Impact:** $0/month (Workers Logs + Traces included on Free Tier within daily limits).

## 5. Pros and Cons of the Options

### Option 1: Unified Stateless `/mcp` + `/v1/*`
- **Good, because** it guarantees parity between MCP and REST with zero duplicate business logic.
- **Bad, because** it does not support server-initiated push notifications without adding Durable Objects later.

### Option 2: Separate Workers
- **Good, because** blast radius is split.
- **Bad, because** it duplicates bindings, secrets, and deployment pipelines unnecessarily.

### Option 3: Legacy SSE Sessions
- **Good, because** older MCP clients supported SSE.
- **Bad, because** long-lived SSE connections are deprecated in favor of Streamable HTTP and complicate serverless scaling.

## 6. Verification & Rollback Plan

- **Verification:** End-to-end Vitest integration tests exercising both `/mcp` JSON-RPC tool calls and `/v1/*` REST routes against local D1.
- **Rollback / Migration:** Stateless routes can be rolled back atomically via `wrangler rollback`.
