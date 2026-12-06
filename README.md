# graphiti-cf

A 100% Cloudflare-native TypeScript port of [`getzep/graphiti`](https://github.com/getzep/graphiti) built for **Cloudflare Workers**, **Hono**, **D1** (SQLite + FTS5 + cycle-safe recursive CTEs), **768-dim Vectorize**, **Cloudflare Workflows**, a **3-slot pluggable AI layer**, and a unified **Stateless Streamable HTTP MCP (`/mcp`) + REST (`/v1/*`)** control plane.

Designed to run at **$0/month on the Cloudflare Free Tier** (zero local Docker/OrbStack RAM and zero exposed database ports) with a clean **$5/month Workers Paid** upgrade path as your memory graph grows.

---

## Key Capabilities

- **Bi-Temporal Knowledge Graph (D1):** Preserves `valid_at`, `invalid_at`, `created_at`, and `expired_at` across episodes, entity nodes, relational fact edges, `episode_entities` (`MENTIONS`) provenance, communities, and sagas. Out-of-order historical facts are inserted pre-closed without overwriting newer active facts.
- **Hybrid Search with RRF:** Combines 768-dim Vectorize semantic similarity, sanitized D1 FTS5 BM25 keyword search (`<= 16` tokens), and cycle-safe `WITH RECURSIVE` graph traversal (`<= 3` hops, `<= 200` rows) via Reciprocal Rank Fusion (`1 / (60 + rank)`).
- **Durable Minimum-Spend Workflows:**
  - `AddEpisodeWorkflow`: `content_sha256` deduplication, optional noise triage, single-pass entity + fact extraction, deterministic-first entity resolution (exact normalized match -> Vectorize cosine bands, invoking `DecisionProvider` only in `0.72-0.90`), conditional out-of-order-safe edge invalidation, chunked steps, and D1 Dead-Letter Queue (`ingestion_dlq`) capture/replay.
  - `BuildCommunitiesWorkflow`: Strictly on-demand seeded Label Propagation clustering and chunked (`<= 5`/step) community summarization.
  - **Optional Feature-Flagged Enhancements (all default `"false"` in `wrangler.jsonc`):**
    - `FEATURE_SEARCH_RERANK`: Enables per-request `rerank` (`@cf/baai/bge-reranker-base`) and CPU-bounded Unicode `mmr` diversity reranking on `search_memory_facts` and `search_nodes`.
    - `FEATURE_SCHEDULED_COMMUNITIES`: Enables the daily Cron (`0 3 * * *`) handler to enqueue `BuildCommunitiesWorkflow` for stale groups (fair per-tenant round-robin, capped by `SCHEDULED_COMMUNITIES_MAX_GROUPS`, default `5`).
    - `FEATURE_BULK_REEMBED`: Enables `POST /v1/admin/reembed` (two-phase `dry_run -> confirm_token`) and `ReembedGraphWorkflow` (keyset-paginated `<= 50`/step re-embedding across entities, edges, and communities).
- **3-Slot Pluggable AI Architecture:**
  - `EmbeddingProvider` (strictly 768-dim, `<= 512` tokens, `<= 100`/batch): `workers-ai` (default `@cf/baai/bge-base-en-v1.5`), `gemini` (`gemini-embedding-001`), `openai` (`text-embedding-3-small`).
  - `ExtractionProvider`: `gemini` (default `gemini-2.5-flash` / `gemini-3.5-flash-lite`), `openai` (`gpt-4.1-mini`), `workers-ai` (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), or SSRF-allowlisted `openai-compat`.
  - `DecisionProvider` (calibrated yes/no & choice): `workers-ai` (default `@cf/meta/llama-3.1-8b-instruct-fp8-fast` + `@cf/baai/bge-reranker-base`), `jev` (`@typesafe-ai/sdk`), `gemini` (`gemini-decision-1`), `openai` (`gpt-4.1-mini`).
- **Multi-Tenant Security & Guardrails:**
  - Strict `tenant_id` + `group_id` isolation across D1 and 51-byte Vectorize IDs (`<sha256_16hex(tenant_id)>:<kind>:<uuid_32hex>`).
  - Keyed `HMAC-SHA256` API keys (`gcf_<key_id>_<secret>`) verified with `timingSafeEqual`, strict separation of `BOOTSTRAP_ADMIN_TOKEN` from tenant-scoped `admin` keys, and optional Cloudflare Access RS256 JWKS verification (`CF_ACCESS_ENABLED`).
  - Two-phase destructive guardrails (`dry_run: true` -> single-use `confirm_token` with 10-minute integer Unix ms TTL) that delete Vectorize IDs before removing D1 rows.

---

## Architecture & Free Tier ($0/month) Sizing

```text
  MCP Clients (/mcp) & REST Clients (/v1/*)
                     |
                     v
   Cloudflare Worker (Hono + Auth + CF Access)
     |-- /v1/episodes, /v1/communities/build --> Cloudflare Workflows
     |                                            |-- AddEpisodeWorkflow
     |                                            '-- BuildCommunitiesWorkflow
     |-- /v1/search/*, /v1/triplets, /mcp   --> D1 (SQLite + FTS5 + CTE)
     |                                       '-> Vectorize (768-dim cosine)
     '-- Pluggable AI Slots                  --> Workers AI / Gemini / OpenAI / Jev
```

| Subsystem | Cloudflare Binding / Service | Free Tier ($0/mo) Baseline | Paid Upgrade Path ($5/mo Workers Paid) |
| :--- | :--- | :--- | :--- |
| **API & MCP Runtime** | Workers (`src/index.ts`, Hono) | 100k req/day, 10 ms CPU/req (Workflow offloading keeps handlers ~1-3 ms) | 10M req/mo included, up to 30s CPU/req |
| **Graph & Search DB** | D1 (`DB`, `migrations/0001_initial.sql`) | 500 MB/DB, 5M row reads/day, 100k row writes/day | 25B row reads/mo, 50M row writes/mo included |
| **Semantic Vectors** | Vectorize (`VECTORIZE`, 768-dim cosine) | 5M stored dimensions (~6,510 vectors at 768-dim); `/v1/status` emits `vector_capacity_warning` at 80% | 10M queried dimensions/mo included; scales cleanly beyond 6,510 vectors |
| **Durable Ingestion** | Workflows (`ADD_EPISODE_WORKFLOW`, `BUILD_COMMUNITIES_WORKFLOW`) | Included on Free Tier (3-day Workflow state retention; permanent state in D1) | 10M steps/mo included, extended state retention |
| **Default AI / Embeddings** | Workers AI (`AI`) + optional external APIs | 10,000 Neurons/day free; external Gemini, OpenAI, or Jev keys optional via Worker secrets | Usage-based Neurons beyond 10k/day; external AI billed by provider |

---

## Local Development & Offline Verification

Requires **Node.js 22+** and **Python 3**.

```bash
# Install dependencies
npm ci

# Generate Cloudflare Worker binding types from wrangler.jsonc
npm run types

# Run offline test suite (Vitest + @cloudflare/vitest-plugin, remoteBindings: false, zero network calls)
npm test

# Run strict TypeScript check (tsc --noEmit)
npm run typecheck

# Run Biome lint & format check
npm run lint

# Run deterministic repository invariant checks (< 1s)
npm run invariants

# Start local Wrangler dev server
npm run dev
```

All tests run offline inside Miniflare using D1 migrations (`migrations/`), an in-memory `MockVectorize` binding, and deterministic AI mocks (`remoteBindings: false`).

---

## Production & Staging Deployment Quickstart

Full step-by-step instructions live in [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md) and [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md) (covering Cloudflare account pinning, Vectorize metadata indexes, Zero Trust Access `/health` Bypass, WAF Rate Limiting, `X-Request-Id` log correlation, and `wrangler tail`).

### 1. Provision D1 & 768-Dim Vectorize Resources

Create production and staging D1 databases and Vectorize indexes, then replace `<REPLACE_WITH_D1_ID>` and `<REPLACE_WITH_STAGING_D1_ID>` in `wrangler.jsonc`:

```bash
# Production
npx wrangler d1 create graphiti-cf-db
npx wrangler vectorize create graphiti-cf-vec --dimensions=768 --metric=cosine

# Staging
npx wrangler d1 create graphiti-cf-db-staging
npx wrangler vectorize create graphiti-cf-vec-staging --dimensions=768 --metric=cosine
```

### 2. Apply Forward-Only D1 Migrations

```bash
# Production
npx wrangler d1 migrations apply graphiti-cf-db --remote

# Staging
npx wrangler d1 migrations apply graphiti-cf-db-staging --env staging --remote
```

### 3. Configure Worker Secrets

Required core secrets (use independent random 32+ byte values):

```bash
# Production (add --env staging for staging)
npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN
npx wrangler secret put API_KEY_PEPPER
npx wrangler secret put CONFIRM_TOKEN_SECRET
```

Optional AI provider secrets (depending on your active `DEFAULT_*_PROVIDER` configuration in `wrangler.jsonc` or per-tenant config):

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put OPENAI_COMPAT_API_KEY
npx wrangler secret put TYPESAFE_API_KEY
```

### 4. Deploy & Smoke Test

```bash
# Validate Worker bundle without deploying
npx wrangler deploy --dry-run
npx wrangler deploy --env staging --dry-run

# Deploy staging or production
npx wrangler deploy --env staging
npx wrangler deploy

# Verify /health (200), unauthenticated /v1/status (401), and authenticated /v1/status (200)
WORKER_URL="https://<your-worker>" API_KEY="gcf_<key_id>_<secret>" bash scripts/smoke-test.sh
```

### 5. Bootstrap a Tenant & API Key

```bash
# 1. Create a tenant (requires BOOTSTRAP_ADMIN_TOKEN)
curl -sS -X POST "https://<your-worker>/v1/admin/tenants" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"id":"personal","name":"Personal Graph"}'

# 2. Mint a scoped API key (raw gcf_... key is returned once)
curl -sS -X POST "https://<your-worker>/v1/admin/keys" \
  -H "Authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"tenant_id":"personal","scopes":["read","write","admin"],"allowed_group_ids":null}'
```

### 6. Optional: Migrate from Local OrbStack (Neo4j / FalkorDB)

Use the standalone CLI migrator (`scripts/migrate-from-orbstack.ts`) with `--dry-run` and `--resume` support. See [`docs/runbooks/02-orbstack-migration.md`](docs/runbooks/02-orbstack-migration.md) for Neo4j and FalkorDB flags.

---

## MCP Client Configuration & Control Plane

`graphiti-cf` serves a **Stateless Streamable HTTP MCP server** at `POST /mcp` (`GET /mcp` and `DELETE /mcp` return `405 Method Not Allowed` with `Allow: POST`). Clients must send `Accept: application/json, text/event-stream` and a scoped Bearer token (`gcf_...`).

Example Streamable HTTP MCP client configuration:

```json
{
  "mcpServers": {
    "graphiti-cf": {
      "url": "https://<your-worker>/mcp",
      "headers": {
        "Authorization": "Bearer gcf_<key_id>_<secret>",
        "Accept": "application/json, text/event-stream"
      }
    }
  }
}
```

### Exposed MCP Tools (`13` Tools)

| Category | Tools |
| :--- | :--- |
| **Ingestion & Synthesis** | `add_memory` (async Workflow), `add_triplet` (sync), `build_communities` (async Workflow), `summarize_saga` |
| **Search & Retrieval** | `search_memory_facts`, `search_nodes`, `get_episodes`, `get_episode_entities`, `get_entity_edge`, `get_status` |
| **Two-Phase Destructive** | `delete_episode`, `delete_entity_edge`, `clear_graph` (`dry_run: true` -> `confirm_token`) |

### REST Endpoints (`/v1/*` & `/health`)

- **Health & Diagnostics:** `GET /health` (unauthenticated), `GET /v1/status`
- **Episodes & Triplets:** `POST /v1/episodes`, `GET /v1/episodes`, `GET /v1/episodes/:uuid/entities`, `DELETE /v1/episodes/:uuid`, `POST /v1/triplets`
- **Search & Edges:** `POST /v1/search/facts`, `POST /v1/search/nodes`, `GET /v1/edges/:uuid`, `DELETE /v1/edges/:uuid`
- **Communities & Sagas:** `POST /v1/communities/build`, `GET /v1/communities`, `POST /v1/sagas/:name/summarize`
- **Admin & Graph Ops:** `POST /v1/graph/clear`, `POST /v1/admin/tenants`, `POST /v1/admin/keys`, `POST /v1/admin/keys/:id/revoke`, `GET /v1/admin/dlq`, `POST /v1/admin/dlq/:id/replay`, `POST /v1/admin/import`

See [`docs/reference/api-and-mcp.md`](docs/reference/api-and-mcp.md) for full schemas, headers, and status codes.

---

## Documentation & Architecture Decision Records

- **Setup & Deployment Runbook:** [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md)
- **OrbStack Migration Runbook:** [`docs/runbooks/02-orbstack-migration.md`](docs/runbooks/02-orbstack-migration.md)
- **API & MCP Reference:** [`docs/reference/api-and-mcp.md`](docs/reference/api-and-mcp.md)
- **Architecture Decision Records ([`docs/adr/README.md`](docs/adr/README.md)):**
  - [`ADR-0001`](docs/adr/0001-cloudflare-native-runtime-and-storage.md): Cloudflare-Native TypeScript Runtime & Storage Architecture
  - [`ADR-0002`](docs/adr/0002-bitemporal-graph-schema-d1.md): Bi-Temporal Graph Data Model & SQLite D1 Schema
  - [`ADR-0003`](docs/adr/0003-768-dim-ai-provider-contract.md): 768-Dim Cross-Provider AI & Embedding Adapter Contract
  - [`ADR-0004`](docs/adr/0004-multitenant-auth-and-confirm-token.md): Multi-Tenant API Keys, Edge Zero Trust & Two-Phase `confirm_token`
  - [`ADR-0005`](docs/adr/0005-durable-workflows-and-dlq.md): Durable Workflow Orchestration for Ingestion & Community Detection
  - [`ADR-0006`](docs/adr/0006-dual-mcp-and-rest-control-plane.md): Dual Control Plane: Stateless Streamable HTTP MCP (`/mcp`) & REST (`/v1/*`)
  - [`ADR-0007`](docs/adr/0007-cicd-security-and-testing.md): 6-Check CI/CD Security Suite, Invariant Ratchet & 3-Tier Testing
