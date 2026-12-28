# `flaregraph` REST API & MCP Reference

This reference covers authentication, scopes, two-phase destructive confirmation tokens, all REST endpoints (`/health`, `/v1/*`), and the stateless Streamable HTTP MCP server (`/mcp`).

---

## 1. Authentication, Scopes & Security Headers

### Security Headers & Request Correlation

Every response (including `/health`, `/v1/*`, and `/mcp`) includes:
- `Cache-Control: no-store`
- `X-Content-Type-Options: nosniff`
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`

Every `/v1/*` and `/mcp` response also returns an `X-Request-Id` header matching the structured JSON `http_request_completed` log entry in Cloudflare Workers Logs.

### Credential Types (`Authorization: Bearer <token>`)

All `/v1/*` and `/mcp` routes require `Authorization: Bearer <token>`. (`GET /health` is unauthenticated.)

1. **Platform Bootstrap Admin (`BOOTSTRAP_ADMIN_TOKEN`):**
   - Any Bearer token that does not match the full API key shape (`fg_<16 hex>_<43 base64url>`) is verified against `BOOTSTRAP_ADMIN_TOKEN` using SHA-256 + constant-time comparison, so bootstrap tokens may start with `fg_`. A configured `BOOTSTRAP_ADMIN_TOKEN` that itself matches the API key shape is ambiguous and fails closed with `503 server_misconfigured` on every authenticated request.
   - Grants `kind: "bootstrap"`, `keyId: "bootstrap"`, scopes `["read", "write", "admin"]`, and `allowedGroupIds: null`.
   - **Exclusive capability:** Required for `POST /v1/admin/tenants` and for minting keys for arbitrary tenants.
   - **Target tenant resolution:** When calling tenant-scoped endpoints with `BOOTSTRAP_ADMIN_TOKEN`, supply `tenant_id` (query param or JSON body depending on the endpoint). On `POST /v1/admin/keys/:id/revoke` and `POST /v1/admin/dlq/:id/replay`, if `tenant_id` is omitted, the Worker resolves it from the target D1 row. Missing `tenant_id` returns `400`; unknown tenant returns `404`.
2. **Tenant-Scoped API Keys (`fg_<key_id>_<secret>`):**
   - Verified in D1 via `HMAC-SHA256(API_KEY_PEPPER, rawKey)` and constant-time comparison.
   - Fails `401` if malformed, unknown, revoked (`revoked_at IS NOT NULL`), or expired (`expires_at <= nowMs`).
   - Strictly bound to the key's `tenant_id` (`403 tenant_forbidden` if attempting to target another tenant).
   - **Scopes:**
     - `read`: Read/search/status endpoints and tools.
     - `write`: Ingestion (`add_memory`), `add_triplet`, `summarize_saga`, and single-item deletes (`delete_episode`, `delete_entity_edge`).
     - `admin`: Grants all `read` and `write` permissions for the tenant, plus `build_communities` (`POST /v1/communities/build`), `/v1/graph/clear`, `/v1/admin/keys`, `/v1/admin/keys/:id/revoke`, `/v1/admin/dlq`, `/v1/admin/dlq/:id/replay`, `/v1/admin/import`, and `/v1/admin/reembed`. Cannot call `POST /v1/admin/tenants` (`403 bootstrap_required`) and does not receive global `vector_count` or `vector_capacity_warning` in `/v1/status` (`bootstrap` only).
   - **`allowed_group_ids`:**
     - `null`: All groups permitted for the tenant.
     - `[]` (empty array): All group-scoped endpoints and tools are denied (`403`).
     - `["g1", ...]`: Access is restricted to the listed `group_id` values across all reads, searches, writes, and UUID-only lookups (`get_episode_entities`, `get_entity_edge`, `delete_episode`, `delete_entity_edge`). UUID lookups for records in unreadable groups are filtered out in SQL, so an unreadable UUID is indistinguishable from a missing one (`404` or empty result); writes to an explicitly forbidden `group_id` still return `403 group_forbidden`.

### Cloudflare Access Layer (`CF_ACCESS_ENABLED`)

Cloudflare Access is mandatory for deployed production and staging Workers: `scripts/lint-invariants.py` rejects a `wrangler.local.jsonc` whose top-level or `env.staging` `CF_ACCESS_ENABLED` is not `"true"` with non-empty `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD`, `workers_dev: false`, and `preview_urls: false`. The tracked `wrangler.jsonc` template keeps `"false"` and empty Access values only for offline tests and local development.

`CF_ACCESS_ENABLED` is parsed case-insensitively with surrounding whitespace trimmed and accepts only `"true"` or `"false"`; missing or unrecognized values fail closed with `503 cf_access_misconfigured`. When enabled (`"true"`), the Worker additionally requires `Cf-Access-Jwt-Assertion` on `/v1/*` and `/mcp`, verifying the `RS256` signature against `https://<CF_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, `iss`, `aud` (`CF_ACCESS_AUD`), `exp`, and `nbf`. Missing/misconfigured Access env vars return `503`; missing/invalid JWT returns `401`.

### Rate Limits & Tenant Daily Budgets

- **Per-client-IP limiter (`ANON_RATE_LIMITER`, 600 requests / 60 s):** Applied to every `/v1/*` and `/mcp` request before authentication, keyed by `CF-Connecting-IP`, so invalid-credential floods are throttled before D1 key lookups.
- **Per-key limiter (`TENANT_RATE_LIMITER`, 300 requests / 60 s):** Applied after authentication, keyed by tenant and key id (`bootstrap` included).
- Both return `429 rate_limited` with `Retry-After: 60`. A missing binding fails closed with `503 server_misconfigured`.
- **Tenant daily budgets (UTC day, D1 `tenant_usage_counters`):** Tenant API keys are charged before the handler runs. MCP calls are charged per JSON-RPC tool: `search_memory_facts`, `search_nodes`, and `summarize_saga` charge 1 `ai_calls` unit; `add_memory`, `add_triplet`, `delete_episode`, `delete_entity_edge`, `build_communities`, `clear_graph`, and `register_group` charge 1 `workflows` unit; read-only MCP tools charge no budget. REST `POST /v1/search/facts`, `POST /v1/search/nodes`, and `POST /v1/sagas/:name/summarize` charge 1 `ai_calls` unit against `TENANT_DAILY_AI_CALL_LIMIT` (default `5000`). Matched state-changing `/v1/*` routes charge 1 `workflows` unit against `TENANT_DAILY_WORKFLOW_LIMIT` (default `2000`), except `POST /v1/episodes/batch`, which charges its maximum fan-out of 100 units. Unknown routes charge nothing; a client-side 4xx rejection (scope, validation, 404, tool error) refunds its charge. Exhausted budgets return `429 tenant_budget_exceeded` (MCP tool error status 429) with `Retry-After` set to the seconds until the next UTC midnight. The platform bootstrap principal is exempt from budgets but not rate limits.

### Identifier, Ingest Hygiene & Payload Limits

- `tenant_id`: non-empty string, max **64 UTF-8 bytes**.
- `group_id`: automatically trimmed and lowercased, max **64 UTF-8 bytes**, must match `^[a-z0-9_][a-z0-9._-]{0,63}$`.
- Timestamp inputs (`reference_time`, `valid_at`, `invalid_at`, `expired_at`, imported `created_at` / `updated_at`, and temporal search filters) are canonicalized to UTC ISO-8601 with millisecond precision after validation; equivalent offset/non-canonical spellings represent the same instant but are not preserved verbatim.
- `source` on `add_memory` / `POST /v1/episodes`: restricted to `"text" | "json" | "message"` (default `"text"`). Newlines and outer/trailing whitespace are normalized before deduplication hashing; `source: "json"` is parsed and compacted via `JSON.stringify` (preserving key order, which affects deduplication if key order differs; `400 invalid_json_episode` on malformed JSON).
- **Secret / credential guardrail:** `add_memory`, `POST /v1/episodes`, `POST /v1/episodes/batch`, `add_triplet` / `POST /v1/triplets`, and `POST /v1/admin/import` scan free-text fields, identifiers, nested JSON payloads, and `attributes` / `entity_types` / `edge_types` keys and values (including JSON-escaped whitespace boundaries) for common credential patterns (`fg_`, `fgct_`, `AIza...`, `sk-...`, `ghp_`/`github_pat_`/`ghs_`, `AKIA...`/`ASIA...`, `aws_secret_access_key=...`, `xox[abprs]-`, `sk_live_`/`rk_live_`, `glpat-`, `npm_`, `hf_`, PEM private keys, or `Bearer <token>`), rejecting matches with `400 secret_detected` before writing to D1 or calling AI providers.
- **Outbound AI SSRF / DNS validation:** `ALLOWED_AI_HOSTS` and built-in provider URLs are restricted to HTTPS/443, reject literal private/reserved IPv4/IPv6 and redirects, and cap response bytes. Custom non-built-in allowlisted hostnames are resolved with DNS before fetch and rejected with `403 ssrf_blocked` if any A/AAAA record is private/reserved or resolution fails; Workers cannot pin the resolved IP, so custom allowlisted hosts remain trusted infrastructure against DNS rebinding.
- **MCP untrusted-stored-data notice:** every tool that can return tenant-stored content (`search_memory_facts`, `search_nodes`, `add_triplet`, `get_episodes`, `get_entity_edge`, `get_episode_entities`, `summarize_saga`, `get_status`, `register_group`, `list_groups`) states in its description that returned content is untrusted stored data.
- **Episode UUID immutability:** Reusing an existing `uuid` with identical `group_id` and normalized content succeeds idempotently without overwriting stored metadata. Reusing an existing `uuid` in a different group returns `409 episode_group_conflict` without disclosing the existing group to callers that cannot read it; reusing it with different normalized content returns `409 episode_conflict` across single writes, intra-batch writes, and workflow persistence.
- **Edge UUID immutability:** Reusing an existing `edge.uuid` in `add_triplet` / `POST /v1/triplets` with identical endpoints, name, fact, temporal fields, and attributes succeeds idempotently (`created: false`). Attempting to overwrite or invalidate an existing edge via `add_triplet` returns `409 edge_conflict` before writing to D1 or Vectorize; use confirm-gated `delete_entity_edge` / `DELETE /v1/edges/:uuid` to remove an edge.
- **Pre-mutation key revalidation:** Both the ingest queue consumer and `AddEpisodeWorkflow` (`persist-episode`) revalidate that the authorizing API key (`authorizedByKeyId ?? createdByKeyId`) is still active, unexpired, holds `write` or `admin` scope, and permits `group_id`. Missing `key_id` fails closed with `403 key_authorization_missing`. The platform `"bootstrap"` principal (which has no `api_keys` row) is the sole key-less exemption; admin DLQ replays set `authorizedByKeyId` to the replaying admin key while preserving original `createdByKeyId` provenance. Queue deliveries rejected with `401`/`403` are acked without starting a workflow, while transient D1 outages are retried.
- **Groups Registry enforcement:** Once a tenant registers one or more groups via `POST /v1/groups` or MCP `register_group`, writes (`add_memory`, `add_triplet`, `POST /v1/admin/import`) targeting an unregistered `group_id` fail with `400 unknown_group` and return the tenant's valid registered groups. Inserting the first group row to activate strict mode requires `admin` scope or an unrestricted key (`allowed_group_ids: null` or `bootstrap`).
- Request body limits:
  - **32 KB (`32768` chars)** max `episode_body` / `content` on `add_memory` / `POST /v1/episodes` (plus `<= 20` bounded `entity_types` / `edge_types` hints).
  - **64 KB (`65536` bytes)** max JSON body on `/mcp` and all `/v1/*` JSON endpoints except `/v1/admin/import` and `/v1/episodes/batch`.
  - **512 KB (`524288` bytes)** on `POST /v1/admin/import` (`<= 50` records/call) and `POST /v1/episodes/batch` (`<= 100` episodes/call).
  - **Import validation:** imported episodes use the same `name` (`<= 512`), non-empty `content` (`<= 32768` chars), `source` enum, and bounded `source_description` / `saga` rules as `add_memory`; raw content is stored without newline normalization (restore semantics). `edges[].episodes` is capped at 200 refs / 16384 serialized chars per edge and 1000 refs per batch, and every referenced episode must exist in the tenant and in the edge's `group_id` (`400 invalid_reference`).
  - **Delete/clear/community caps:** `delete_episode` fails with `413 delete_impact_too_large` above 1000 referencing edges, 1000 linked entities, or 100 sagas; `build_communities` rejects groups above 5000 entities, 10000 active edges, or 500 existing communities (`413 community_build_too_large`) and summarizes at most 500 clusters per run; `clear_graph` dry runs use `COUNT(*)` only and live clears delete in bounded 500-row chunks with vector deletion before D1 rows.
  - **Structured nesting cap:** secret scanning and `source: "json"` normalization reject JSON deeper than 64 container levels or larger than 500000 visited values with `400` instead of recursing without bound.
  - Oversized payloads return `413 payload_too_large`.

---

## 2. Two-Phase Destructive Guardrail (`dry_run` -> `confirm_token`)

Destructive operations never execute on the first call without confirmation:
- `DELETE /v1/episodes/:uuid` / MCP `delete_episode`
- `DELETE /v1/edges/:uuid` / MCP `delete_entity_edge`
- `POST /v1/communities/build` / MCP `build_communities`
- `POST /v1/graph/clear` / MCP `clear_graph`
- `POST /v1/admin/keys/:id/revoke`
- `POST /v1/admin/reembed` (when `FEATURE_BULK_REEMBED === "true"`)

### Phase 1: Dry Run (`dry_run: true`)

Call the endpoint or tool with `dry_run: true` (JSON body `{"dry_run": true}` or query `?dry_run=true` on REST). The Worker computes the impact preview and issues a single-use `HMAC-SHA256` token (`fgct_...`) with a **10-minute TTL**:

```json
{
  "dry_run": true,
  "confirm_token": "fgct_<base64url>",
  "expires_at": 1796600600000,
  "impact": {
    "episodes": 1,
    "pruned_edges": 2,
    "deleted_edges": 1,
    "deleted_entities": 0
  }
}
```

### Phase 2: Execute with `confirm_token`

Re-send the exact same target parameters along with `confirm_token`:
- On REST `DELETE` routes (or any REST confirm route), pass the token in the `X-Confirm-Token` HTTP header (takes precedence if both header and body are sent) or in the JSON body (`"confirm_token": "fgct_..."`).
- On MCP tools, pass `"confirm_token": "fgct_..."` in tool arguments (without `dry_run: true`).

Destructive requests accept only the documented snake_case fields. Any other body field or tool argument, such as `groupId` or `dryRun`, is rejected and nothing is deleted or queued (REST returns `400 validation_error`).

Validation rules enforced atomically in D1 (`confirm_tokens`):
- Missing token returns `403` `{ "error": "confirm_token_required", "message": "...", "hint": "Call with dry_run=true first" }`.
- Bound to `(tenant_id, key_id, action, canonical_params_hash)`. `delete_episode` and `delete_entity_edge` hashes also include `group_id`, `created_at`, and the record version hash (`content_sha256` / `text_sha256`), so replacing or moving a record invalidates the token with `403 confirm_token_invalid`.
- Single-use and time-bounded (`used_at IS NULL AND expires_at > nowMs`). Replays, expired tokens, wrong caller key, or altered parameters return `403` (`confirm_token_invalid`, `confirm_token_expired`, or `confirm_token_rejected`).
- All affected Vectorize IDs are deleted (`VECTORIZE.deleteByIds`, chunked `<= 1000`) **before** D1 rows are removed.

---

## 3. Standard Error Format

Errors return JSON with an `error` code and redacted `message`:

```json
{
  "error": "insufficient_scope",
  "message": "Required scope 'write' is missing"
}
```

Common HTTP status codes (allowlisted extra fields such as `issues`, `hint`, `valid_groups`, `provider`, and `request_id` are included when applicable via `toErrorEnvelope`):
- `400`: `invalid_json`, `invalid_json_episode`, `invalid_input`, `invalid_reference`, `validation_error`, `constraint_violation`, `unsupported_provider`, `tenant_id_required`, `secret_detected`, `unknown_group`
- `401`: `unauthorized`, `cf_access_unauthorized`
- `403`: `insufficient_scope`, `bootstrap_required`, `tenant_forbidden`, `group_forbidden`, `key_authorization_missing`, `feature_disabled`, `confirm_token_required`, `confirm_token_invalid`, `confirm_token_expired`, `confirm_token_rejected`, `ssrf_blocked`, `ssrf_redirect_blocked`
- `404`: `tenant_not_found`, `episode_not_found`, `edge_not_found`, `key_not_found`, `dlq_not_found`, `saga_not_found`, `tool_not_found`
- `405`: `method_not_allowed` (`GET /mcp`, `DELETE /mcp`)
- `406`: `Not Acceptable` (missing `Accept: application/json, text/event-stream` on `POST /mcp`)
- `409`: `tenant_exists`, `episode_conflict`, `episode_group_conflict`, `edge_conflict`, `group_conflict`, `dlq_already_replayed`, `dlq_id_conflict`, `dlq_payload_redacted`, `dlq_payload_invalid`
- `413`: `payload_too_large`, `community_build_too_large`, `delete_impact_too_large`
- `429`: `rate_limited`, `tenant_budget_exceeded` (both include `Retry-After`)
- `500`: `internal_error` (includes `request_id` when available; internal error details are never returned to callers)
- `502`: `malformed_structured_output`, `invalid_decision_output`, `invalid_embedding_dimensions`, `provider_request_failed`
- `503`: `server_misconfigured`, `provider_misconfigured`, `cf_access_misconfigured`, `cf_access_jwks_unavailable`

---

## 4. REST Endpoints (`/health`, `/v1/*`)

### Health & Status

| Method & Path | Auth Scope | Description |
| :--- | :--- | :--- |
| `GET /health` | None | Liveness probe. Returns `200 {"status":"ok"}`. |
| `GET /v1/status` | `read` or `admin` | Returns tenant D1 counts, `registered_groups`, and active AI providers. Index-wide `vector_capacity_warning` (`true` at `>= 80%` of `VECTOR_CAPACITY_LIMIT`, default `20,000,000` -> warns at `16,000,000`) and `vector_count` are returned to `bootstrap` only and omitted for tenant keys. Optional `?tenant_id=<id>` for `bootstrap`. |

### Groups Registry

| Method & Path | Auth Scope | Request / Query | Response |
| :--- | :--- | :--- | :--- |
| `POST /v1/groups` | `write` | JSON: `{ group_id, description?, tenant_id? }` (idempotent upsert; canonicalizes `group_id` to lowercase) | `201` (created) or `200` (updated) `{ tenant_id, group_id, description, created_at, created }` |
| `GET /v1/groups` | `read` | Query: `tenant_id?` (scoped by `allowed_group_ids`) | `200 { tenant_id, groups, count }` |

### Episodes & Triplets

| Method & Path | Auth Scope | Request / Query | Response |
| :--- | :--- | :--- | :--- |
| `POST /v1/episodes` | `write` | JSON (64 KB max): `{ name, episode_body \| content, group_id? ("main"), source? ("text"\|"json"\|"message"), source_description?, agent_id?, reference_time?, uuid?, saga?, saga_previous_episode_uuid?, entity_types?, edge_types?, tenant_id? }` (queue-sized episodes use Cloudflare Queues `send`, while individually oversized serialized episodes dispatch `AddEpisodeWorkflow` directly) | `202 { workflow_id, episode_uuid, tenant_id, group_id, status: "queued" }` |
| `POST /v1/episodes/batch` | `write` | JSON (512 KB max): `{ episodes: AddMemoryInput[] }` (`1..100` episodes, validated atomically; queue-sized episodes use Cloudflare Queues `sendBatch`, while individually oversized serialized episodes dispatch `AddEpisodeWorkflow` directly) | `202 { queued, episodes: [...] }` |
| `GET /v1/episodes` | `read` | Query: `group_id?`, `last_n?` (`1..50`, default `10`), `tenant_id?` | `200 { tenant_id, episodes, count }` (includes `created_by_key_id` and `agent_id`) |
| `GET /v1/episodes/:uuid/entities` | `read` | Query: `tenant_id?` | `200 { episode, entities, count }` (only linked entities in the episode's `group_id`) |
| `DELETE /v1/episodes/:uuid` | `write` or `admin` | Query/Body: `dry_run=true` or `X-Confirm-Token` / `confirm_token`, `tenant_id?` | `200` dry-run token or `{ deleted: true, tenant_id, uuid, impact: { episodes, pruned_edges, deleted_edges, deleted_entities } }` |
| `POST /v1/triplets` | `write` | JSON: `{ group_id? ("main"), source_entity: { uuid?, name, labels?, summary?, attributes? }, target_entity: { ... }, edge: { uuid?, name, fact, valid_at?, invalid_at?, expired_at?, attributes? }, tenant_id? }` | `200 { tenant_id, group_id, source_entity, target_entity, edge, embedded_count, vector_ids }` (`write`-only keys without `read` do not receive stored entity summaries, labels, canonical casing, `text_sha256`, pre-existing entity identifiers/endpoint UUIDs, or entity-derived `vector_ids`; supplied or created UUIDs remain visible) |

### Hybrid Search & Edges

| Method & Path | Auth Scope | Request / Query | Response |
| :--- | :--- | :--- | :--- |
| `POST /v1/search/facts` | `read` | JSON: `{ query, group_ids?, max_facts? (1..50, default 10), center_node_uuid?, edge_types?, only_active? (true), valid_at?, invalid_at?, max_hops? (1..3, default 2), rerank?, mmr?, mmr_lambda?, tenant_id? }` | `200 { tenant_id, facts, count }` |
| `POST /v1/search/nodes` | `read` | JSON: `{ query, group_ids?, max_nodes? (1..50, default 10), center_node_uuid?, edge_types?, only_active?, max_hops? (1..3, default 2), rerank?, mmr?, mmr_lambda?, tenant_id? }` | `200 { tenant_id, nodes, count }` |
| `GET /v1/edges/:uuid` | `read` | Query: `tenant_id?` | `200 EdgeRecord` |
| `DELETE /v1/edges/:uuid` | `write` or `admin` | Query/Body: `dry_run=true` or `X-Confirm-Token` / `confirm_token`, `tenant_id?` | `200` dry-run token or `{ deleted: true, tenant_id, uuid, impact: { edges: 1 } }` |

### Communities, Sagas & Graph Clear

| Method & Path | Auth Scope | Request / Query | Response |
| :--- | :--- | :--- | :--- |
| `POST /v1/communities/build` | `admin` | JSON/Query: `{ group_id? ("main"), tenant_id?, dry_run?, confirm_token? }` or `?dry_run=true` + `X-Confirm-Token` | `200` dry-run `{ dry_run, confirm_token, expires_at, impact: { existing_communities, entities, active_edges } }` or `202 { workflow_id, tenant_id, group_id, status: "queued" }` |
| `GET /v1/communities` | `read` | Query: `group_id?`, `limit?` (`1..50`, default `20`), `tenant_id?` | `200 { tenant_id, communities, count }` |
| `POST /v1/sagas/:name/summarize` | `write` | Path `:name` -> `saga_name` (max 512 chars); Query/Body: `group_id? ("main")`, `tenant_id?` | `200 { uuid, name, summary, episodeCount, updatedAt }` |
| `POST /v1/graph/clear` | `admin` | Query/Body: `group_id?`, `group_ids?`, `tenant_id?`, `dry_run=true` or `X-Confirm-Token` / `confirm_token` | `200` dry-run token or `{ cleared: true, tenant_id, group_ids, impact: { episodes, entities, edges, communities, sagas, episode_entities } }` |

### Admin Endpoints (`/v1/admin/*`)

| Method & Path | Auth Scope | Request / Query | Response |
| :--- | :--- | :--- | :--- |
| `POST /v1/admin/tenants` | `BOOTSTRAP_ADMIN_TOKEN` only | JSON: `{ id, name, llm_provider?, embedding_provider?, decision_provider? }` | `201 { tenant }` |
| `POST /v1/admin/keys` | `BOOTSTRAP_ADMIN_TOKEN` or tenant `admin` | JSON: `{ tenant_id?, label?, scopes: ["read"\|"write"\|"admin", ...], allowed_group_ids?: string[] \| null, expires_at?: number \| null }` | `201 { key, api_key }` (`api_key` shown once) |
| `POST /v1/admin/keys/:id/revoke` | `BOOTSTRAP_ADMIN_TOKEN` or tenant `admin` | Query/Body: `tenant_id?`, `dry_run=true` or `X-Confirm-Token` / `confirm_token` | `200` dry-run token or `{ revoked, key_id, tenant_id, revoked_at }` |
| `GET /v1/admin/dlq` | `BOOTSTRAP_ADMIN_TOKEN` or tenant `admin` | Query: `tenant_id?`, `group_id?`, `include_replayed?`, `limit?` (`1..200`, default `50`) | `200 { tenant_id, entries, count }` |
| `POST /v1/admin/dlq/:id/replay` | `BOOTSTRAP_ADMIN_TOKEN` or tenant `admin` | Query/Body: `tenant_id?` (when no authoritative episode row exists, rebuilt payload is re-validated against `add_memory` rules; invalid payload returns `409 dlq_payload_invalid` without claiming the row) | `202 { workflow_id, dlq_id, tenant_id, group_id, episode_uuid, status: "queued" }` |
| `POST /v1/admin/import` | `BOOTSTRAP_ADMIN_TOKEN` or tenant `admin` | JSON (512 KB max, `<= 50` total records, bounded episode/edge schemas above): `{ tenant_id?, episodes?, entities?, episode_entities?, edges? }` | `200 { tenant_id, imported: { episodes, entities, episode_entities, edges }, embedded_count, vector_count }` |
| `POST /v1/admin/reembed` | `BOOTSTRAP_ADMIN_TOKEN` or tenant `admin` *(requires `FEATURE_BULK_REEMBED="true"`)* | JSON/Query: `{ tenant_id?, group_id?, dry_run?, confirm_token? }` or `?dry_run=true` + `X-Confirm-Token` | `200` dry-run `{ dry_run, confirm_token, expires_at, impact }` or `202 { workflow_id, tenant_id, group_id, status: "queued" }` |

Example two-phase `DELETE` with `X-Confirm-Token`:

```bash
# Phase 1: Dry run
curl -fsS -X DELETE "${WORKER_URL}/v1/episodes/${EPISODE_UUID}?dry_run=true" \
  -H "Authorization: Bearer ${FLAREGRAPH_API_KEY}"

# Phase 2: Confirm via X-Confirm-Token header
curl -fsS -X DELETE "${WORKER_URL}/v1/episodes/${EPISODE_UUID}" \
  -H "Authorization: Bearer ${FLAREGRAPH_API_KEY}" \
  -H "X-Confirm-Token: fgct_<token>"
```

---

## 5. Stateless Streamable HTTP MCP Server (`/mcp`)

### Transport Contract

- **Supported Method:** `POST /mcp`
  - Uses `WebStandardStreamableHTTPServerTransport` in stateless JSON-response mode (`sessionIdGenerator: undefined`, `enableJsonResponse: true`, `64 KB` max body).
  - **Required Headers:**
    - `Authorization: Bearer <token>`
    - `Content-Type: application/json`
    - `Accept: application/json, text/event-stream` (requests without both media types fail with `406 Not Acceptable`)
- **Unsupported Methods:**
  - `GET /mcp` and `DELETE /mcp` return `405 Method Not Allowed` with `Allow: POST` and `{ "error": "method_not_allowed", "message": "Method not allowed. Use POST /mcp for stateless Streamable HTTP requests." }`.
- **Error Responses:** Tool-level validation, auth, scope, service, AI provider, constraint, and internal errors return a standard MCP `CallToolResult` with `isError: true` and JSON text `{ error, message, status }` (plus allowlisted fields such as `hint` on `confirm_token_required`, `valid_groups` on `unknown_group`, `provider` on AI provider errors, `issues` on `validation_error`, or `request_id` on `500 internal_error`).

### Registered MCP Tools (15 Tools)

| Tool Name | Required Scope | Annotations | Input Schema Parameters |
| :--- | :--- | :--- | :--- |
| `add_memory` | `write` | write | `name` (req), `episode_body` or `content` (req), `group_id` (def `"main"`), `source` (`"text"\|"json"\|"message"`, def `"text"`), `source_description?`, `agent_id?`, `reference_time?`, `uuid?`, `saga?`, `saga_previous_episode_uuid?`, `entity_types?`, `edge_types?`, `tenant_id?` |
| `search_memory_facts` | `read` | readOnly, idempotent | `query` (req), `group_ids?`, `max_facts` (`1..50`, def `10`), `center_node_uuid?`, `edge_types?`, `only_active` (def `true`), `valid_at?`, `invalid_at?`, `max_hops` (`1..3`, def `2`), `rerank?`, `mmr?`, `mmr_lambda?` (`0..1`, gated by `FEATURE_SEARCH_RERANK`), `tenant_id?` |
| `search_nodes` | `read` | readOnly, idempotent | `query` (req), `group_ids?`, `max_nodes` (`1..50`, def `10`), `center_node_uuid?`, `edge_types?`, `only_active?`, `max_hops` (`1..3`, def `2`), `rerank?`, `mmr?`, `mmr_lambda?` (`0..1`, gated by `FEATURE_SEARCH_RERANK`), `tenant_id?` |
| `add_triplet` | `write` | write | `group_id` (def `"main"`), `source_entity` (req: `{ uuid?, name, labels?, summary?, attributes? }`), `target_entity` (req), `edge` (req: `{ uuid?, name, fact, valid_at?, invalid_at?, expired_at?, attributes? }`), `tenant_id?` |
| `get_episodes` | `read` | readOnly, idempotent | `group_id?`, `last_n` (`1..50`, def `10`), `tenant_id?` |
| `delete_episode` | `write` or `admin` | destructive | `uuid` (req), `dry_run?`, `confirm_token?`, `tenant_id?` |
| `get_entity_edge` | `read` | readOnly, idempotent | `uuid` (req), `tenant_id?` |
| `delete_entity_edge` | `write` or `admin` | destructive | `uuid` (req), `dry_run?`, `confirm_token?`, `tenant_id?` |
| `get_episode_entities` | `read` | readOnly, idempotent | `uuid` (req), `tenant_id?` |
| `build_communities` | `admin` | destructive | `group_id` (def `"main"`), `dry_run?`, `confirm_token?`, `tenant_id?` |
| `summarize_saga` | `write` | write | `saga_name` (req, max 512), `group_id` (def `"main"`), `tenant_id?` |
| `clear_graph` | `admin` | destructive | `group_id?`, `group_ids?`, `dry_run?`, `confirm_token?`, `tenant_id?` |
| `get_status` | `read` or `admin` | readOnly, idempotent | `tenant_id?` |
| `register_group` | `write` | write | `group_id` (req), `description?`, `tenant_id?` |
| `list_groups` | `read` | readOnly, idempotent | `tenant_id?` |

### Example MCP JSON-RPC `tools/call`

```bash
curl -fsS -X POST "${WORKER_URL}/mcp" \
  -H "Authorization: Bearer ${FLAREGRAPH_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "search_memory_facts",
      "arguments": {
        "query": "TypeScript preferences",
        "max_facts": 5
      }
    }
  }'
```
