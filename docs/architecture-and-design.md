# FlareGraph Architecture & Design

FlareGraph (`flaregraph.dev`) is a 100% Cloudflare-native TypeScript port of [`getzep/graphiti`](https://github.com/getzep/graphiti). It provides a multi-tenant, bi-temporal knowledge graph backed by Cloudflare Workers, D1, Vectorize, Queues, and Workflows, exposed through a unified Stateless Streamable HTTP MCP server (`/mcp`) and REST API (`/v1/*`).

For individual architectural rationale and trade-offs, see the [Architecture Decision Records (`docs/adr/README.md`)](adr/README.md).

---

## 1. System Topology

```mermaid
flowchart TB
  Clients["MCP Clients (/mcp) & REST Clients (/v1/*)"]
  Access["Cloudflare Access (Zero Trust RS256 JWKS)"]
  Worker["Cloudflare Worker (Hono + Auth + Ingest Hygiene)"]

  Queue["Cloudflare Queue (flaregraph-ingest)"]
  QueueDLQ["Queue Dead Letter (flaregraph-ingest-dlq)"]

  WFEpisode["Workflow: AddEpisodeWorkflow"]
  WFComm["Workflow: BuildCommunitiesWorkflow"]
  WFReembed["Workflow: ReembedGraphWorkflow"]
  Cron["Daily Cron (0 3 * * *)"]

  D1["Cloudflare D1 (SQLite + FTS5 + Iterative BFS + ingestion_dlq)"]
  Vec["Cloudflare Vectorize (768-dim cosine)"]
  AI["3-Slot Pluggable AI (Gemini / Workers AI / OpenAI / Jev / Compat)"]

  Clients --> Access --> Worker
  Worker -->|"POST /v1/episodes, /batch, add_memory"| Queue
  Queue -->|"max_batch_size=10, max_concurrency=3"| WFEpisode
  Queue -->|"after max_retries=5"| QueueDLQ
  Worker -->|"POST /v1/communities/build"| WFComm
  Worker -->|"POST /v1/admin/reembed"| WFReembed
  Cron -->|"FEATURE_SCHEDULED_COMMUNITIES"| WFComm

  Worker -->|"Hybrid Search, Triplets, Admin"| D1
  Worker -->|"768-dim Semantic Query"| Vec
  Worker -->|"Query Embeddings / Rerank"| AI

  WFEpisode --> D1
  WFEpisode --> Vec
  WFEpisode --> AI
  WFComm --> D1
  WFComm --> Vec
  WFComm --> AI
  WFReembed --> D1
  WFReembed --> Vec
  WFReembed --> AI
```

### Runtime & Control Plane
- **Entrypoint (`src/index.ts`):** Exports the Hono HTTP `fetch` handler, the Cloudflare Queue `queue` consumer, the `scheduled` Cron handler, and the three Cloudflare Workflow classes (`AddEpisodeWorkflow`, `BuildCommunitiesWorkflow`, `ReembedGraphWorkflow`).
- **Dual Interface:** Both the REST control plane (`/v1/*`) and the Stateless Streamable HTTP MCP server (`POST /mcp`, 15 tools) delegate to the same acyclic domain services (`src/services/*`, re-exported via `src/services/graphiti.ts`) so validation, error redaction, tenant scoping, and security guardrails are identical across transports.
- **Stateless MCP:** `GET /mcp` and `DELETE /mcp` return `405 Method Not Allowed` with `Allow: POST`. Every `POST /mcp` call is authenticated independently without Durable Object session affinity.

---

## 2. Cloudflare Workers Paid ($5/month) Sizing

Live Cloudflare Workers Observability telemetry shows warm REST calls averaging ~1-10 ms CPU, while cold `/mcp` invocations (MCP SDK + Zod schema parsing + Cloudflare Access RS256 verification) peak near ~28 ms CPU and `AddEpisodeWorkflow` steps average ~19-32 ms CPU. Because Workers Free caps CPU at 10 ms per invocation, **Workers Paid ($5/month)** is the recommended production baseline.

| Subsystem | Cloudflare Binding / Service | Workers Paid ($5/mo) Included Baseline | Design Notes |
| :--- | :--- | :--- | :--- |
| **API & MCP Runtime** | Workers (`src/index.ts`, Hono) | 10M req/mo, 30M CPU-ms/mo, up to 30s CPU/req | Measured ~9.5 ms avg CPU on `fetch`, ~26 ms avg CPU on `AddEpisodeWorkflow` |
| **Graph & Search DB** | D1 (`DB`, `migrations/`) | 25B row reads/mo, 50M row writes/mo, 5 GB storage | Authoritative bi-temporal SQLite + FTS5 + iterative BFS store |
| **Semantic Vectors** | Vectorize (`VECTORIZE`, 768-dim cosine) | 50M queried + 10M stored dimensions/mo | `/v1/status` emits `vector_capacity_warning` (bootstrap only) at 80% of `VECTOR_CAPACITY_LIMIT` (default `20,000,000` vectors for Workers Paid, warning at `16,000,000`) |
| **Durable Ingestion** | Queues (`INGEST_QUEUE` + DLQ) + Workflows | 1M queue ops/mo; Workflows: 500,000 steps/mo + 1 GB-month | Buffers 250+ message bursts, exponential backoff retries, D1 `ingestion_dlq` |
| **AI & Embeddings** | Gemini (`gemini-3.5-flash-lite`, `gemini-embedding-001`, `gemini-decision-2`) + Workers AI (`AI`) | 10,000 Neurons/day free on Workers AI; Gemini billed via Google API | Set all `DEFAULT_*_PROVIDER` vars to `"workers-ai"` for 100% Cloudflare-hosted inference |

---

## 3. Bi-Temporal Graph Data Model (D1)

All graph state lives in Cloudflare D1 with forward-only SQL migrations in `migrations/`:

1. **`0001_initial.sql`**: Core multi-tenant bi-temporal graph schema, FTS5 virtual tables (`entities_fts`, `edges_fts`), `communities`, `sagas`, `tenants`, `api_keys`, `confirm_tokens`, and `ingestion_dlq`.
2. **`0002_groups_registry.sql`**: Per-tenant `groups` registry table (`tenant_id`, `group_id`, `description`, `created_at`) enforcing canonical project namespaces.
3. **`0003_agent_attribution.sql`**: Multi-agent audit columns (`api_keys.label`, `episodes.created_by_key_id`, `episodes.agent_id`).
4. **`0004_query_indexes.sql`**: Composite query and partial indexes for hot `episodes`, `ingestion_dlq`, `communities`, and `episode_entities` access patterns, dropping redundant single-prefix indexes.
5. **`0005_api_key_lineage.sql`**: Adds `api_keys.created_by_key_id` and `idx_api_keys_tenant_creator(tenant_id, created_by_key_id)` for API key minting lineage and revocation impact visibility.
6. **`0006_usage_rate_limits.sql`**: Per-tenant `tenant_usage_counters` (`tenant_id`, `metric`, `window_start`, `used`, `updated_at`) backing atomic daily AI-call and workflow budgets.

### Bi-Temporal Semantics
Every fact edge tracks two independent timelines:
- **Event time (`valid_at`, `invalid_at`):** When the fact became true and when it ceased to be true in the real world.
- **Transaction time (`created_at`, `expired_at`):** When FlareGraph recorded the fact and when it was superseded in the database.

Out-of-order historical episodes are inserted safely: if an incoming fact has an older `valid_at` than an already-active contradictory fact, the historical fact is stored pre-closed (`invalid_at` set) without overwriting newer active state (`src/graph/edge-invalidation.ts`).

### Multi-Tenant & Group Isolation
- Every D1 table and query is strictly scoped by `tenant_id` (derived from the authenticated API key) and `group_id` (canonical lowercase slug `^[a-z0-9_][a-z0-9._-]{0,63}$`).
- Vectorize IDs use a fixed 51-byte deterministic format for canonical lowercase hyphenated UUIDs (`<sha256_16hex(tenant_id)>:<kind>:<uuid_32hex>`) and a disjoint 52-byte hashed namespace (`<sha256_16hex(tenant_id)>:<kind>:h<sha256_32hex(uuid)>`) for non-canonical record UUID strings, with string metadata indexes on `tenant_id`, `group_id`, and `kind`. Separating the namespaces ensures non-canonical IDs can never collide with canonical UUIDs. Legacy pre-`h`-prefix hashed and compact IDs remain resolvable and are cleaned up with tenant/group ownership checks during upsert and delete (SEC-018).
- Once a tenant registers at least one group via `register_group` or `POST /v1/groups` (inserting the first group row requires `admin` scope or an unrestricted key), writes to unregistered `group_id`s fail fast with `400 unknown_group` and return the valid registered list so agents can self-correct.

---

## 4. Durable Ingestion Pipeline & Queue Buffering

To handle high-volume concurrent agent writes (250+ messages in burst) without hitting upstream LLM rate limits or Worker timeouts, ingestion is decoupled across Cloudflare Queues and Cloudflare Workflows:

1. **Ingress & Ingest Hygiene (`src/security/ingest-hygiene.ts`):**
   - Validates `group_id` slug format and optional `groups` registry membership.
   - Enforces strict `source` enum (`text | json | message`), validates JSON payloads, and normalizes whitespace before computing `content_sha256`.
   - Scans content deterministically for leaked credentials (API keys, bearer tokens, private keys, `fg_` tokens) and rejects with `400 secret_detected` before any persistence or AI call.
   - Note: `gcf_` (and `gcfct_`) is the legacy `graphiti-cf` key prefix retained strictly for secret detection and log redaction; newly minted keys use `fg_` and confirm tokens use `fgct_`. <!-- legacy-name-ok -->
   - Returns `202 Accepted` with `episode_uuid` immediately.
2. **Queue Buffer (`src/workflows/ingest-queue.ts`, `FEATURE_INGEST_QUEUE: "true"`):**
   - `POST /v1/episodes`, `POST /v1/episodes/batch` (up to 100 episodes/request), and MCP `add_memory` enqueue payloads to `flaregraph-ingest`; individually oversized serialized payloads that cannot fit the 128 KB Queue message limit dispatch `AddEpisodeWorkflow` directly instead.
   - Consumer settings: `max_batch_size: 10`, `max_batch_timeout: 5`, `max_concurrency: 3`, `max_retries: 5`.
   - Failed deliveries retry with exponential backoff (10s to 300s + up to 20% jitter) and overflow to `flaregraph-ingest-dlq`.
   - Spawns `AddEpisodeWorkflow` using the same deterministic tenant-scoped hash of `episodeUuid` (`deriveIngestWorkflowId`) across both the queue consumer and direct dispatch so duplicate deliveries and retries are idempotent.
3. **`AddEpisodeWorkflow` (`src/workflows/add-episode.ts`):**
   - **Step 1 (Dedup & Triage):** Checks `content_sha256` against existing episodes; optionally runs `ENABLE_NOISE_TRIAGE`.
   - **Step 2 (Single-Pass Extraction):** Extracts structured entities and relational facts in one LLM call (capped at `4096` output tokens).
   - **Step 3 (Deterministic-First Entity Resolution, `src/graph/entity-resolution.ts`):** Matches entities via exact normalized name first, then 768-dim Vectorize cosine similarity bands (`> 0.90` auto-merge, `< 0.72` new entity, invoking `DecisionProvider` only in the ambiguous `0.72-0.90` band).
   - **Step 4 (Conditional Edge Invalidation, `src/graph/edge-invalidation.ts`):** Checks candidate overlapping facts and invalidates superseded edges while preserving out-of-order history.
   - **Step 5 (Persistence & Vector Upsert):** Writes D1 rows (`episodes`, `entities`, `edges`, `episode_entities`) with `created_by_key_id` and `agent_id`, then upserts 768-dim vectors.
   - **DLQ Fallback (`src/db/dlq.ts`):** Unrecoverable workflow failures are captured in D1 `ingestion_dlq` and can be inspected (`GET /v1/admin/dlq`) and replayed (`POST /v1/admin/dlq/:id/replay`).

---

## 5. Hybrid Search & Reciprocal Rank Fusion

`search_memory_facts` (`POST /v1/search/facts`) and `search_nodes` (`POST /v1/search/nodes`) combine three retrieval signals in `src/search/hybrid.ts`:

1. **Vector Semantic Search (`src/vector/client.ts`):** Embeds the query into 768 dimensions and queries Vectorize filtered by `tenant_id`, `group_id`, and `kind`.
2. **Sanitized FTS5 BM25 Search (`src/search/fts.ts`):** Sanitizes user input (`<= 16` tokens, FTS5 operator escaping) and ranks exact/lexical matches via SQLite FTS5.
3. **Cycle-Safe Graph Traversal (`src/search/traversal.ts`):** Runs bounded iterative level-wise BFS with global edge/node deduplication (`<= 3` hops, `<= 200` edges) to expand related entities and edges without path explosion.

Results are fused via **Reciprocal Rank Fusion** (`1 / (60 + rank)`). When `FEATURE_SEARCH_RERANK: "true"`, callers can additionally enable per-request cross-encoder reranking (`CLOUDFLARE_AI_RERANKER_MODEL` = `@cf/baai/bge-reranker-base`) or CPU-bounded Unicode Maximal Marginal Relevance (`mmr`) diversity reranking (`src/search/rerank.ts`).

---

## 6. 3-Slot Pluggable AI Architecture

AI capabilities are split into three independent slots (`src/ai/provider.ts`), configurable globally in `wrangler.jsonc` or per-tenant via D1:

| Slot | Default Provider | Default Model | Supported Providers & Env Vars |
| :--- | :--- | :--- | :--- |
| **Extraction** (`DEFAULT_EXTRACTION_PROVIDER`) | `gemini` | `gemini-3.5-flash-lite` | `gemini` (`GEMINI_EXTRACTION_MODEL`), `workers-ai` (`CLOUDFLARE_AI_EXTRACTION_MODEL` = `@cf/meta/llama-3.3-70b-instruct-fp8-fast`), `openai` (`OPENAI_EXTRACTION_MODEL` = `gpt-5-mini`), `openai-compat` (`OPENAI_COMPAT_BASE_URL` + `ALLOWED_AI_HOSTS` SSRF allowlist) |
| **Embeddings** (`DEFAULT_EMBEDDING_PROVIDER`) | `gemini` | `gemini-embedding-001` | Strictly **768-dim**, `<= 512` tokens, `<= 100`/batch: `gemini` (`GEMINI_EMBEDDING_MODEL`), `workers-ai` (`CLOUDFLARE_AI_EMBEDDING_MODEL` = `@cf/baai/bge-base-en-v1.5`), `openai` (`OPENAI_EMBEDDING_MODEL` = `text-embedding-3-small`) |
| **Decisions** (`DEFAULT_DECISION_PROVIDER`) | `gemini` | `gemini-decision-2` | Calibrated yes/no & choice: `gemini` (`GEMINI_DECISION_MODEL`, 0 output tokens), `workers-ai` (`CLOUDFLARE_AI_DECISION_MODEL` = `@cf/meta/llama-4-scout-17b-16e-instruct`), `jev` (`JEV_DECISION_MODEL`, powered by `@typesafe-ai/sdk` via `TYPESAFE_API_KEY`), `openai` (`OPENAI_DECISION_MODEL` = `gpt-5-mini`) |

Output token caps are enforced by default (`4096` extraction, `1024` text summaries, `256` decisions) to bound latency and cost.

---

## 7. Security & Multi-Tenancy

- **Layered Authentication (`src/middleware/auth.ts`, `src/auth/cloudflare-access.ts`, `src/auth/keys.ts`, `src/auth/scopes.ts`):**
  1. Mandatory **Cloudflare Access** edge gate for deployed Workers (`CF_ACCESS_ENABLED: "false"` only in the tracked `wrangler.jsonc` template for offline tests and local dev; `scripts/lint-invariants.py` requires `"true"` plus non-empty `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD`, `workers_dev: false`, and `preview_urls: false` for both production and `env.staging` in `wrangler.local.jsonc`, with no opt-out) verifying RS256 JWTs against team JWKS (`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`), with `/health` configured as a public bypass app. The flag is parsed case-insensitively with surrounding whitespace ignored, and missing or unrecognized values fail closed with `503`.
  2. **Scoped API Keys (`fg_<key_id>_<secret>`):** Tokens are routed to API key verification only when they match the full key shape; any other token is checked against `BOOTSTRAP_ADMIN_TOKEN`, and a key-shaped `BOOTSTRAP_ADMIN_TOKEN` fails closed with `503 server_misconfigured`. Stored as keyed `HMAC-SHA256` digests using `API_KEY_PEPPER` and verified with `timingSafeEqual`. Keys carry `tenant_id`, `label`, `scopes` (`read`, `write`, `admin`), and optional `allowed_group_ids`.
  3. **Bootstrap Admin Credential:** `BOOTSTRAP_ADMIN_TOKEN` is a full platform admin credential accepted on tenant creation (`POST /v1/admin/tenants`) and tenant-scoped endpoints (with explicit `tenant_id`). Day-to-day clients and CI probes should always use scoped `fg_` API keys instead.
- **Two-Phase Destructive Guardrails (`src/security/confirm-token.ts`):** `delete_episode`, `delete_entity_edge`, `build_communities`, `clear_graph`, `POST /v1/admin/keys/:id/revoke`, and `POST /v1/admin/reembed` require an initial `dry_run: true` call that mints a single-use `fgct_...` `confirm_token` (10-minute Unix ms TTL); episode/edge delete tokens also bind `group_id` and record version fields. Execution deletes Vectorize IDs before removing D1 rows so orphaned vectors cannot leak. Community builds cap entities (5000), active edges (10000), existing communities (500), and summarized clusters (500); episode deletes cap impact at 1000 edges / 1000 entities / 100 sagas; `clear_graph` dry runs use counts only and live clears delete in bounded 500-row chunks.
- **Rate Limits & Tenant Budgets (`src/middleware/rate-limit.ts`, `src/services/usage.ts`):** Workers Rate Limiting bindings throttle `/v1/*` and `/mcp` per client IP before authentication (`ANON_RATE_LIMITER`) and per tenant API key after authentication (`TENANT_RATE_LIMITER`), returning `429 rate_limited` with `Retry-After`. Per-tenant UTC-day budgets (`TENANT_DAILY_AI_CALL_LIMIT`, `TENANT_DAILY_WORKFLOW_LIMIT`) are charged atomically in D1 `tenant_usage_counters` per REST route and per MCP tool call for search, saga summaries, ingestion (batch at maximum fan-out), and admin state changes, returning `429 tenant_budget_exceeded`; client-side 4xx rejections refund their charge and unknown routes are uncharged. Missing limiter bindings fail closed with `503`.
- **SSRF Protection (`src/ai/ssrf.ts`):** Custom `openai-compat` endpoints must match `ALLOWED_AI_HOSTS`; literal private/reserved IPv4/IPv6 and redirects are blocked, and custom non-built-in hostnames are DNS-resolved before fetch with all private/reserved answers rejected (fail-closed on resolution failure). Workers do not support IP pinning, so custom allowlisted hosts remain trusted infrastructure against DNS rebinding.

---

## 8. Feature Flags (`wrangler.jsonc`)

| Flag | Default | Purpose |
| :--- | :--- | :--- |
| `FEATURE_INGEST_QUEUE` | `"true"` | Buffers episode ingestion through Cloudflare Queues (`flaregraph-ingest`) before launching `AddEpisodeWorkflow`. |
| `ENABLE_NOISE_TRIAGE` | `"false"` | Runs a lightweight triage check to skip low-signal episodes before full extraction. |
| `FEATURE_SEARCH_RERANK` | `"false"` | Enables per-request `rerank` (BGE cross-encoder) and `mmr` diversity reranking on search endpoints. |
| `FEATURE_SCHEDULED_COMMUNITIES` | `"false"` | Enables daily Cron (`0 3 * * *`) to run `BuildCommunitiesWorkflow` on stale groups (capped by `SCHEDULED_COMMUNITIES_MAX_GROUPS`, default `5`). |
| `FEATURE_BULK_REEMBED` | `"false"` | Enables two-phase `POST /v1/admin/reembed` and `ReembedGraphWorkflow` (keyset-paginated `<= 50`/step). |
| `CF_ACCESS_ENABLED` | `"false"` in tracked `wrangler.jsonc` (set `"true"` in `wrangler.local.jsonc`) | Parsed case-insensitively with surrounding whitespace trimmed (`"true"` / `"false"`); missing or malformed values fail closed with `503 cf_access_misconfigured`. When `"true"`, requires valid Cloudflare Access JWT headers on all non-`/health` routes (requires `workers_dev: false`). |
| `TENANT_DAILY_AI_CALL_LIMIT` | `"5000"` | Per-tenant UTC-day budget of AI-backed calls (search, saga summaries, each `POST /mcp`). |
| `TENANT_DAILY_WORKFLOW_LIMIT` | `"2000"` | Per-tenant UTC-day budget of state-changing calls (ingestion, triplets, admin mutations; `POST /v1/episodes/batch` charges 100). |
| `VECTOR_CAPACITY_LIMIT` | `"20000000"` | Vectorize vector limit used by `/v1/status` and `get_status` to emit the bootstrap-only `vector_capacity_warning` at 80% (default `16,000,000` for Workers Paid; lower to e.g. `6510` for custom/Free caps). |

---

## 9. Source Layout

| Directory | Responsibility |
| :--- | :--- |
| `src/index.ts` | Worker entrypoint (`fetch`, `queue`, `scheduled`, Workflow exports) |
| `src/routes/` | Hono REST route handlers (`core.ts`, `synthesis.ts`, `admin.ts`) and shared route helpers (`_shared.ts`, including `createServiceRouter`) |
| `src/mcp/` | Stateless Streamable HTTP MCP server (`server.ts`) and 15 tool bindings (`tools.ts`) |
| `src/services/` | Acyclic shared domain services (`errors.ts`, `runtime.ts`, `groups.ts`, `status.ts`, `episodes.ts`, `episode-delete.ts`, `search.ts`, `edges.ts`, `synthesis.ts`, `admin.ts`, `dlq.ts`, `clear.ts`, `reembed.ts`, `import.ts`) and compact re-export barrel (`graphiti.ts`, with selective `groups.ts`/`runtime.ts` exports) used by both REST and MCP |
| `src/schemas/` | Shared domain-aligned Zod request/input validation schemas and payload/identifier bounds (`primitives.ts`, `core.ts`, `synthesis.ts`, `admin.ts`) |
| `src/types/` | Worker environment bindings (`env.ts`: `AppEnv` extending generated `Cloudflare.Env`) and shared workflow payload/step types (`workflows.ts`) |
| `src/config/` | Typed runtime environment, feature-flag (`isFeatureFlagEnabled`), and numeric config parsers (`env.ts`) |
| `src/observability/` | Structured JSON logger (`logger.ts`) and deterministic secret redaction (`redact.ts`) |
| `src/workflows/` | Cloudflare Workflows (`add-episode.ts`, `add-episode-pipeline.ts`, `add-episode-steps.ts`, `build-communities.ts`, `build-communities-pipeline.ts`, `build-communities-steps.ts`, `reembed-graph.ts`, `reembed-graph-pipeline.ts`), queue consumer (`ingest-queue.ts`), cron scheduler (`scheduled-communities.ts`) |
| `src/graph/` | Extraction schema & text helpers (`extraction-schema.ts`, `text.ts`), entity store & resolution (`entity-store.ts`, `entity-resolution.ts`), bi-temporal edge invalidation (`edge-store.ts`, `fallback-entities.ts`, `edge-candidates.ts`, `edge-invalidation.ts`), triplets (`triplet-validation.ts`, `triplet-store.ts`, `triplets.ts`), community clustering (`communities.ts`), and sagas (`sagas.ts`) |
| `src/search/` | Shared scope/filter/sort helpers (`common.ts`), D1 hydration & BM25 stripping (`hydrate.ts`), hybrid RRF search (`hybrid.ts`), FTS5 sanitizer (`fts.ts`), iterative level-wise BFS traversal (`traversal.ts`), BGE/MMR reranking (`rerank.ts`) |
| `src/ai/` | 3-slot AI provider adapters (`errors.ts`, `structured-output.ts`, `extraction.ts` + `extraction/{types,gemini,openai,workers-ai}.ts`, `embeddings.ts`, `decisions.ts` + `decisions/{types,shared,gemini,jev,openai,workers-ai}.ts`, `provider.ts`, `http.ts`, `ssrf.ts`) |
| `src/auth/`, `src/middleware/`, `src/security/` | Auth types (`types.ts`), HMAC API key auth (`keys.ts`), transport-agnostic scope guards (`scopes.ts`), CF Access JWKS verification (`cloudflare-access.ts`), layered auth middleware (`auth.ts`), security headers (`security-headers.ts`), structured logging (`logging.ts`), `confirm_token` (`confirm-token.ts`), and ingest secret hygiene (`ingest-hygiene.ts`) |
| `src/db/`, `src/vector/` | Canonical D1 row types (`types.ts`), D1 batch helpers (`batch.ts`), import SQL statement builders (`import-statements.ts`), tenant/API-key/scoped-record/DLQ repositories (`tenants.ts`, `api-keys.ts`, `scoped-records.ts`, `dlq.ts`), and 768-dim vector constants (`constants.ts`) and Vectorize client (`client.ts`) |
| `src/lib/` | Zero-dependency pure leaf utilities using only Web APIs and JS stdlib (`crypto.ts`, `canonical-json.ts`, `secret-patterns.ts`, `collections.ts`, `http.ts`) |
