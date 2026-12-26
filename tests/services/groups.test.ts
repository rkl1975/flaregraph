import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/index";
import { createTestAIProviders } from "../helpers/ai";
import { mintTestKey } from "../helpers/auth";
import { ensureTestMigrations, resetAllTables, seedTenant } from "../helpers/db";
import type { TestAppEnv } from "../helpers/env";
import { MockVectorize } from "../helpers/mock-vectorize";

const baseEnv = env as unknown as TestAppEnv;

describe("src/services/groups: registry (POST/GET /v1/groups, MCP register_group/list_groups, strict write enforcement)", () => {
  let vectorize = new MockVectorize();
  const mockAi = createTestAIProviders();
  const app = createApp({
    depsFactory: () => ({
      vectorizeBinding: vectorize,
      ai: mockAi,
    }),
  });

  let writeKey = "";
  let readKey = "";
  let restrictedWriteKey = "";

  beforeAll(async () => {
    await ensureTestMigrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await resetAllTables(baseEnv.DB);
    vectorize = new MockVectorize();

    await seedTenant(baseEnv.DB, { id: "t-groups", name: "Groups Tenant" });

    writeKey = (
      await mintTestKey(baseEnv, {
        tenantId: "t-groups",
        scopes: ["read", "write"],
        allowedGroupIds: null,
      })
    ).rawKey;
    readKey = (
      await mintTestKey(baseEnv, {
        tenantId: "t-groups",
        scopes: ["read"],
        allowedGroupIds: null,
      })
    ).rawKey;
    restrictedWriteKey = (
      await mintTestKey(baseEnv, {
        tenantId: "t-groups",
        scopes: ["read", "write"],
        allowedGroupIds: ["personal"],
      })
    ).rawKey;
  });

  async function req(path: string, key: string, init?: RequestInit): Promise<Response> {
    return await app.fetch(
      new Request(`https://brain.example.com${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${key}`,
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
      }),
      baseEnv,
      {} as ExecutionContext,
    );
  }

  it("registers groups idempotently, lists them, exposes them in /v1/status, and enforces strict writes", async () => {
    // Register first group (canonicalizes case)
    const createPersonal = await req("/v1/groups", writeKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "Personal", description: "Cross-project memory" }),
    });
    expect(createPersonal.status).toBe(201);
    const createdBody = (await createPersonal.json()) as {
      group_id: string;
      description: string | null;
      created: boolean;
    };
    expect(createdBody.group_id).toBe("personal");
    expect(createdBody.description).toBe("Cross-project memory");
    expect(createdBody.created).toBe(true);

    // Re-registering updates description idempotently (200)
    const updatePersonal = await req("/v1/groups", writeKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "personal", description: "Updated personal memory" }),
    });
    expect(updatePersonal.status).toBe(200);
    expect(((await updatePersonal.json()) as { created: boolean }).created).toBe(false);

    // Register second group
    const createRepo = await req("/v1/groups", writeKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "graphiti-cf" }),
    });
    expect(createRepo.status).toBe(201);

    // List groups via GET /v1/groups
    const listRes = await req("/v1/groups", readKey);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      count: number;
      groups: Array<{ group_id: string }>;
    };
    expect(listBody.count).toBe(2);
    expect(listBody.groups.map((g) => g.group_id)).toEqual(["graphiti-cf", "personal"]);

    // Exposed in GET /v1/status
    const statusRes = await req("/v1/status", readKey);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { registered_groups: string[] };
    expect(statusBody.registered_groups).toEqual(["graphiti-cf", "personal"]);

    // Unregistered group_id is rejected on add_triplet with valid list
    const badTriplet = await req("/v1/triplets", writeKey, {
      method: "POST",
      body: JSON.stringify({
        group_id: "graphiti_typo",
        source_entity: { name: "A" },
        target_entity: { name: "B" },
        edge: { name: "USES", fact: "A uses B" },
      }),
    });
    expect(badTriplet.status).toBe(400);
    const badTripletBody = (await badTriplet.json()) as { error: string; message: string };
    expect(badTripletBody.error).toBe("unknown_group");
    expect(badTripletBody.message).toContain("graphiti-cf, personal");

    // Unregistered group_id is rejected on POST /v1/episodes
    const badEpisode = await req("/v1/episodes", writeKey, {
      method: "POST",
      body: JSON.stringify({
        group_id: "unregistered-proj",
        name: "Test",
        episode_body: "Should fail",
      }),
    });
    expect(badEpisode.status).toBe(400);
    expect(((await badEpisode.json()) as { error: string }).error).toBe("unknown_group");

    // Registered group_id succeeds on add_triplet
    const goodTriplet = await req("/v1/triplets", writeKey, {
      method: "POST",
      body: JSON.stringify({
        group_id: "Graphiti-CF",
        source_entity: { name: "graphiti-cf" },
        target_entity: { name: "D1" },
        edge: { name: "USES", fact: "graphiti-cf uses D1" },
      }),
    });
    expect(goodTriplet.status).toBe(200);
  });

  it("blocks restricted non-admin write keys from activating strict group mode on a 0-group tenant (SEC-014)", async () => {
    const blocked = await req("/v1/groups", restrictedWriteKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "personal" }),
    });
    expect(blocked.status).toBe(403);

    // Other unregistered group stays writable because strict mode was not enabled
    const groupBWrite = await req("/v1/triplets", writeKey, {
      method: "POST",
      body: JSON.stringify({
        group_id: "other-group",
        source_entity: { name: "Alpha" },
        target_entity: { name: "Beta" },
        edge: { name: "LINKS", fact: "Alpha links Beta" },
      }),
    });
    expect(groupBWrite.status).toBe(200);

    // Unrestricted write key can register the first group and activate strict mode
    const firstAllowed = await req("/v1/groups", writeKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "personal" }),
    });
    expect(firstAllowed.status).toBe(201);

    // Once strict mode is active, restricted key can idempotently update its own allowed group
    const restrictedUpdate = await req("/v1/groups", restrictedWriteKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "personal", description: "Updated by restricted key" }),
    });
    expect(restrictedUpdate.status).toBe(200);
  });

  it("enforces read/write scopes and allowed_group_ids isolation on group registry", async () => {
    await req("/v1/groups", writeKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "personal" }),
    });
    await req("/v1/groups", writeKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "secret-proj" }),
    });

    // Read-only key cannot register groups
    const readCreate = await req("/v1/groups", readKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "nope" }),
    });
    expect(readCreate.status).toBe(403);

    // Restricted key cannot register out-of-scope group
    const restrictedCreate = await req("/v1/groups", restrictedWriteKey, {
      method: "POST",
      body: JSON.stringify({ group_id: "other-proj" }),
    });
    expect(restrictedCreate.status).toBe(403);

    // Restricted key only sees its allowed groups in /v1/groups and /v1/status
    const restrictedList = await req("/v1/groups", restrictedWriteKey);
    expect(restrictedList.status).toBe(200);
    const listBody = (await restrictedList.json()) as { groups: Array<{ group_id: string }> };
    expect(listBody.groups.map((g) => g.group_id)).toEqual(["personal"]);

    const restrictedStatus = await req("/v1/status", restrictedWriteKey);
    expect(restrictedStatus.status).toBe(200);
    expect(
      ((await restrictedStatus.json()) as { registered_groups: string[] }).registered_groups,
    ).toEqual(["personal"]);
  });

  it("persists API key label and episode created_by_key_id + agent_id attribution", async () => {
    const createKeyRes = await req("/v1/admin/keys", baseEnv.BOOTSTRAP_ADMIN_TOKEN ?? "", {
      method: "POST",
      body: JSON.stringify({
        tenant_id: "t-groups",
        label: "antigravity-mac",
        scopes: ["read", "write"],
      }),
    });
    expect(createKeyRes.status).toBe(201);
    const keyBody = (await createKeyRes.json()) as {
      key: { id: string; label: string | null };
      api_key: string;
    };
    expect(keyBody.key.label).toBe("antigravity-mac");

    await baseEnv.DB.prepare(
      `INSERT INTO episodes (
        tenant_id, uuid, group_id, name, source, source_description,
        created_by_key_id, agent_id, content, content_sha256, reference_time, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        "t-groups",
        "ep-attr-1",
        "personal",
        "Attributed Episode",
        "text",
        "antigravity-session",
        keyBody.key.id,
        "antigravity:conv-abc-123",
        "FlareGraph tracks multi-agent writes.",
        "sha-attr-1",
        "2026-12-07T00:00:00.000Z",
        "2026-12-07T00:00:00.000Z",
      )
      .run();

    const listEp = await req("/v1/episodes?group_id=personal", keyBody.api_key);
    expect(listEp.status).toBe(200);
    const epBody = (await listEp.json()) as {
      episodes: Array<{ created_by_key_id?: string | null; agent_id?: string | null }>;
    };
    expect(epBody.episodes[0]?.created_by_key_id).toBe(keyBody.key.id);
    expect(epBody.episodes[0]?.agent_id).toBe("antigravity:conv-abc-123");
  });
});
