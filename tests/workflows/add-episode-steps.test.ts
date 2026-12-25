import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertSagaEpisode } from "../../src/workflows/add-episode-steps";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";

const testEnv = env as unknown as TestAppEnv;

describe("src/workflows/add-episode-steps: upsertSagaEpisode", () => {
  beforeAll(async () => {
    await ensureTestMigrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(testEnv.DB);
  });

  it("deduplicates repeated episode UUIDs and ignores empty entries via parseDistinctJsonStringArray", async () => {
    await seedTenant(testEnv.DB, { id: "t-saga", name: "Saga Tenant" });
    await testEnv.DB.prepare(
      `INSERT INTO sagas (tenant_id, uuid, group_id, name, summary, episode_uuids, updated_at)
       VALUES ('t-saga', 'saga-1', 'main', 'launch', NULL, '["ep-1","ep-1","",null,"ep-2"]', '2026-12-06T00:00:00.000Z')`,
    ).run();

    const result = await upsertSagaEpisode({
      db: testEnv.DB,
      tenantId: "t-saga",
      groupId: "main",
      sagaName: "launch",
      episodeUuid: "ep-3",
      updatedAt: "2026-12-06T01:00:00.000Z",
    });

    expect(result).toEqual({
      sagaUuid: "saga-1",
      episodeCount: 3,
    });
  });
});
