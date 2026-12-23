import { z } from "zod";

const textEncoder = new TextEncoder();

export const MAX_IDENTIFIER_UTF8_BYTES = 64;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_TRAVERSAL_HOPS = 3;
export const MAX_IMPORT_RECORDS = 50;
export const MAX_BATCH_EPISODES = 100;
export const MAX_KEY_ALLOWED_GROUPS = 40;
export const MAX_DLQ_LIMIT = 200;
export const MAX_EPISODE_BODY_CHARS = 32_768;
export const MAX_SCHEMA_TYPE_ENTRIES = 20;
export const MAX_SCHEMA_TYPE_VALUE_CHARS = 100;

const BoundedTypeHintRecordSchema = z
  .record(
    z.string().trim().min(1).max(64),
    z.union([z.string().max(MAX_SCHEMA_TYPE_VALUE_CHARS), z.boolean(), z.number()]),
  )
  .refine((rec) => Object.keys(rec).length <= MAX_SCHEMA_TYPE_ENTRIES, {
    message: `Must not exceed ${MAX_SCHEMA_TYPE_ENTRIES} entries`,
  });

export function Utf8MaxBytesSchema(maxBytes = MAX_IDENTIFIER_UTF8_BYTES, fieldName = "identifier") {
  return z
    .string()
    .trim()
    .min(1, `${fieldName} must be a non-empty string`)
    .refine((value) => textEncoder.encode(value).byteLength <= maxBytes, {
      message: `${fieldName} must not exceed ${maxBytes} UTF-8 bytes`,
    });
}

export const GROUP_ID_SLUG_PATTERN = /^[a-z0-9_][a-z0-9._-]{0,63}$/;

export const TenantIdSchema = Utf8MaxBytesSchema(MAX_IDENTIFIER_UTF8_BYTES, "tenant_id");
export const GroupIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "group_id must be a non-empty string")
  .regex(
    GROUP_ID_SLUG_PATTERN,
    "group_id must be a lowercase slug matching ^[a-z0-9_][a-z0-9._-]{0,63}$",
  )
  .refine((value) => textEncoder.encode(value).byteLength <= MAX_IDENTIFIER_UTF8_BYTES, {
    message: `group_id must not exceed ${MAX_IDENTIFIER_UTF8_BYTES} UTF-8 bytes`,
  });
export const EpisodeSourceSchema = z.enum(["text", "json", "message"]);
export type EpisodeSource = z.infer<typeof EpisodeSourceSchema>;
export const NonEmptyStringSchema = z.string().trim().min(1);
export const RecordIdSchema = z.string().trim().min(1).max(128);

export function canonicalizeIsoTimestamp(value: string): string {
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs)) {
    throw new Error("Must be a valid ISO-8601 timestamp");
  }
  return new Date(parsedMs).toISOString();
}

export const IsoTimestampSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), {
    message: "Must be a valid ISO-8601 timestamp",
  });

const CanonicalIsoTimestampSchema = IsoTimestampSchema.transform(canonicalizeIsoTimestamp);

export const ScopeSchema = z.enum(["read", "write", "admin"]);
export const LlmProviderSchema = z.enum(["gemini", "openai", "workers-ai", "openai-compat"]);
export const EmbeddingProviderSchema = z.enum(["workers-ai", "gemini", "openai"]);
export const DecisionProviderSchema = z.enum(["jev", "workers-ai", "gemini", "openai"]);

export const AddMemorySchema = z
  .object({
    tenant_id: TenantIdSchema.optional(),
    name: NonEmptyStringSchema,
    episode_body: z.string().min(1).max(MAX_EPISODE_BODY_CHARS).optional(),
    content: z.string().min(1).max(MAX_EPISODE_BODY_CHARS).optional(),
    group_id: GroupIdSchema.default("main"),
    source: EpisodeSourceSchema.default("text"),
    source_description: z.string().max(512).optional(),
    agent_id: z.string().trim().min(1).max(128).optional(),
    reference_time: IsoTimestampSchema.optional(),
    uuid: RecordIdSchema.optional(),
    saga: NonEmptyStringSchema.optional(),
    saga_previous_episode_uuid: RecordIdSchema.optional(),
    entity_types: BoundedTypeHintRecordSchema.optional(),
    edge_types: BoundedTypeHintRecordSchema.optional(),
  })
  .refine(
    (data) =>
      (typeof data.episode_body === "string" && data.episode_body.trim().length > 0) ||
      (typeof data.content === "string" && data.content.trim().length > 0),
    {
      message: "Either episode_body or content must be provided as a non-empty string",
      path: ["episode_body"],
    },
  );
export type AddMemoryInput = z.infer<typeof AddMemorySchema>;

export const AddMemoryBatchSchema = z.object({
  episodes: z.array(AddMemorySchema).min(1).max(MAX_BATCH_EPISODES),
});
export type AddMemoryBatchInput = z.infer<typeof AddMemoryBatchSchema>;

export const SearchFactsSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  query: NonEmptyStringSchema,
  group_ids: z.array(GroupIdSchema).max(MAX_SEARCH_LIMIT).optional(),
  max_facts: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
  center_node_uuid: RecordIdSchema.optional(),
  edge_types: z.array(NonEmptyStringSchema).max(MAX_SEARCH_LIMIT).optional(),
  only_active: z.boolean().default(true),
  valid_at: CanonicalIsoTimestampSchema.optional(),
  invalid_at: CanonicalIsoTimestampSchema.optional(),
  max_hops: z.number().int().min(1).max(MAX_TRAVERSAL_HOPS).default(2),
  rerank: z.boolean().optional(),
  mmr: z.boolean().optional(),
  mmr_lambda: z.number().min(0).max(1).optional(),
});
export type SearchFactsInput = z.infer<typeof SearchFactsSchema>;

export const SearchNodesSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  query: NonEmptyStringSchema,
  group_ids: z.array(GroupIdSchema).max(MAX_SEARCH_LIMIT).optional(),
  max_nodes: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
  center_node_uuid: RecordIdSchema.optional(),
  edge_types: z.array(NonEmptyStringSchema).max(MAX_SEARCH_LIMIT).optional(),
  only_active: z.boolean().optional(),
  max_hops: z.number().int().min(1).max(MAX_TRAVERSAL_HOPS).default(2),
  rerank: z.boolean().optional(),
  mmr: z.boolean().optional(),
  mmr_lambda: z.number().min(0).max(1).optional(),
});
export type SearchNodesInput = z.infer<typeof SearchNodesSchema>;

export const TripletEntitySchema = z.object({
  uuid: RecordIdSchema.optional(),
  name: NonEmptyStringSchema,
  labels: z.array(NonEmptyStringSchema).optional(),
  summary: z.string().optional(),
  attributes: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type TripletEntitySchemaInput = z.infer<typeof TripletEntitySchema>;

export const TripletEdgeSchema = z.object({
  uuid: RecordIdSchema.optional(),
  name: NonEmptyStringSchema,
  fact: NonEmptyStringSchema,
  valid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  invalid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  expired_at: CanonicalIsoTimestampSchema.nullable().optional(),
  attributes: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type TripletEdgeSchemaInput = z.infer<typeof TripletEdgeSchema>;

export const AddTripletSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.default("main"),
  source_entity: TripletEntitySchema,
  target_entity: TripletEntitySchema,
  edge: TripletEdgeSchema,
});
export type AddTripletSchemaInput = z.infer<typeof AddTripletSchema>;

export const GetEpisodesSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.optional(),
  last_n: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
});
export type GetEpisodesInput = z.infer<typeof GetEpisodesSchema>;

export const GetEpisodeEntitiesSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  uuid: RecordIdSchema,
});
export type GetEpisodeEntitiesInput = z.infer<typeof GetEpisodeEntitiesSchema>;

export const GetEdgeSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  uuid: RecordIdSchema,
});
export type GetEdgeInput = z.infer<typeof GetEdgeSchema>;

export const DeleteEpisodeSchema = z.object({
  uuid: RecordIdSchema,
  tenant_id: TenantIdSchema.optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type DeleteEpisodeInput = z.infer<typeof DeleteEpisodeSchema>;

export const DeleteEdgeSchema = z.object({
  uuid: RecordIdSchema,
  tenant_id: TenantIdSchema.optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type DeleteEdgeInput = z.infer<typeof DeleteEdgeSchema>;

export const ClearGraphSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.optional(),
  group_ids: z.array(GroupIdSchema).max(MAX_SEARCH_LIMIT).optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});

export const ReembedGraphSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.default("main"),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type ReembedGraphInput = z.infer<typeof ReembedGraphSchema>;
export type ClearGraphInput = z.infer<typeof ClearGraphSchema>;

export const BuildCommunitiesSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.default("main"),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type BuildCommunitiesInput = z.infer<typeof BuildCommunitiesSchema>;

export const ListCommunitiesSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.optional(),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(20),
});
export type ListCommunitiesInput = z.infer<typeof ListCommunitiesSchema>;

export const SummarizeSagaSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.default("main"),
  saga_name: NonEmptyStringSchema,
});
export type SummarizeSagaSchemaInput = z.infer<typeof SummarizeSagaSchema>;

export const GetStatusSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
});
export type GetStatusInput = z.infer<typeof GetStatusSchema>;

export const RegisterGroupSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema,
  description: z.string().trim().max(512).optional(),
});
export type RegisterGroupInput = z.infer<typeof RegisterGroupSchema>;

export const ListGroupsSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
});
export type ListGroupsInput = z.infer<typeof ListGroupsSchema>;

export const CreateTenantSchema = z.object({
  id: TenantIdSchema,
  name: NonEmptyStringSchema.max(200),
  llm_provider: LlmProviderSchema.nullable().optional(),
  embedding_provider: EmbeddingProviderSchema.nullable().optional(),
  decision_provider: DecisionProviderSchema.nullable().optional(),
});
export type CreateTenantSchemaInput = z.infer<typeof CreateTenantSchema>;

export const CreateKeySchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  label: z.string().trim().min(1).max(64).nullable().optional(),
  scopes: z.array(ScopeSchema).min(1),
  allowed_group_ids: z.array(GroupIdSchema).max(MAX_KEY_ALLOWED_GROUPS).nullable().optional(),
  expires_at: z.number().int().positive().nullable().optional(),
});
export type CreateKeySchemaInput = z.infer<typeof CreateKeySchema>;

export const RevokeKeySchema = z.object({
  id: RecordIdSchema.optional(),
  tenant_id: TenantIdSchema.optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type RevokeKeySchemaInput = z.infer<typeof RevokeKeySchema>;

export const ListDlqSchema = z.object({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.optional(),
  include_replayed: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_DLQ_LIMIT).default(50),
});
export type ListDlqInput = z.infer<typeof ListDlqSchema>;

export const ReplayDlqSchema = z.object({
  id: RecordIdSchema,
  tenant_id: TenantIdSchema.optional(),
});
export type ReplayDlqInput = z.infer<typeof ReplayDlqSchema>;

export const ImportEpisodeRecordSchema = z.object({
  uuid: RecordIdSchema,
  group_id: GroupIdSchema.default("main"),
  name: NonEmptyStringSchema,
  source: NonEmptyStringSchema.default("text"),
  source_description: z.string().nullable().optional(),
  content: z.string(),
  content_sha256: NonEmptyStringSchema.optional(),
  reference_time: CanonicalIsoTimestampSchema,
  saga: z.string().nullable().optional(),
  saga_previous_episode_uuid: z.string().nullable().optional(),
  created_at: CanonicalIsoTimestampSchema.optional(),
});
export type ImportEpisodeRecord = z.infer<typeof ImportEpisodeRecordSchema>;

export const ImportEntityRecordSchema = z.object({
  uuid: RecordIdSchema,
  group_id: GroupIdSchema.default("main"),
  name: NonEmptyStringSchema,
  normalized_name: NonEmptyStringSchema.optional(),
  labels: z.array(NonEmptyStringSchema).default(["Entity"]),
  summary: z.string().default(""),
  text_sha256: NonEmptyStringSchema.optional(),
  attributes: z.record(z.string(), z.unknown()).nullable().optional(),
  created_at: CanonicalIsoTimestampSchema.optional(),
  updated_at: CanonicalIsoTimestampSchema.optional(),
});
export type ImportEntityRecord = z.infer<typeof ImportEntityRecordSchema>;

export const ImportEpisodeEntityRecordSchema = z.object({
  group_id: GroupIdSchema.default("main"),
  episode_uuid: RecordIdSchema,
  entity_uuid: RecordIdSchema,
  created_at: CanonicalIsoTimestampSchema.optional(),
});
export type ImportEpisodeEntityRecord = z.infer<typeof ImportEpisodeEntityRecordSchema>;

export const ImportEdgeRecordSchema = z.object({
  uuid: RecordIdSchema,
  group_id: GroupIdSchema.default("main"),
  source_node_uuid: RecordIdSchema,
  target_node_uuid: RecordIdSchema,
  name: NonEmptyStringSchema,
  fact: NonEmptyStringSchema,
  text_sha256: NonEmptyStringSchema.optional(),
  episodes: z.array(RecordIdSchema).default([]),
  created_at: CanonicalIsoTimestampSchema.optional(),
  valid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  invalid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  expired_at: CanonicalIsoTimestampSchema.nullable().optional(),
  attributes: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type ImportEdgeRecord = z.infer<typeof ImportEdgeRecordSchema>;

export const ImportRecordsSchema = z
  .object({
    tenant_id: TenantIdSchema.optional(),
    episodes: z.array(ImportEpisodeRecordSchema).default([]),
    entities: z.array(ImportEntityRecordSchema).default([]),
    episode_entities: z.array(ImportEpisodeEntityRecordSchema).default([]),
    edges: z.array(ImportEdgeRecordSchema).default([]),
  })
  .refine(
    (data) =>
      data.episodes.length +
        data.entities.length +
        data.episode_entities.length +
        data.edges.length <=
      MAX_IMPORT_RECORDS,
    {
      message: `Import batch must not exceed ${MAX_IMPORT_RECORDS} total records`,
      path: ["episodes"],
    },
  );
export type ImportRecordsInput = z.infer<typeof ImportRecordsSchema>;
