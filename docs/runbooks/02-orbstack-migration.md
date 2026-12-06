# OrbStack Migration Runbook (Neo4j / FalkorDB to `graphiti-cf`)

This runbook documents migrating an existing local Graphiti knowledge graph running in OrbStack (Neo4j or FalkorDB) into `graphiti-cf` using `scripts/migrate-from-orbstack.ts`.

---

## 1. Prerequisites

1. **Completed Setup:** Your `graphiti-cf` Worker is deployed, D1 migrations are applied, the target tenant exists (`POST /v1/admin/tenants`), and you have either:
   - A tenant-scoped API key with `"admin"` scope (`gcf_<key_id>_<secret>`), or
   - `BOOTSTRAP_ADMIN_TOKEN` paired with `--tenant-id <id>`.
2. **Local Dependencies:** Run `npm ci` so `tsx`, `neo4j-driver`, and `ioredis` are installed (all three are `devDependencies` only and are never bundled into `src/`).
3. **OrbStack Source Running:** Your local Neo4j (`bolt://127.0.0.1:7687`) or FalkorDB (`redis://127.0.0.1:6379`) container is running and reachable on localhost.

---

## 2. How the Migration Script Works

`scripts/migrate-from-orbstack.ts` performs a two-stage export and upload:

1. **Export & Normalize to Local JSONL (`--checkpoint`):**
   - Connects to Neo4j or FalkorDB and exports:
     - `Episodic` nodes -> `episodes`
     - `Entity` nodes -> `entities`
     - `(:Episodic)-[:MENTIONS]->(:Entity)` relationships -> `episode_entities`
     - `(:Entity)-[:RELATES_TO]->(:Entity)` relationships -> `edges` (preserving `uuid`, `valid_at`, `invalid_at`, `created_at`, `expired_at`, `episodes`, `attributes`, and `group_id`)
   - Normalizes Neo4j integer/temporal types, deduplicates records, and writes `{ "kind": "...", "record": ... }` lines to the local JSONL checkpoint file (`orbstack-export.jsonl` by default; `*.jsonl` is gitignored).
2. **FK-Ordered Batch Upload (`POST /v1/admin/import`):**
   - Splits records into batches of at most `--batch-size` (`<= 50`, matching the server `MAX_IMPORT_RECORDS = 50` limit) in strict foreign-key order:
     1. `episodes`
     2. `entities`
     3. `episode_entities`
     4. `edges`
   - Calls `POST /v1/admin/import`, which writes directly to D1 (`ON CONFLICT DO UPDATE`), computes 768-dim embeddings only for entities/edges whose `text_sha256` changed, and upserts vectors to Vectorize using deterministic 51-byte IDs (`toVectorId` handles both standard UUIDs and non-UUID legacy IDs).
   - Writes progress after each completed batch to `<checkpoint>.state.json` so interrupted migrations can resume cleanly without duplicating records.

---

## 3. CLI Flags & Environment Variables

Run `npx tsx scripts/migrate-from-orbstack.ts --help` to inspect the built-in usage summary:

| Flag | Default | Env Fallback | Description |
| :--- | :--- | :--- | :--- |
| `--source <neo4j\|falkordb>` | None | None | Source database type (required unless `--resume` with existing JSONL) |
| `--uri <bolt://...\|redis://...>` | None | None | Source connection URI (required unless `--resume` with existing JSONL) |
| `--target <https://worker-url>` | None | None | Target `graphiti-cf` Worker base URL (required unless `--dry-run`) |
| `--api-key <gcf_...>` | None | `GRAPHITI_CF_API_KEY` | Tenant `admin` key or `BOOTSTRAP_ADMIN_TOKEN` (required unless `--dry-run`) |
| `--tenant-id <id>` | None | None | Target `tenant_id` (optional for tenant `admin` key; required with `BOOTSTRAP_ADMIN_TOKEN`) |
| `--group-id <group>` | `"main"` | None | Graph `group_id`. When explicitly set, filters source records to that group; when omitted, matches `"main"` or `NULL` and normalizes `NULL` to `"main"`. |
| `--checkpoint <path.jsonl>` | `"orbstack-export.jsonl"` | None | Local JSONL checkpoint path |
| `--dry-run` | `false` | None | Export (or read existing JSONL with `--resume`) and print batch/record counts without calling `/v1/admin/import` |
| `--resume` | `false` | None | Read `--checkpoint` JSONL and `<checkpoint>.state.json`, skip `completed_batch_indices`, and upload remaining batches |
| `--batch-size <1..50>` | `50` | None | Records per `POST /v1/admin/import` request (`1..50`) |
| `--username <user>` | None | `NEO4J_USER` / `NEO4J_USERNAME` | Neo4j username |
| `--password <pass>` | None | `NEO4J_PASSWORD` | Neo4j password |
| `--database <db>` | None | `NEO4J_DATABASE` | Neo4j database name |
| `--graph <name>` | `"graphiti"` | `FALKORDB_GRAPH` | FalkorDB graph key name |
| `--help`, `-h` | `false` | None | Print usage and exit |

If Cloudflare Access is enabled on your target Worker, export these environment variables so the script sends the service token headers on every `/v1/admin/import` request:

```bash
export CF_ACCESS_CLIENT_ID="<service-token-client-id>"
export CF_ACCESS_CLIENT_SECRET="<service-token-client-secret>"
```

---

## 4. Step-by-Step Migration Workflow

### Step 1: Dry-Run Export & Inspect Counts

Run a `--dry-run` first to export the graph to a local JSONL checkpoint and verify counts without mutating the remote Worker.

**Option A: From OrbStack Neo4j (`bolt://127.0.0.1:7687`)**

```bash
npx tsx scripts/migrate-from-orbstack.ts \
  --source neo4j \
  --uri bolt://127.0.0.1:7687 \
  --username neo4j \
  --password "<neo4j-password>" \
  --group-id main \
  --checkpoint orbstack-main.jsonl \
  --dry-run
```

**Option B: From OrbStack FalkorDB (`redis://127.0.0.1:6379`)**

```bash
npx tsx scripts/migrate-from-orbstack.ts \
  --source falkordb \
  --uri redis://127.0.0.1:6379 \
  --graph graphiti \
  --group-id main \
  --checkpoint orbstack-main.jsonl \
  --dry-run
```

The command prints a JSON summary to stdout:

```json
{
  "dry_run": true,
  "resumed": false,
  "checkpoint": "orbstack-main.jsonl",
  "group_id": "main",
  "batch_size": 50,
  "total_batches": 12,
  "counts": {
    "episodes": 80,
    "entities": 210,
    "episode_entities": 150,
    "edges": 140
  }
}
```

### Step 2: Upload to `graphiti-cf`

Once counts look right, upload using `--resume` (reads directly from `orbstack-main.jsonl` without re-querying Neo4j/FalkorDB) or run directly against the source:

```bash
export GRAPHITI_CF_API_KEY="gcf_<key_id>_<secret>"

npx tsx scripts/migrate-from-orbstack.ts \
  --resume \
  --checkpoint orbstack-main.jsonl \
  --target "https://graphiti-cf.<your-subdomain>.workers.dev" \
  --batch-size 50
```

> **Note:** If you are using `BOOTSTRAP_ADMIN_TOKEN` instead of a tenant `admin` key, pass `--tenant-id <tenant_id>`. If you encounter upstream embedding rate limits, lower `--batch-size` (for example, `--batch-size 25`) on a fresh run.

### Step 3: Resume After an Interruption

If the upload stops mid-way (network drop, rate limit, or timeout), re-run with `--resume` using the **same** `--checkpoint` and `--batch-size`:

```bash
npx tsx scripts/migrate-from-orbstack.ts \
  --resume \
  --checkpoint orbstack-main.jsonl \
  --target "https://graphiti-cf.<your-subdomain>.workers.dev" \
  --batch-size 50
```

The script reads `orbstack-main.jsonl.state.json`, validates that `batch_size` and `total_batches` match, skips all batches already listed in `completed_batch_indices`, and uploads the remaining batches in FK order.

---

## 5. Post-Migration Verification

Verify counts, provenance, and hybrid search against the target Worker:

```bash
export WORKER_URL="https://graphiti-cf.<your-subdomain>.workers.dev"
```

### 1. Check Graph & Vector Counts (`/v1/status`)

```bash
curl -fsS "${WORKER_URL}/v1/status" \
  -H "Authorization: Bearer ${GRAPHITI_CF_API_KEY}"
```

Confirm `counts.episodes`, `counts.entities`, and `counts.edges` match your dry-run summary, and inspect `vector_count` (included for `admin` keys) and `vector_capacity_warning`.

### 2. Verify Hybrid Search (`/v1/search/facts`)

Test active facts (`only_active: true`, the default) and historical/invalidated facts (`only_active: false`) to confirm bi-temporal edges and 768-dim Vectorize embeddings are both searchable:

```bash
curl -fsS -X POST "${WORKER_URL}/v1/search/facts" \
  -H "Authorization: Bearer ${GRAPHITI_CF_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "<known entity or topic from your graph>",
    "group_ids": ["main"],
    "max_facts": 10,
    "only_active": false
  }'
```

### 3. Verify Episode Provenance (`/v1/episodes` & `/v1/episodes/:uuid/entities`)

List imported episodes and spot-check `MENTIONS` links on one returned `uuid`:

```bash
curl -fsS "${WORKER_URL}/v1/episodes?group_id=main&last_n=5" \
  -H "Authorization: Bearer ${GRAPHITI_CF_API_KEY}"

curl -fsS "${WORKER_URL}/v1/episodes/<episode-uuid>/entities" \
  -H "Authorization: Bearer ${GRAPHITI_CF_API_KEY}"
```

### 4. Clean Up Local Export Files

After verifying the remote graph, delete local checkpoint files (`orbstack-main.jsonl` and `orbstack-main.jsonl.state.json`) if you do not want local copies on disk, and never commit `*.state.json` or `*.jsonl` to Git.
