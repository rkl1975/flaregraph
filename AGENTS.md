# FlareGraph Agent Orientation

FlareGraph (`flaregraph.dev`) is a Cloudflare-native TypeScript bi-temporal knowledge graph and Stateless Streamable HTTP MCP server (`POST /mcp`) + REST API (`/v1/*`) backed by Workers, Hono, D1, 768-dim Vectorize, Queues, and Workflows. Requires **Node.js 22+** and **Python 3**.

## Commands

```bash
npm run typecheck     # Strict TypeScript check (tsc --noEmit)
npm run lint          # Biome lint & format check (npm run lint:fix to auto-fix)
npm run types         # Regenerate worker-configuration.d.ts (--include-runtime=false)
npm run types:check   # Verify worker-configuration.d.ts matches wrangler.jsonc
npm run invariants    # Deterministic repo invariant checks (scripts/lint-invariants.py)
npm test              # Offline Vitest + Miniflare suite (zero network calls)
npm run dev:local     # Local Wrangler dev server using gitignored wrangler.local.jsonc
npm run deploy:local  # Deploy Worker using gitignored wrangler.local.jsonc
```

## Directory Map

### `src/`
- `src/index.ts`: Worker entrypoint (`fetch`, `queue`, `scheduled`, Workflow class exports, unauthenticated `GET /health`).
- `src/routes/`: Hono REST route handlers (`core.ts`, `synthesis.ts`, `admin.ts`).
- `src/mcp/`: Stateless Streamable HTTP MCP server (`server.ts`) and 15 tool bindings (`tools.ts`).
- `src/services/`: Shared domain services (`graphiti.ts`) invoked by both REST and MCP.
- `src/schemas/`: Zod input/request validation schemas and identifier/payload bounds (`graphiti.ts`).
- `src/types/`: `AppEnv` extending generated `Cloudflare.Env` with runtime secrets (`env.ts`).
- `src/config/`: Feature-flag parser (`flags.ts`: `isFeatureFlagEnabled`).
- `src/observability/`: Structured JSON logger and deterministic secret redaction (`logger.ts`).
- `src/workflows/`: Durable Workflows (`add-episode.ts`, `build-communities.ts`, `reembed-graph.ts`), queue consumer (`ingest-queue.ts`), and cron scheduler (`scheduled-communities.ts`).
- `src/graph/`: Entity resolution, bi-temporal edge invalidation, triplets, and sagas.
- `src/search/`: Hybrid RRF search (`hybrid.ts`), FTS5 sanitizer (`fts.ts`), cycle-safe recursive CTE traversal (`traversal.ts`), and BGE/MMR reranking (`rerank.ts`).
- `src/ai/`: 3-slot pluggable AI adapters (`provider.ts`, `extraction.ts`, `embeddings.ts`, `decisions.ts`, `ssrf.ts`; embeddings are strictly 768-dim).
- `src/auth/`: Keyed `HMAC-SHA256` `fg_` API key hashing and verification (`keys.ts`).
- `src/middleware/`: Auth/Cloudflare Access JWKS verification (`auth.ts`) and structured request logging (`logging.ts`).
- `src/security/`: Two-phase `confirm_token` (`fgct_`, `confirm-token.ts`) and ingest secret/group hygiene (`ingest-hygiene.ts`).
- `src/db/`: D1 repositories for tenants (`tenants.ts`) and `ingestion_dlq` (`dlq.ts`).
- `src/vector/`: 768-dim Vectorize client (`client.ts`) and offline `MockVectorize` (`mock.ts`).

### `tests/`, `migrations/`, `scripts/`, `docs/`
- `tests/`: Offline Miniflare Vitest suite (`*.test.ts`, `workflows/`, `security/`, `e2e/mcp-rest-parity.test.ts`, `helpers/`).
- `migrations/`: Forward-only D1 SQL migrations (`0001_initial.sql` through `0004_query_indexes.sql`).
- `scripts/`: `lint-invariants.py` (stdlib Python 3 ratchet), `migrate-from-orbstack.ts`, and `smoke-test.sh`.
- `docs/`: `architecture-and-design.md`, `client-integration.md` (external MCP/CI setup), `reference/api-and-mcp.md`, `reference/schema.md`, `runbooks/01..03`, and `adr/0001..0009` (immutable accepted ADRs).

## Deterministic Invariants (`scripts/lint-invariants.py`)

Run `npm run invariants` before every commit. The ratchet enforces:
- **No `datetime('now')`** in `src/` or `migrations/` (use JS Unix epoch ms or ISO timestamps).
- **No `INSERT OR REPLACE`** in `src/` or `migrations/` (use `ON CONFLICT ... DO UPDATE` to avoid FTS5/rowid churn).
- **No Node DB drivers in `src/`**: `neo4j-driver`, `ioredis`, and `falkordb` imports are forbidden in `src/` (allowed in `scripts/` only).
- **Forward-only migrations**: Never edit, rename, or delete existing files in `migrations/`; always add `NNNN_<slug>.sql`.
- **`wrangler.jsonc` `env.staging` parity**: Top-level and `env.staging` must match on `vars` keys, `d1_databases`, `vectorize`, `ai`, `workflows` (`-staging` names, same `class_name`), `queues` producers/consumers/DLQs (`-staging` names), and `triggers.crons`.
- **Cloudflare Access lock**: Setting `CF_ACCESS_ENABLED: "true"` (top-level or any `env.*`) requires `workers_dev: false`.
- **GitHub Actions & shell safety**: All `uses:` references in `.github/workflows/*.yml` must be 40-hex SHA-pinned, every workflow needs explicit top-level `permissions:` (no `write-all`), `run-gemini-cli` is forbidden, and all `.sh` files under `scripts/` and `.github/` must pass `bash -n`.
- **No local host paths or tracked specs**: Never write machine user-home paths or `file://` URIs into repo files, keep required `.gitignore` entries intact, and never commit `*spec*.md` or `SPEC.md`.

Additional repository hygiene rule (not yet enforced statically by `scripts/lint-invariants.py`; static check planned for M10 per `ADR-0009`):
- **`wrangler.local.jsonc` hygiene**: Keep tracked `wrangler.jsonc` clean (placeholder `<REPLACE_WITH_*>` D1 IDs, `CF_ACCESS_ENABLED: "false"`, empty Access AUD/domain, no `account_id` or `routes`). Put all real IDs, custom routes, and Access settings in gitignored `wrangler.local.jsonc`.

## Architecture & Testing Rules

- **Shared Domain Services**: Both REST routes (`src/routes/*`) and MCP tools (`src/mcp/tools.ts`) delegate to `src/services/graphiti.ts` so auth, tenant/group isolation, secret hygiene, and two-phase `confirm_token` guardrails stay identical across transports.
- **REST-Only vs MCP Parity Surface**: FlareGraph exposes 24 `/v1/*` routes + `GET /health`. Fifteen routes have 1:1 MCP tool parity; 9 routes are intentionally REST-only: `POST /v1/episodes/batch`, `GET /v1/communities`, and the 7 `/v1/admin/*` operational routes (`tenants`, `keys`, `keys/:id/revoke`, `dlq`, `dlq/:id/replay`, `import`, `reembed`).
- **Adding an MCP Tool**: Implement or reuse the domain service in `src/services/graphiti.ts`, add the tool name to `GRAPHITI_MCP_TOOL_NAMES` and register its schema/handler in `src/mcp/tools.ts`, update `tests/mcp.test.ts` and `tests/e2e/mcp-rest-parity.test.ts`, and document it in `docs/reference/api-and-mcp.md`.
- **Test Harness Overrides (`vitest.config.ts`)**: Vitest runs offline in Miniflare (`remoteBindings: false`) and overrides `FEATURE_INGEST_QUEUE: "false"` (using direct workflow dispatch instead of queue buffering unless a test opts in) plus `CF_ACCESS_ENABLED: "false"`, `TEST_MIGRATIONS`, and synthetic test secrets.

## Do Not Read (Token Budget)

- `package-lock.json`
- Generated `worker-configuration.d.ts` (unless specifically inspecting `Cloudflare.Env` bindings; regenerate via `npm run types` and verify with `npm run types:check`).

## Key Documentation Pointers

- System design & sizing: [`docs/architecture-and-design.md`](docs/architecture-and-design.md)
- REST & 15-tool MCP contract: [`docs/reference/api-and-mcp.md`](docs/reference/api-and-mcp.md)
- Live D1 schema & indexes: [`docs/reference/schema.md`](docs/reference/schema.md)
- Architectural decisions: [`docs/adr/README.md`](docs/adr/README.md) (`ADR-0001` through `ADR-0009`; `ADR-0008` and `ADR-0009` amend earlier immutable ADRs)
- Provisioning & Day-2 ops: [`docs/runbooks/01-setup.md`](docs/runbooks/01-setup.md) and [`docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md`](docs/runbooks/03-cloudflare-deploy-and-troubleshooting.md)
- External MCP client & GitHub Actions setup (not repo contribution): [`docs/client-integration.md`](docs/client-integration.md)
