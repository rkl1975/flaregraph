import { describe, expect, it } from "vitest";
import type { IngestionDlqRecord as DlqRecordReexport } from "../../src/db/dlq";
import type {
  ApiKeyRecord,
  ApiKeyRow,
  CommunityRecord,
  ConfirmTokenRecord,
  EdgeRecord,
  EntityRecord,
  EpisodeEntityRecord,
  EpisodeRecord,
  GroupRecord,
  IngestionDlqRecord,
  SagaRecord,
  TenantRecord,
} from "../../src/db/types";
import type {
  CommunityRecord as ServiceCommunityRecord,
  GroupRecord as ServiceGroupRecord,
} from "../../src/services/graphiti";

describe("src/db/types canonical row exports", () => {
  it("keeps backwards-compatible re-exports type-identical to src/db/types.ts", () => {
    // Compile-time structural equivalence checks across all D1 tables (0001..0004).
    const sampleTenant: TenantRecord = {
      id: "t1",
      name: "Tenant 1",
      llm_provider: null,
      embedding_provider: null,
      decision_provider: null,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    expect(sampleTenant.id).toBe("t1");

    const sampleKeyRow: ApiKeyRow = {
      id: "k1",
      tenant_id: "t1",
      label: null,
      scopes: '["read"]',
      allowed_group_ids: null,
      created_at: 1,
      expires_at: null,
      revoked_at: null,
    };
    const sampleKey: ApiKeyRecord = {
      id: sampleKeyRow.id,
      tenant_id: sampleKeyRow.tenant_id,
      label: sampleKeyRow.label,
      scopes: ["read"],
      allowed_group_ids: null,
      created_at: sampleKeyRow.created_at,
      expires_at: sampleKeyRow.expires_at,
      revoked_at: sampleKeyRow.revoked_at,
    };
    expect(sampleKey.id).toBe("k1");

    const sampleEpisode: EpisodeRecord = {
      tenant_id: "t1",
      uuid: "ep1",
      group_id: "g1",
      name: "Ep",
      source: "text",
      source_description: null,
      created_by_key_id: null,
      agent_id: null,
      content: "hello",
      content_sha256: "abc",
      reference_time: "2026-01-01T00:00:00.000Z",
      saga: null,
      saga_previous_episode_uuid: null,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    expect(sampleEpisode.uuid).toBe("ep1");

    const sampleEntity: EntityRecord = {
      tenant_id: "t1",
      uuid: "en1",
      group_id: "g1",
      name: "Alice",
      normalized_name: "alice",
      labels: '["Person"]',
      summary: "Engineer",
      text_sha256: "def",
      attributes: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    expect(sampleEntity.uuid).toBe("en1");

    const sampleEpisodeEntity: EpisodeEntityRecord = {
      tenant_id: "t1",
      group_id: "g1",
      episode_uuid: "ep1",
      entity_uuid: "en1",
      created_at: "2026-01-01T00:00:00.000Z",
    };
    expect(sampleEpisodeEntity.entity_uuid).toBe("en1");

    const sampleEdge: EdgeRecord = {
      tenant_id: "t1",
      uuid: "ed1",
      group_id: "g1",
      source_node_uuid: "en1",
      target_node_uuid: "en2",
      name: "KNOWS",
      fact: "Alice knows Bob",
      text_sha256: "ghi",
      episodes: '["ep1"]',
      created_at: "2026-01-01T00:00:00.000Z",
      valid_at: null,
      invalid_at: null,
      expired_at: null,
      attributes: null,
    };
    expect(sampleEdge.uuid).toBe("ed1");

    const sampleCommunity: CommunityRecord = {
      tenant_id: "t1",
      uuid: "c1",
      group_id: "g1",
      name: "Community 1",
      summary: "Summary",
      member_entity_uuids: '["en1"]',
      text_sha256: "jkl",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    const reexportCommunity: ServiceCommunityRecord = sampleCommunity;
    expect(reexportCommunity.uuid).toBe("c1");

    const sampleSaga: SagaRecord = {
      tenant_id: "t1",
      uuid: "s1",
      group_id: "g1",
      name: "Saga 1",
      summary: null,
      episode_uuids: '["ep1"]',
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    expect(sampleSaga.uuid).toBe("s1");

    const sampleConfirmToken: ConfirmTokenRecord = {
      token_hash: "hash",
      tenant_id: "t1",
      key_id: "k1",
      action: "clear_graph",
      params_hash: "phash",
      expires_at: 2,
      used_at: null,
    };
    expect(sampleConfirmToken.token_hash).toBe("hash");

    const sampleDlq: IngestionDlqRecord = {
      id: "d1",
      tenant_id: "t1",
      group_id: "g1",
      workflow_id: "wf1",
      episode_uuid: "ep1",
      step_name: "extract",
      error_message: "boom",
      payload: "{}",
      created_at: 1,
      replayed_at: null,
    };
    const reexportDlq: DlqRecordReexport = sampleDlq;
    expect(reexportDlq.id).toBe("d1");

    const sampleGroup: GroupRecord = {
      tenant_id: "t1",
      group_id: "g1",
      description: null,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const reexportGroup: ServiceGroupRecord = sampleGroup;
    expect(reexportGroup.group_id).toBe("g1");
  });
});
