import { applyD1Migrations } from "cloudflare:test";
import { createTenant } from "../../src/db/tenants";
import type { TenantRecord } from "../../src/db/types";
import { DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_MS } from "./constants";
import type { TestD1Migration } from "./env";

export { DEFAULT_TEST_NOW_ISO, DEFAULT_TEST_NOW_MS };

/**
 * Every user table defined across migrations 0001-0006 in foreign-key-safe
 * deletion order (child tables before parent tables).
 * Content-backed FTS5 virtual tables (`entities_fts`, `edges_fts`) are cleared
 * automatically by their `AFTER DELETE` triggers when `entities` and `edges` are emptied.
 */
export const ALL_USER_TABLES = [
  "ingestion_dlq",
  "confirm_tokens",
  "sagas",
  "communities",
  "edges",
  "episode_entities",
  "entities",
  "episodes",
  "groups",
  "tenant_usage_counters",
  "api_keys",
  "tenants",
] as const;

const appliedMigrationPromises = new WeakMap<D1Database, Promise<void>>();

/**
 * Idempotent once-per-DB-instance helper that applies D1 migrations in `beforeAll`.
 * Safe to invoke multiple times in the same file without redundant migration runs.
 */
export async function ensureTestMigrations(
  db: D1Database,
  migrations?: readonly TestD1Migration[],
): Promise<void> {
  if (!migrations || migrations.length === 0) {
    return;
  }

  const existing = appliedMigrationPromises.get(db);
  if (existing) {
    await existing;
    return;
  }

  const pending = applyD1Migrations(db, [...migrations]).catch((err) => {
    appliedMigrationPromises.delete(db);
    throw err;
  });
  appliedMigrationPromises.set(db, pending);
  await pending;
}

/**
 * Deletes all rows from every user table (migrations 0001-0006, including `groups`)
 * in a single foreign-key-safe D1 batch.
 */
export async function resetAllTables(db: D1Database): Promise<void> {
  await db.batch(ALL_USER_TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
}

export interface SeedTenantOptions {
  id?: string;
  name?: string;
  llmProvider?: string | null;
  embeddingProvider?: string | null;
  decisionProvider?: string | null;
  createdAt?: string;
}

/**
 * Inserts a tenant row into D1 with sensible test defaults.
 */
export async function seedTenant(
  db: D1Database,
  opts: SeedTenantOptions = {},
): Promise<TenantRecord> {
  const id = opts.id ?? "tenant-test";
  return createTenant(db, {
    id,
    name: opts.name ?? `Tenant ${id}`,
    llmProvider: opts.llmProvider ?? null,
    embeddingProvider: opts.embeddingProvider ?? null,
    decisionProvider: opts.decisionProvider ?? null,
    createdAt: opts.createdAt ?? DEFAULT_TEST_NOW_ISO,
  });
}
