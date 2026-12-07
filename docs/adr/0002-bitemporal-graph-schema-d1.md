# ADR-0002: Bi-Temporal Graph Data Model & SQLite D1 Schema

- **Status:** `Accepted`
- **Date:** 2026-12-06
- **Deciders:** Engineering Architecture
- **Related Issues / PRs:** PR #1, Epic #2
- **Affected Subsystems:** D1 Schema, Graph Storage, Search, Migrations

---

## 1. Context and Problem Statement

Graphiti models knowledge as a bi-temporal graph of episodes, entity nodes, relational fact edges (with validity and expiration windows), communities, and sagas, queried via hybrid semantic + BM25 + graph traversal search. Cloudflare D1 provides serverless SQLite without Cypher, so we need a normalized relational schema that preserves bi-temporal semantics, multi-tenant partitioning, and full-text search.

## 2. Decision Drivers

- **Driver 1 (Bi-Temporal Parity):** Preserve `valid_at`, `invalid_at`, `created_at`, and `expired_at` without silently overwriting historical facts.
- **Driver 2 (Tenant Isolation):** Every table must carry `tenant_id` and `group_id` indexes so cross-tenant data leakage is structurally prevented.
- **Driver 3 (Search & Traversal):** Support BM25 keyword search (SQLite FTS5) and multi-hop traversal (`WITH RECURSIVE`) within D1's Free Tier read/write limits.

## 3. Considered Options

1. **Option 1 (Chosen):** Normalized D1 SQLite tables (`episodes`, `entities`, `episode_entities`, `edges`, `communities`, `sagas`, `confirm_tokens`, `ingestion_dlq`) with composite `PRIMARY KEY (tenant_id, uuid)`, composite FKs, directional edge indexes, integer Unix epoch ms timestamps for auth/expiry, external-content FTS5 virtual tables kept in sync via `'delete'` triggers (forbidding `INSERT OR REPLACE`), and forward-only SQL migrations.
2. **Option 2:** Single JSON-blob document table in D1 with application-side filtering.
3. **Option 3:** Per-tenant SQLite Durable Objects instead of shared D1.

## 4. Decision Outcome

**Chosen option:** **Option 1: Normalized D1 Schema with FTS5 Triggers & Forward-Only Migrations**, because it enables indexed multi-hop `WITH RECURSIVE` queries, native BM25 via FTS5, atomic single-use `confirm_token` updates, and simple backup/export.

### Consequences

- **Positive:**
  - Native external-content SQLite FTS5 BM25 ranking (`content='entities', content_rowid='rowid'`) without O(N) deletes or external search engines.
  - Deterministic cycle-safe undirected multi-hop traversal (default 2 hops, hard cap 3 hops, max 200 visited rows) via recursive CTEs and directional indexes on `(tenant_id, group_id, source/target_node_uuid, invalid_at)`.
  - `episode_entities` (`MENTIONS`) join table supports `get_episode_entities` and OrbStack provenance parity without full-table JSON scans.
  - Forward-only numbered migrations (`migrations/0001_initial.sql`, ...) prevent destructive drift.
- **Negative / Trade-offs:**
  - SQLite triggers add slight write overhead per entity/edge mutation; acceptable given personal write volume (~2k rows/day vs. 100k Free limit).
- **Security & FinOps Impact:**
  - **Tenant Isolation / Auth Impact:** Composite indexes on `(tenant_id, group_id, ...)` enforce fast tenant-scoped reads/writes.
  - **Monthly Cloud / AI Cost Impact:** $0/month within D1 Free Tier (500 MB/DB, 5M reads/day, 100k writes/day).

## 5. Pros and Cons of the Options

### Option 1: Normalized D1 + FTS5 + Recursive CTEs
- **Good, because** it supports indexed temporal filters, FTS5 BM25, and SQL joins natively.
- **Bad, because** Cypher queries from upstream Graphiti must be translated into parameterized SQL.

### Option 2: JSON-Blob Table
- **Good, because** schema setup is trivial.
- **Bad, because** full-table scans quickly exhaust D1's 5M daily row-read budget and break FTS5/traversal performance.

### Option 3: Per-Tenant Durable Objects
- **Good, because** each tenant gets isolated SQLite storage.
- **Bad, because** cross-group admin diagnostics, migrations, and simple Wrangler CLI workflows are more complex than D1 for v1.

## 6. Verification & Rollback Plan

- **Verification:** Automated Vitest D1 migration tests, FTS5 trigger parity tests, and `scripts/lint-invariants.py` checking migration immutability.
- **Rollback / Migration:** Forward-only additive migrations; never edit already-merged migration files.
