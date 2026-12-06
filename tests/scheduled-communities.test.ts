import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTenant } from "../src/db/tenants";
import type { AppEnv } from "../src/types/env";
import type { BuildCommunitiesParams } from "../src/workflows/build-communities";
import { runScheduledCommunities } from "../src/workflows/scheduled-communities";

const testEnv = env as unknown as AppEnv;

describe("S7.2 feature-flagged scheduled build_communities Cron handler", () => {
  beforeAll(async () => {
    if (testEnv.TEST_MIGRATIONS) {
      await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    }
  });

  beforeEach(async () => {
    await testEnv.DB.batch([
      testEnv.DB.prepare("DELETE FROM communities"),
      testEnv.DB.prepare("DELETE FROM edges"),
      testEnv.DB.prepare("DELETE FROM entities"),
      testEnv.DB.prepare("DELETE FROM tenants"),
    ]);
  });

  it("is a strict no-op (0 DB queries, 0 workflow calls) when FEATURE_SCHEDULED_COMMUNITIES is false", async () => {
    const prepareSpy = vi.spyOn(testEnv.DB, "prepare");
    const wfCreate = vi.fn(async () => ({ id: "wf-1" }));

    const result = await runScheduledCommunities(
      { ...testEnv, FEATURE_SCHEDULED_COMMUNITIES: "false" },
      {
        db: testEnv.DB,
        workflow: { create: wfCreate } as unknown as Workflow<BuildCommunitiesParams>,
      },
    );

    expect(result).toEqual({ enabled: false, checked: 0, enqueued: 0, groups: [] });
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(wfCreate).not.toHaveBeenCalled();
    prepareSpy.mockRestore();
  });

  it("enqueues BuildCommunitiesWorkflow only for stale groups up to SCHEDULED_COMMUNITIES_MAX_GROUPS", async () => {
    await createTenant(testEnv.DB, { id: "t-cron", name: "Cron Tenant" });

    // Seed 3 groups: g-fresh (community newer than edge), g-stale-1 (no community), g-stale-2 (edge newer than community)
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO entities (tenant_id, uuid, group_id, name, normalized_name, labels, summary, text_sha256, created_at, updated_at)
           VALUES ('t-cron', 'e1', 'g-fresh', 'A', 'a', '[]', '', 'h1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
                  ('t-cron', 'e2', 'g-fresh', 'B', 'b', '[]', '', 'h2', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
                  ('t-cron', 'e3', 'g-stale-1', 'C', 'c', '[]', '', 'h3', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z'),
                  ('t-cron', 'e4', 'g-stale-1', 'D', 'd', '[]', '', 'h4', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z'),
                  ('t-cron', 'e5', 'g-stale-2', 'E', 'e', '[]', '', 'h5', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'),
                  ('t-cron', 'e6', 'g-stale-2', 'F', 'f', '[]', '', 'h6', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO edges (tenant_id, uuid, group_id, source_node_uuid, target_node_uuid, name, fact, text_sha256, episodes, created_at)
           VALUES ('t-cron', 'ed1', 'g-fresh', 'e1', 'e2', 'REL', 'A->B', 'eh1', '[]', '2026-12-01T00:00:00.000Z'),
                  ('t-cron', 'ed2', 'g-stale-1', 'e3', 'e4', 'REL', 'C->D', 'eh2', '[]', '2026-12-02T00:00:00.000Z'),
                  ('t-cron', 'ed3', 'g-stale-2', 'e5', 'e6', 'REL', 'E->F', 'eh3', '[]', '2026-12-05T00:00:00.000Z')`,
      ),
      testEnv.DB.prepare(
        `INSERT INTO communities (tenant_id, uuid, group_id, name, summary, member_entity_uuids, created_at, updated_at)
           VALUES ('t-cron', 'c1', 'g-fresh', 'Fresh', 'Fresh sum', '["e1","e2"]', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z'),
                  ('t-cron', 'c2', 'g-stale-2', 'Old', 'Old sum', '["e5","e6"]', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      ),
    ]);

    let counter = 0;
    const wfCreate = vi.fn(async ({ params }: { params: BuildCommunitiesParams }) => {
      counter += 1;
      return { id: `wf-${counter}-${params.groupId}` };
    });

    // Cap to 1 -> picks most recently updated stale group (g-stale-2)
    const capped = await runScheduledCommunities(
      {
        ...testEnv,
        FEATURE_SCHEDULED_COMMUNITIES: "true",
        SCHEDULED_COMMUNITIES_MAX_GROUPS: "1",
      },
      {
        db: testEnv.DB,
        workflow: { create: wfCreate } as unknown as Workflow<BuildCommunitiesParams>,
      },
    );
    expect(capped.enabled).toBe(true);
    expect(capped.enqueued).toBe(1);
    expect(capped.groups[0]?.groupId).toBe("g-stale-2");

    // Cap to 5 -> picks both stale groups, skips g-fresh
    wfCreate.mockClear();
    const allStale = await runScheduledCommunities(
      {
        ...testEnv,
        FEATURE_SCHEDULED_COMMUNITIES: "true",
        SCHEDULED_COMMUNITIES_MAX_GROUPS: "5",
      },
      {
        db: testEnv.DB,
        workflow: { create: wfCreate } as unknown as Workflow<BuildCommunitiesParams>,
      },
    );
    expect(allStale.enqueued).toBe(2);
    expect(allStale.groups.map((g) => g.groupId)).toEqual(["g-stale-2", "g-stale-1"]);
  });
});
