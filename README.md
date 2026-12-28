# FlareGraph (`flaregraph.dev`)

**Persistent, time-aware memory for AI agents, hosted entirely on Cloudflare.**

## What Is FlareGraph?

AI coding agents and assistants forget everything when a chat ends, when context compacts, or when you switch tools (like moving between Antigravity, Claude Code, and Cursor). FlareGraph solves that by giving your agents a shared, searchable long-term memory.

Whenever an agent saves a note, architectural decision, or preference, FlareGraph automatically extracts the people, projects, tools, and relationships into a knowledge graph. Unlike a flat vector database, FlareGraph tracks **when** each fact became true and **when** it was replaced by a newer decision, so your agents always get current context without losing history.

Under the hood, FlareGraph is a 100% Cloudflare-native TypeScript port of [`getzep/graphiti`](https://github.com/getzep/graphiti) built on **Cloudflare Workers**, **Hono**, **D1** (SQLite + FTS5 + iterative BFS), **768-dim Vectorize**, **Cloudflare Queues**, **Cloudflare Workflows**, and a **3-slot pluggable AI layer**, exposed via a unified **Stateless Streamable HTTP MCP (`/mcp`) + REST (`/v1/*`)** control plane.

Designed for **Cloudflare Workers Paid ($5/month)** (zero local Docker/OrbStack RAM, zero exposed DB ports, and 30s per-invocation CPU headroom for MCP/Zod + durable Workflows).

---

## Highlights

- **Bi-Temporal Knowledge Graph (D1):** Tracks `valid_at`, `invalid_at`, `created_at`, and `expired_at` across episodes, entities, fact edges, communities, and sagas with out-of-order historical safety.
- **Hybrid Search + RRF:** Combines 768-dim Vectorize semantic search, sanitized D1 FTS5 BM25 keyword search, and iterative level-wise BFS graph traversal with global deduplication via Reciprocal Rank Fusion (plus optional BGE/MMR reranking).
- **Queue-Buffered Durable Workflows:** Buffers 250+ message bursts through Cloudflare Queues (`flaregraph-ingest` + DLQ) into idempotent `AddEpisodeWorkflow`, `BuildCommunitiesWorkflow`, and `ReembedGraphWorkflow` pipelines with a D1 `ingestion_dlq`.
- **3-Slot Pluggable AI:** Independently configure `ExtractionProvider` (`gemini-3.5-flash-lite`), `EmbeddingProvider` (strictly 768-dim, `gemini-embedding-001`), and `DecisionProvider` (`gemini-decision-2`), with Cloudflare Workers AI, OpenAI, Jev, and SSRF-allowlisted `openai-compat` backends.
- **Multi-Tenant Security & Hygiene:** Strict `tenant_id` + `group_id` isolation, optional `groups` registry (`400 unknown_group`), deterministic secret rejection (`400 secret_detected`), keyed `HMAC-SHA256` API keys (`fg_...`), multi-agent attribution (`created_by_key_id` + `agent_id`), mandatory Cloudflare Access RS256 verification for deployed Workers, Worker rate limits plus per-tenant daily AI/workflow budgets, and two-phase `confirm_token` destructive guardrails.
- **Dual Control Plane & GitHub Actions Ready:** 15 Stateless Streamable HTTP MCP tools at `POST /mcp` and a full REST API at `/v1/*`, ready to integrate directly into GitHub Actions (auto-recording merged PRs, releases, or CI agent runs) and cloud sandboxes with repo-scoped API keys.

---

## FlareGraph vs. Upstream Graphiti

| Capability | FlareGraph (`flaregraph.dev`) | Upstream `getzep/graphiti` |
| :--- | :--- | :--- |
| **Hosting & Cost** | 100% serverless on **Cloudflare Workers Paid ($5/mo)** (D1 + Vectorize + Queues + Workflows); zero Docker/RAM | Python server + always-on graph DB (Neo4j, FalkorDB, or Neptune) in Docker or paid cloud hosting |
| **Cloud & Remote Agents** | Native global HTTPS edge endpoint (`POST /mcp` + `/v1/*`); stateless for GitHub Actions, Workers, and cloud sandboxes with no tunnels | Localhost by default; remote/cloud agents require self-hosting, VPNs, or tunnels |
| **Multi-User & Project Isolation** | Hard `tenant_id` per user/team, project-based `group_id` registry (`400 unknown_group`), per-key `allowed_group_ids`, and `agent_id` attribution | Namespace separation primarily via `group_id` strings; bring-your-own auth/tenancy |
| **Burst Ingestion & Durability** | Cloudflare Queues (250+ bursts) -> step-retried Cloudflare Workflows -> replayable D1 DLQ | In-process async ingestion; caller manages queuing and retries |
| **AI Cost Control** | 3 independent AI slots (Extraction, 768-dim Embeddings, 0-output-token Decisions) + deterministic-first entity resolution | LLM calls coupled across extraction and resolution |
| **Autonomous Agent Guardrails** | Blocks leaked secrets (`400 secret_detected`) + two-phase `dry_run` -> `confirm_token` deletes | Application-level responsibility |
| **Graph Traversal Depth** | Iterative level-wise BFS with global deduplication up to **3 hops** (parity with upstream `MAX_SEARCH_DEPTH = 3`) | BFS up to **3 hops** (`MAX_SEARCH_DEPTH = 3`) |

> **When upstream Graphiti still wins:** Multi-million-node graph analytics requiring native Cypher queries directly in Neo4j/FalkorDB.

---

## Multi-User, Project-Based & Cloud + Local Topology

```mermaid
flowchart LR
  subgraph Local["Local Agents"]
    AGY["Antigravity (shared key + agent_id)"]
    CC["Claude Code / Cursor (per-tool key)"]
  end

  subgraph Cloud["Cloud & CI Agents"]
    GHA["GitHub Actions Bot (repo-scoped key)"]
    CFW["Cloudflare Workers / Sandboxes"]
  end

  FG["FlareGraph Edge (CF Access + Worker + Queue + Workflows)"]

  subgraph Tenants["Hard Multi-User & Project Isolation (D1 + Vectorize)"]
    T1["Tenant: Alice -> projects: personal, app-a, app-b"]
    T2["Tenant: Team-X -> projects: api, web, infra"]
  end

  AGY & CC & GHA & CFW --> FG --> T1 & T2
```

---

## Architecture Overview

```text
  MCP Clients (/mcp) & REST Clients (/v1/*)
                     |
                     v
   Cloudflare Access + Worker (Hono + Auth + Ingest Hygiene)
     |-- /v1/episodes, /batch, add_memory --> Cloudflare Queue --> AddEpisodeWorkflow
     |-- /v1/communities/build, /reembed  --> BuildCommunities / ReembedGraph Workflows
     |-- /v1/search/*, /v1/triplets, /mcp --> D1 (SQLite + FTS5 + BFS) + Vectorize (768-dim)
     '-- 3-Slot Pluggable AI              --> Gemini / Workers AI / OpenAI / Jev / Compat
```

See [`docs/architecture-and-design.md`](docs/architecture-and-design.md) for full topology, Cloudflare Workers Paid ($5/mo) sizing telemetry, bi-temporal schema details, ingestion queue tuning, feature flags, and module layout.

---

## Local Development & Offline Verification

Requires **Node.js 24.19+** and **Python 3**. All tests run offline with zero network calls across two Vitest projects: fast pure-TypeScript `unit` suites in Node and Workers/D1 `workers` suites in Miniflare (`remoteBindings: false`).

```bash
npm ci
npm run verify:fast     # Fast local gate: typecheck, lint, types:check, invariants, invariants:test, test:unit
npm run verify          # Full CI-parity gate (+ check:licenses + full offline test suite)
npm run types           # Regenerate worker-configuration.d.ts (--include-runtime=false)
npm run types:check     # Verify worker-configuration.d.ts is up to date
npm run check:licenses  # Verify dependency SPDX license allowlist
npm run test:unit       # Fast pure-TypeScript Node unit suites
npm run test:workers    # Offline Miniflare Workers/D1 integration suites
npm run test:related    # Run suites covering specific files (e.g. npm run test:related -- src/routes/core.ts)
npm test                # Full offline Vitest suite (Node unit + Miniflare workers projects)
npm run dev:local       # Targets --env="" (production flaregraph-vec); use --env staging for interactive remote dev
```

Offline verification uses `npm run verify` / `npm test`. Because `npm run dev:local` passes `--env=""` (production `flaregraph-vec`), interactive remote `wrangler dev` MUST target `--env staging` (`flaregraph-vec-staging`) or a dedicated dev index, never `--env=""` production `flaregraph-vec`.

For Cloudflare provisioning (D1, Vectorize, Queues, secrets, Access, staging/production deploys, and tenant bootstrap), see [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md).

---

## Connecting AI Agents & GitHub Actions (MCP, REST & Hooks)

Point any Streamable HTTP MCP client at `POST /mcp` with a scoped `fg_...` key:

```json
{
  "mcpServers": {
    "flaregraph": {
      "serverUrl": "https://<your-worker>/mcp",
      "headers": {
        "Authorization": "Bearer fg_<key_id>_<secret>",
        "Accept": "application/json, text/event-stream"
      }
    }
  }
}
```

For full local and cloud configuration (global `AGENTS.md` / `CLAUDE.md` memory prompts, `flaregraph-memory.md` rules, automatic `PostToolUse`/`Stop` milestone checkpoint hooks, `/remember` skill, and multi-agent `agent_id` attribution), see [`docs/client-integration.md`](docs/client-integration.md). For step-by-step **GitHub Actions** setup (repo-scoped keys, secrets, and auto-recording merged PRs), see [`docs/client-integration.md#7-github-actions--cloud-agents`](docs/client-integration.md#7-github-actions--cloud-agents).

---

## Documentation Index

| Document | Contents |
| :--- | :--- |
| [`AGENTS.md`](AGENTS.md) | Contributor & AI coding agent cold-start guide: commands, directory map, deterministic invariants, REST/MCP parity, and test overrides |
| [`docs/architecture-and-design.md`](docs/architecture-and-design.md) | System topology, Workers Paid ($5/mo) sizing, D1 bi-temporal model, queue/workflow ingestion, hybrid search, AI slots, security, and feature flags |
| [`docs/client-integration.md`](docs/client-integration.md) | Connecting client AI agents & GitHub Actions to FlareGraph: MCP setup, `agent_id` attribution, memory rules, checkpoint hooks, and `/remember` skill |
| [`docs/reference/api-and-mcp.md`](docs/reference/api-and-mcp.md) | Complete REST (`/v1/*`, `/health`) and MCP (`/mcp`, 15 tools) schemas, headers, and status codes |
| [`docs/reference/schema.md`](docs/reference/schema.md) | Live D1 SQLite schema (`0001`-`0006`), timestamp representations, composite `(tenant_id, ...)` keys, FTS5 rowid triggers, and active/dropped indexes |
| [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md) | Step-by-step Cloudflare D1, Vectorize, Queues, secrets, and tenant/key provisioning |
| [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md) | Account pinning, Vectorize metadata indexes, Zero Trust Access `/health` bypass, log correlation, and `wrangler tail` |
| [`docs/adr/README.md`](docs/adr/README.md) | Architecture Decision Records (`ADR-0001` through `ADR-0010`) |
