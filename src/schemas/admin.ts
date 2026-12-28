import { z } from "zod";
import {
  BoundedJsonAttributesSchema,
  CanonicalIsoTimestampSchema,
  DecisionProviderSchema,
  EmbeddingProviderSchema,
  EpisodeSourceSchema,
  GroupIdSchema,
  LlmProviderSchema,
  MAX_DLQ_LIMIT,
  MAX_EPISODE_BODY_CHARS,
  MAX_IMPORT_RECORDS,
  MAX_KEY_ALLOWED_GROUPS,
  NonEmptyStringSchema,
  RecordIdSchema,
  ScopeSchema,
  TenantIdSchema,
} from "./primitives";

export const CreateTenantSchema = z.object({
  id: TenantIdSchema.refine((v) => v !== "__platform__", {
    message: 'tenant_id "__platform__" is reserved',
  }),
  name: NonEmptyStringSchema.max(200),
  llm_provider: LlmProviderSchema.nullable().optional(),
  embedding_provider: EmbeddingProviderSchema.nullable().optional(),
  decision_provider: DecisionProviderSchema.nullable().optional(),
});

export const CreateKeySchema = z.strictObject({
  tenant_id: TenantIdSchema.optional(),
  label: z.string().trim().min(1).max(64).nullable().optional(),
  scopes: z.array(ScopeSchema).min(1),
  allowed_group_ids: z.array(GroupIdSchema).max(MAX_KEY_ALLOWED_GROUPS).nullable().optional(),
  expires_at: z.number().int().positive().nullable().optional(),
});

export const RevokeKeySchema = z.strictObject({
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

export const ReplayDlqSchema = z.object({
  id: RecordIdSchema,
  tenant_id: TenantIdSchema.optional(),
});

export const MAX_IMPORT_EDGE_EPISODE_REFS = 200;
export const MAX_IMPORT_EDGE_EPISODES_JSON_CHARS = 16_384;
/** Batch-wide cap on edges[].episodes references, bounding D1 reference-validation lookups. */
export const MAX_IMPORT_TOTAL_EDGE_EPISODE_REFS = 1_000;

// Mirrors AddMemorySchema bounds and source enum. Content is stored raw (restore semantics,
// no newline normalization) but must contain non-whitespace text within the episode body cap.
export const ImportEpisodeRecordSchema = z.object({
  uuid: RecordIdSchema,
  group_id: GroupIdSchema.default("main"),
  name: NonEmptyStringSchema.max(512),
  source: EpisodeSourceSchema.default("text"),
  source_description: z.string().max(512).nullable().optional(),
  content: z
    .string()
    .min(1)
    .max(MAX_EPISODE_BODY_CHARS)
    .refine((value) => value.trim().length > 0, {
      message: "content must be a non-empty non-whitespace string",
    }),
  content_sha256: NonEmptyStringSchema.optional(),
  reference_time: CanonicalIsoTimestampSchema,
  saga: NonEmptyStringSchema.max(512).nullable().optional(),
  saga_previous_episode_uuid: RecordIdSchema.nullable().optional(),
  created_at: CanonicalIsoTimestampSchema.optional(),
});

export const ImportEntityRecordSchema = z.object({
  uuid: RecordIdSchema,
  group_id: GroupIdSchema.default("main"),
  name: NonEmptyStringSchema.max(512),
  normalized_name: NonEmptyStringSchema.max(512).optional(),
  labels: z.array(NonEmptyStringSchema.max(64)).max(20).default(["Entity"]),
  summary: z.string().max(8192).default(""),
  text_sha256: NonEmptyStringSchema.optional(),
  attributes: BoundedJsonAttributesSchema.nullable().optional(),
  created_at: CanonicalIsoTimestampSchema.optional(),
  updated_at: CanonicalIsoTimestampSchema.optional(),
});

export const ImportEpisodeEntityRecordSchema = z.object({
  group_id: GroupIdSchema.default("main"),
  episode_uuid: RecordIdSchema,
  entity_uuid: RecordIdSchema,
  created_at: CanonicalIsoTimestampSchema.optional(),
});

export const ImportEdgeRecordSchema = z.object({
  uuid: RecordIdSchema,
  group_id: GroupIdSchema.default("main"),
  source_node_uuid: RecordIdSchema,
  target_node_uuid: RecordIdSchema,
  name: NonEmptyStringSchema.max(512),
  fact: NonEmptyStringSchema.max(8192),
  text_sha256: NonEmptyStringSchema.optional(),
  episodes: z
    .array(RecordIdSchema)
    .max(MAX_IMPORT_EDGE_EPISODE_REFS)
    .refine((refs) => JSON.stringify(refs).length <= MAX_IMPORT_EDGE_EPISODES_JSON_CHARS, {
      message: `episodes must not exceed ${MAX_IMPORT_EDGE_EPISODES_JSON_CHARS} serialized chars`,
    })
    .default([]),
  created_at: CanonicalIsoTimestampSchema.optional(),
  valid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  invalid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  expired_at: CanonicalIsoTimestampSchema.nullable().optional(),
  attributes: BoundedJsonAttributesSchema.nullable().optional(),
});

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
  )
  .refine(
    (data) =>
      data.edges.reduce((total, edge) => total + edge.episodes.length, 0) <=
      MAX_IMPORT_TOTAL_EDGE_EPISODE_REFS,
    {
      message: `Import batch must not exceed ${MAX_IMPORT_TOTAL_EDGE_EPISODE_REFS} total edge episode references`,
      path: ["edges"],
    },
  );
export type ImportRecordsInput = z.infer<typeof ImportRecordsSchema>;
