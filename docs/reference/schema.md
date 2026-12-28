# `flaregraph` D1 Schema Reference

This reference documents the live Cloudflare D1 (SQLite + FTS5) schema across forward-only migrations `migrations/0001_initial.sql` through `migrations/0006_usage_rate_limits.sql`.

> **Forward-only migration rule:** Never edit, rename, or delete an existing migration file under `migrations/`. Always add a new numbered forward migration (enforced by `scripts/lint-invariants.py`).

---

## 1. Migration History

| Migration | Summary |
| :--- | :--- |
| `migrations/0001_initial.sql` | Enables `PRAGMA foreign_keys = ON`; creates core multi-tenant graph tables (`tenants`, `api_keys`, `episodes`, `entities`, `episode_entities`, `edges`, `communities`, `sagas`, `confirm_tokens`, `ingestion_dlq`), initial indexes, and external-content FTS5 virtual tables (`entities_fts`, `edges_fts`) with rowid sync triggers. |
| `migrations/0002_groups_registry.sql` | Creates the per-tenant `groups` registry table (`PRIMARY KEY (tenant_id, group_id)`) and `idx_groups_tenant` (later dropped in `0004`). |
| `migrations/0003_agent_attribution.sql` | Adds `api_keys.label`, `episodes.created_by_key_id`, `episodes.agent_id`, and `idx_episodes_tenant_agent`. |
| `migrations/0004_query_indexes.sql` | Adds 5 composite/partial query indexes (`idx_episodes_tenant_group_reftime`, `idx_episodes_tenant_group_saga`, `idx_dlq_pending`, `idx_communities_tenant_group_updated`, `idx_episode_entities_tenant_group`) and drops 3 redundant indexes (`idx_groups_tenant`, `idx_entities_tenant_group`, `idx_communities_tenant_group`). |
| `migrations/0005_api_key_lineage.sql` | Adds nullable `api_keys.created_by_key_id` column and `idx_api_keys_tenant_creator(tenant_id, created_by_key_id)` index for API key minting lineage. |
| `migrations/0006_usage_rate_limits.sql` | Creates the per-tenant `tenant_usage_counters` table (`PRIMARY KEY (tenant_id, metric, window_start)`) backing daily AI-call and workflow budgets. |

---

## 2. Timestamp Representations & SQLite Invariants

`flaregraph` intentionally uses **two distinct timestamp representations** depending on whether a table stores domain/bi-temporal graph facts or operational security/queue expiry records. Always match the table's exact column type when writing SQL queries or test fixtures:

| Table | Timestamp Columns | SQLite Type | Format / Source |
| :--- | :--- | :--- | :--- |
| `tenants` | `created_at` | `TEXT` | ISO-8601 UTC string (`new Date().toISOString()`) |
| `groups` | `created_at` | `TEXT` | ISO-8601 UTC string (`new Date().toISOString()`) |
| `episodes` | `reference_time`, `created_at` | `TEXT` | ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SS.sssZ`) |
| `entities` | `created_at`, `updated_at` | `TEXT` | ISO-8601 UTC string |
| `episode_entities` | `created_at` | `TEXT` | ISO-8601 UTC string |
| `edges` | `created_at`, `valid_at`, `invalid_at`, `expired_at` | `TEXT` | ISO-8601 UTC string (`valid_at`, `invalid_at`, `expired_at` nullable) |
| `communities` | `created_at`, `updated_at` | `TEXT` | ISO-8601 UTC string |
| `sagas` | `updated_at` | `TEXT` | ISO-8601 UTC string |
| `api_keys` | `created_at`, `expires_at`, `revoked_at` | `INTEGER` | Unix epoch milliseconds (`Date.now()`; `expires_at`, `revoked_at` nullable) |
| `confirm_tokens` | `expires_at`, `used_at` | `INTEGER` | Unix epoch milliseconds (`nowMs + 600_000` 10-min TTL; `used_at` nullable) |
| `ingestion_dlq` | `created_at`, `replayed_at` | `INTEGER` | Unix epoch milliseconds (`Date.now()`; `replayed_at` nullable) |
| `tenant_usage_counters` | `window_start`, `updated_at` | `INTEGER` | Unix epoch milliseconds (`window_start` = UTC midnight of the budget day) |

### Mandatory SQL Invariants (Enforced by `npm run invariants` & `tests/db/schema.test.ts`)

1. **Never use SQLite `datetime('now')` (`scripts/lint-invariants.py`):** SQLite's `datetime('now')` returns `YYYY-MM-DD HH:MM:SS` (space separator, no milliseconds, no `Z`), which breaks lexicographical sorting and comparisons against ISO-8601 `YYYY-MM-DDTHH:MM:SS.sssZ` strings. Always bind UTC ISO strings (`new Date().toISOString()`) for `TEXT` timestamps and integer epoch ms (`Date.now()`) for `INTEGER` timestamps.
2. **Never use `INSERT OR REPLACE` (`scripts/lint-invariants.py`):** SQLite implements `INSERT OR REPLACE` as `DELETE` + `INSERT`, which changes implicit `rowid` values (desyncing external-content FTS5 tables) and triggers `ON DELETE CASCADE` foreign keys. Always use `INSERT INTO ... ON CONFLICT(...) DO UPDATE SET ...`.
3. **Preserve implicit `rowid` on all FTS-backed tables (`scripts/lint-invariants.py` `[no-without-rowid]` & `tests/db/schema.test.ts`):** Never declare `WITHOUT ROWID` in `src/` or `migrations/` (`entities_fts` and `edges_fts` join via `content_rowid='rowid'`).

---

## 3. Composite `(tenant_id, ...)` Keys & Tenant Isolation

All graph tables enforce structural multi-tenant isolation via composite primary keys and composite foreign keys with `PRAGMA foreign_keys = ON`:

- **Composite primary keys:**
  - `groups`: `PRIMARY KEY (tenant_id, group_id)`
  - `episodes`: `PRIMARY KEY (tenant_id, uuid)`
  - `entities`: `PRIMARY KEY (tenant_id, uuid)`
  - `episode_entities`: `PRIMARY KEY (tenant_id, episode_uuid, entity_uuid)`
  - `edges`: `PRIMARY KEY (tenant_id, uuid)`
  - `communities`: `PRIMARY KEY (tenant_id, uuid)`
  - `sagas`: `PRIMARY KEY (tenant_id, uuid)`
  - `tenant_usage_counters`: `PRIMARY KEY (tenant_id, metric, window_start)` (FK `tenant_id` -> `tenants(id) ON DELETE CASCADE`)
- **Single-column primary keys with `tenant_id` foreign key (`ON DELETE CASCADE`):**
  - `tenants(id)` (root tenant table)
  - `api_keys(id)` -> `REFERENCES tenants(id) ON DELETE CASCADE`
  - `confirm_tokens(token_hash)` -> `REFERENCES tenants(id) ON DELETE CASCADE`
  - `ingestion_dlq(id)` -> `REFERENCES tenants(id) ON DELETE CASCADE`
- **Cross-tenant referential guardrails:**
  - `episode_entities` declares composite FKs `(tenant_id, episode_uuid) REFERENCES episodes(tenant_id, uuid) ON DELETE CASCADE` and `(tenant_id, entity_uuid) REFERENCES entities(tenant_id, uuid) ON DELETE CASCADE`.
  - `edges` declares composite FKs `(tenant_id, source_node_uuid) REFERENCES entities(tenant_id, uuid) ON DELETE CASCADE` and `(tenant_id, target_node_uuid) REFERENCES entities(tenant_id, uuid) ON DELETE CASCADE`.
  - Consequently, an edge or episode-mention row can never reference an entity or episode belonging to another tenant, and deleting a tenant cascades cleanly across every child table.

---

## 4. Relational Tables (12 Tables)

### `tenants` (`0001_initial.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | Max 64 UTF-8 bytes |
| `name` | `TEXT` | `NOT NULL` | Display name |
| `llm_provider` | `TEXT` | nullable | Optional per-tenant extraction provider override |
| `embedding_provider` | `TEXT` | nullable | Optional per-tenant embedding provider override |
| `decision_provider` | `TEXT` | nullable | Optional per-tenant decision provider override |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

### `api_keys` (`0001_initial.sql`, altered in `0003_agent_attribution.sql`, `0005_api_key_lineage.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | 16-hex `key_id` from `fg_<key_id>_<secret>` |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Owning tenant |
| `key_hash` | `TEXT` | `NOT NULL` | 64-hex `HMAC-SHA256(API_KEY_PEPPER, rawKey)` |
| `scopes` | `TEXT` | `NOT NULL` | JSON array of `"read" \| "write" \| "admin"` |
| `allowed_group_ids` | `TEXT` | nullable | `NULL` = all groups; `[]` = deny all groups; `["g1", ...]` = allowlist |
| `created_at` | `INTEGER` | `NOT NULL` | Unix epoch ms |
| `expires_at` | `INTEGER` | nullable | Unix epoch ms; rejected when `expires_at <= nowMs` |
| `revoked_at` | `INTEGER` | nullable | Unix epoch ms; rejected when `NOT NULL` |
| `label` | `TEXT` | nullable (`0003`) | Human/tool label for multi-agent attribution |
| `created_by_key_id` | `TEXT` | nullable (`0005`) | Minting `api_keys.id` or `"bootstrap"` for key lineage |

### `groups` (`0002_groups_registry.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Part 1 of composite PK |
| `group_id` | `TEXT` | `NOT NULL` | Part 2 of composite PK; slug `^[a-z0-9_][a-z0-9._-]{0,63}$` |
| `description` | `TEXT` | nullable | Human description of the project/namespace |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

Primary key: `(tenant_id, group_id)`. Once a tenant has at least one row in `groups`, writes to unregistered `group_id` values fail with `400 unknown_group`.

### `episodes` (`0001_initial.sql`, altered in `0003_agent_attribution.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Part 1 of composite PK |
| `uuid` | `TEXT` | `NOT NULL` | Part 2 of composite PK |
| `group_id` | `TEXT` | `NOT NULL` | Canonical project/namespace slug |
| `name` | `TEXT` | `NOT NULL` | Episode title |
| `source` | `TEXT` | `NOT NULL` | `"text" \| "json" \| "message"` |
| `source_description` | `TEXT` | nullable | Optional origin metadata |
| `content` | `TEXT` | `NOT NULL` | Normalized episode payload (`<= 32768` chars) |
| `content_sha256` | `TEXT` | `NOT NULL` | SHA-256 hex used for idempotent deduplication |
| `reference_time` | `TEXT` | `NOT NULL` | ISO-8601 UTC event reference time (canonicalized to UTC on write; saga ordering parses legacy offset rows by instant) |
| `saga` | `TEXT` | nullable | Optional saga/timeline identifier |
| `saga_previous_episode_uuid` | `TEXT` | nullable | Previous episode UUID in the saga chain |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC ingestion timestamp |
| `created_by_key_id` | `TEXT` | nullable (`0003`) | Authenticating `api_keys.id` (or `"bootstrap"`) |
| `agent_id` | `TEXT` | nullable (`0003`) | Caller-supplied agent identifier for multi-agent attribution |

Primary key: `(tenant_id, uuid)`.

### `entities` (`0001_initial.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Part 1 of composite PK |
| `uuid` | `TEXT` | `NOT NULL` | Part 2 of composite PK |
| `group_id` | `TEXT` | `NOT NULL` | Namespace slug |
| `name` | `TEXT` | `NOT NULL` | Canonical entity name (indexed in `entities_fts`) |
| `normalized_name` | `TEXT` | `NOT NULL` | Normalized lookup key for deterministic entity resolution |
| `labels` | `TEXT` | `NOT NULL` | JSON array of entity type labels |
| `summary` | `TEXT` | `NOT NULL` | Consolidated entity summary (indexed in `entities_fts`) |
| `text_sha256` | `TEXT` | `NOT NULL` | Hash of embedded text to avoid redundant re-embedding |
| `attributes` | `TEXT` | nullable | JSON object of custom attributes |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |
| `updated_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

Primary key: `(tenant_id, uuid)`. Retains implicit `rowid` for `entities_fts`.

### `episode_entities` (`0001_initial.sql`)

Join table recording `MENTIONS` provenance between episodes and entities.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL` | Part 1 of composite PK & FKs |
| `group_id` | `TEXT` | `NOT NULL` | Namespace slug (indexed for `clear_graph`) |
| `episode_uuid` | `TEXT` | `NOT NULL`, composite FK -> `episodes(tenant_id, uuid) ON DELETE CASCADE` | Part 2 of composite PK |
| `entity_uuid` | `TEXT` | `NOT NULL`, composite FK -> `entities(tenant_id, uuid) ON DELETE CASCADE` | Part 3 of composite PK |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

Primary key: `(tenant_id, episode_uuid, entity_uuid)`.

### `edges` (`0001_initial.sql`)

Bi-temporal relational fact edges connecting two entities in the same tenant.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL` | Part 1 of composite PK & FKs |
| `uuid` | `TEXT` | `NOT NULL` | Part 2 of composite PK |
| `group_id` | `TEXT` | `NOT NULL` | Namespace slug |
| `source_node_uuid` | `TEXT` | `NOT NULL`, composite FK -> `entities(tenant_id, uuid) ON DELETE CASCADE` | Source entity UUID |
| `target_node_uuid` | `TEXT` | `NOT NULL`, composite FK -> `entities(tenant_id, uuid) ON DELETE CASCADE` | Target entity UUID |
| `name` | `TEXT` | `NOT NULL` | Relationship type / predicate (indexed in `edges_fts`) |
| `fact` | `TEXT` | `NOT NULL` | Natural-language fact statement (indexed in `edges_fts`) |
| `text_sha256` | `TEXT` | `NOT NULL` | Hash of embedded fact text |
| `episodes` | `TEXT` | `NOT NULL` | JSON array of supporting episode UUIDs |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC transaction time (when recorded) |
| `valid_at` | `TEXT` | nullable | ISO-8601 UTC event time (when fact became true) |
| `invalid_at` | `TEXT` | nullable | ISO-8601 UTC event time (`NULL` = currently active fact) |
| `expired_at` | `TEXT` | nullable | ISO-8601 UTC transaction time (when superseded in D1) |
| `attributes` | `TEXT` | nullable | JSON object of custom attributes |

Primary key: `(tenant_id, uuid)`. Retains implicit `rowid` for `edges_fts`.

### `communities` (`0001_initial.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Part 1 of composite PK |
| `uuid` | `TEXT` | `NOT NULL` | Part 2 of composite PK |
| `group_id` | `TEXT` | `NOT NULL` | Namespace slug |
| `name` | `TEXT` | `NOT NULL` | Community title |
| `summary` | `TEXT` | `NOT NULL` | LLM-synthesized community summary |
| `member_entity_uuids` | `TEXT` | `NOT NULL` | JSON array of member entity UUIDs |
| `text_sha256` | `TEXT` | `NOT NULL DEFAULT ''` | Hash of embedded summary text |
| `created_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |
| `updated_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

Primary key: `(tenant_id, uuid)`.

### `sagas` (`0001_initial.sql`)

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Part 1 of composite PK |
| `uuid` | `TEXT` | `NOT NULL` | Part 2 of composite PK |
| `group_id` | `TEXT` | `NOT NULL` | Namespace slug |
| `name` | `TEXT` | `NOT NULL` | Unique per `(tenant_id, group_id)` |
| `summary` | `TEXT` | nullable | Synthesized narrative summary |
| `episode_uuids` | `TEXT` | `NOT NULL` | JSON array of ordered episode UUIDs |
| `updated_at` | `TEXT` | `NOT NULL` | ISO-8601 UTC timestamp |

Primary key: `(tenant_id, uuid)`. Unique constraint: `idx_sagas_tenant_group_name(tenant_id, group_id, name)`.

### `confirm_tokens` (`0001_initial.sql`)

Single-use two-phase confirmation tokens (`fgct_...`) for destructive operations (`delete_episode`, `delete_entity_edge`, `build_communities`, `clear_graph`, `revoke` key, `reembed`).

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `token_hash` | `TEXT` | `PRIMARY KEY` | 64-hex `SHA-256` of the `fgct_...` token |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Scoped target tenant |
| `key_id` | `TEXT` | `NOT NULL` | Issuing key ID (must match on consume) |
| `action` | `TEXT` | `NOT NULL` | Action identifier (must match on consume) |
| `params_hash` | `TEXT` | `NOT NULL` | 64-hex `SHA-256` of canonical JSON parameters |
| `expires_at` | `INTEGER` | `NOT NULL` | Unix epoch ms (`nowMs + 600_000`) |
| `used_at` | `INTEGER` | nullable | Unix epoch ms; set atomically via `WHERE used_at IS NULL AND expires_at > ?` |

### `ingestion_dlq` (`0001_initial.sql`)

Redacted dead-letter queue for unrecoverable `AddEpisodeWorkflow` failures.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `PRIMARY KEY` | DLQ record UUID |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Owning tenant |
| `group_id` | `TEXT` | `NOT NULL` | Namespace slug |
| `workflow_id` | `TEXT` | `NOT NULL` | Failed Cloudflare Workflow instance ID |
| `episode_uuid` | `TEXT` | nullable | Target episode UUID, if assigned |
| `step_name` | `TEXT` | `NOT NULL` | Failing workflow step name |
| `error_message` | `TEXT` | `NOT NULL` | Secret-redacted error description |
| `payload` | `TEXT` | `NOT NULL` | Secret-redacted JSON payload for replay |
| `created_at` | `INTEGER` | `NOT NULL` | Unix epoch ms |
| `replayed_at` | `INTEGER` | nullable | Unix epoch ms (`NULL` = pending replay; claimed atomically) |

### `tenant_usage_counters` (`0006_usage_rate_limits.sql`)

Per-tenant daily budget counters charged by `src/services/usage.ts` before AI-backed and state-changing requests (see `docs/reference/api-and-mcp.md`). Charges use one atomic conditional upsert (`ON CONFLICT ... DO UPDATE ... WHERE used + cost <= limit RETURNING used`), so concurrent requests can never exceed the configured limit.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `tenant_id` | `TEXT` | `NOT NULL`, FK -> `tenants(id) ON DELETE CASCADE` | Owning tenant |
| `metric` | `TEXT` | `NOT NULL`, `CHECK (metric IN ('ai_calls', 'workflows'))` | Budget dimension (`TENANT_DAILY_AI_CALL_LIMIT` / `TENANT_DAILY_WORKFLOW_LIMIT`) |
| `window_start` | `INTEGER` | `NOT NULL` | Unix epoch ms of the UTC day start |
| `used` | `INTEGER` | `NOT NULL`, `CHECK (used >= 0)` | Units consumed in the window |
| `updated_at` | `INTEGER` | `NOT NULL` | Unix epoch ms of the last charge |

---

## 5. External-Content FTS5 Virtual Tables & Rowid Triggers

`0001_initial.sql` defines two external-content FTS5 virtual tables for BM25 keyword retrieval (queried in `src/search/fts.ts` with `JOIN ... ON base.rowid = fts.rowid`):

| Virtual Table | Indexed Columns | Backing Table | Sync Triggers |
| :--- | :--- | :--- | :--- |
| `entities_fts` | `name`, `summary` | `entities` (`content='entities'`, `content_rowid='rowid'`) | `entities_ai` (`AFTER INSERT`), `entities_ad` (`AFTER DELETE`), `entities_au` (`AFTER UPDATE`) |
| `edges_fts` | `name`, `fact` | `edges` (`content='edges'`, `content_rowid='rowid'`) | `edges_ai` (`AFTER INSERT`), `edges_ad` (`AFTER DELETE`), `edges_au` (`AFTER UPDATE`) |

How trigger sync works:
- `AFTER INSERT` inserts `(new.rowid, ...)` into the FTS5 index.
- `AFTER DELETE` emits the FTS5 `'delete'` command using `(old.rowid, old.<col1>, old.<col2>)` so stale postings are removed in O(log N) without rebuilding the index.
- `AFTER UPDATE` emits `'delete'` for `old.rowid` followed by an insert for `new.rowid`.

---

## 6. Indexes (Active & Dropped)

### Active Secondary Indexes (18 Indexes)

| Index Name | Table | Columns & Filter | Added In | Query Pattern Served |
| :--- | :--- | :--- | :--- | :--- |
| `idx_api_keys_tenant` | `api_keys` | `(tenant_id)` | `0001` | Tenant API key lookups & listing |
| `idx_api_keys_tenant_creator` | `api_keys` | `(tenant_id, created_by_key_id)` | `0005` | Child API key lineage lookups during revoke dry-run |
| `idx_episodes_tenant_group_created` | `episodes` | `(tenant_id, group_id, created_at DESC)` | `0001` | Chronological episode queries by ingestion time |
| `idx_episodes_dedup` | `episodes` | `(tenant_id, group_id, content_sha256)` | `0001` | Idempotent ingestion deduplication check |
| `idx_episodes_tenant_agent` | `episodes` | `(tenant_id, agent_id)` | `0003` | Multi-agent attribution filtering |
| `idx_episodes_tenant_group_reftime` | `episodes` | `(tenant_id, group_id, reference_time DESC, created_at DESC)` | `0004` | `get_episodes` ordered by `reference_time DESC, created_at DESC` |
| `idx_episodes_tenant_group_saga` | `episodes` | `(tenant_id, group_id, saga, reference_time ASC, created_at ASC) WHERE saga IS NOT NULL` | `0004` | Partial index for `summarize_saga` episode timelines |
| `idx_entities_tenant_group_norm` | `entities` | `(tenant_id, group_id, normalized_name)` | `0001` | Deterministic entity resolution & group-scoped entity scans |
| `idx_episode_entities_entity` | `episode_entities` | `(tenant_id, entity_uuid)` | `0001` | Reverse lookup of episodes mentioning an entity |
| `idx_episode_entities_tenant_group` | `episode_entities` | `(tenant_id, group_id)` | `0004` | Group-scoped provenance cleanup (`clear_graph`) |
| `idx_edges_source_active` | `edges` | `(tenant_id, group_id, source_node_uuid, invalid_at)` | `0001` | Outgoing traversal & active-edge resolution |
| `idx_edges_target_active` | `edges` | `(tenant_id, group_id, target_node_uuid, invalid_at)` | `0001` | Incoming traversal & undirected CTE expansion |
| `idx_edges_tenant_group_active` | `edges` | `(tenant_id, group_id, invalid_at, valid_at)` | `0001` | Bi-temporal active/window edge queries |
| `idx_communities_tenant_group_updated` | `communities` | `(tenant_id, group_id, updated_at DESC)` | `0004` | `GET /v1/communities` sorted by `updated_at DESC` |
| `idx_sagas_tenant_group_name` | `sagas` | `UNIQUE (tenant_id, group_id, name)` | `0001` | Unique saga lookup & upsert per `(tenant_id, group_id, name)` |
| `idx_confirm_tokens_expires` | `confirm_tokens` | `(expires_at)` | `0001` | Opportunistic pruning of expired `confirm_tokens` rows |
| `idx_dlq_tenant_created` | `ingestion_dlq` | `(tenant_id, created_at DESC)` | `0001` | Full DLQ history listing (`includeReplayed: true`) |
| `idx_dlq_pending` | `ingestion_dlq` | `(tenant_id, group_id, created_at DESC) WHERE replayed_at IS NULL` | `0004` | Partial index for pending DLQ counts (`get_status`) & listing |

### Indexes Dropped by `0004_query_indexes.sql` (3 Indexes)

| Dropped Index Name | Table | Former Columns | Created In | Reason Dropped |
| :--- | :--- | :--- | :--- | :--- |
| `idx_groups_tenant` | `groups` | `(tenant_id, group_id)` | `0002` | Exact duplicate of `PRIMARY KEY (tenant_id, group_id)` |
| `idx_entities_tenant_group` | `entities` | `(tenant_id, group_id)` | `0001` | Redundant left prefix of `idx_entities_tenant_group_norm(tenant_id, group_id, normalized_name)` |
| `idx_communities_tenant_group` | `communities` | `(tenant_id, group_id)` | `0001` | Redundant left prefix of `idx_communities_tenant_group_updated(tenant_id, group_id, updated_at DESC)` |
