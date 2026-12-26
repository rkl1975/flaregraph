import type { Scope } from "../auth/types";

/**
 * Canonical D1 table row interfaces matching `migrations/0001_initial.sql`
 * through `migrations/0005_api_key_lineage.sql`.
 */

export interface TenantRecord {
  id: string;
  name: string;
  llm_provider: string | null;
  embedding_provider: string | null;
  decision_provider: string | null;
  created_at: string;
}

export interface ApiKeyRow {
  id: string;
  tenant_id: string;
  key_hash?: string;
  label: string | null;
  scopes: string;
  allowed_group_ids: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_by_key_id?: string | null;
}

export interface ApiKeyRecord {
  id: string;
  tenant_id: string;
  label: string | null;
  scopes: Scope[];
  allowed_group_ids: string[] | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_by_key_id?: string | null;
}

export interface EpisodeRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  name: string;
  source: string;
  source_description: string | null;
  created_by_key_id?: string | null;
  agent_id?: string | null;
  content: string;
  content_sha256: string;
  reference_time: string;
  saga: string | null;
  saga_previous_episode_uuid: string | null;
  created_at: string;
}

export interface EntityRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  name: string;
  normalized_name: string;
  labels: string;
  summary: string;
  text_sha256: string;
  attributes: string | null;
  created_at: string;
  updated_at: string;
}

export interface EpisodeEntityRecord {
  tenant_id: string;
  group_id: string;
  episode_uuid: string;
  entity_uuid: string;
  created_at: string;
}

export interface EdgeRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
  text_sha256: string;
  episodes: string;
  created_at: string;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  attributes: string | null;
}

export interface CommunityRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  name: string;
  summary: string;
  member_entity_uuids: string;
  text_sha256: string;
  created_at: string;
  updated_at: string;
}

export interface SagaRecord {
  tenant_id: string;
  uuid: string;
  group_id: string;
  name: string;
  summary: string | null;
  episode_uuids: string;
  updated_at: string;
}

export interface ConfirmTokenRecord {
  token_hash: string;
  tenant_id: string;
  key_id: string;
  action: string;
  params_hash: string;
  expires_at: number;
  used_at: number | null;
}

export interface IngestionDlqRecord {
  id: string;
  tenant_id: string;
  group_id: string;
  workflow_id: string;
  episode_uuid: string | null;
  step_name: string;
  error_message: string;
  payload: string;
  created_at: number;
  replayed_at: number | null;
}

export interface GroupRecord {
  tenant_id: string;
  group_id: string;
  description: string | null;
  created_at: string;
}
