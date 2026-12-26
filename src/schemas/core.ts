import { z } from "zod";
import {
  BoundedJsonAttributesSchema,
  BoundedTypeHintRecordSchema,
  CanonicalIsoTimestampSchema,
  EpisodeSourceSchema,
  GroupIdSchema,
  IsoTimestampSchema,
  MAX_BATCH_EPISODES,
  MAX_EPISODE_BODY_CHARS,
  MAX_SEARCH_LIMIT,
  MAX_TRAVERSAL_HOPS,
  NonEmptyStringSchema,
  RecordIdSchema,
  TenantIdSchema,
} from "./primitives";

export const AddMemorySchema = z
  .object({
    tenant_id: TenantIdSchema.optional(),
    name: NonEmptyStringSchema.max(512),
    episode_body: z.string().min(1).max(MAX_EPISODE_BODY_CHARS).optional(),
    content: z.string().min(1).max(MAX_EPISODE_BODY_CHARS).optional(),
    group_id: GroupIdSchema.default("main"),
    source: EpisodeSourceSchema.default("text"),
    source_description: z.string().max(512).optional(),
    agent_id: z.string().trim().min(1).max(128).optional(),
    reference_time: IsoTimestampSchema.optional(),
    uuid: RecordIdSchema.optional(),
    saga: NonEmptyStringSchema.max(512).optional(),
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
  query: NonEmptyStringSchema.max(2000),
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
  query: NonEmptyStringSchema.max(2000),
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
  name: NonEmptyStringSchema.max(512),
  labels: z.array(NonEmptyStringSchema.max(64)).max(20).optional(),
  summary: z.string().max(8192).optional(),
  attributes: BoundedJsonAttributesSchema.nullable().optional(),
});
export type TripletEntitySchemaInput = z.infer<typeof TripletEntitySchema>;

export const TripletEdgeSchema = z.object({
  uuid: RecordIdSchema.optional(),
  name: NonEmptyStringSchema.max(512),
  fact: NonEmptyStringSchema.max(8192),
  valid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  invalid_at: CanonicalIsoTimestampSchema.nullable().optional(),
  expired_at: CanonicalIsoTimestampSchema.nullable().optional(),
  attributes: BoundedJsonAttributesSchema.nullable().optional(),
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

export const DeleteEpisodeSchema = z.strictObject({
  uuid: RecordIdSchema,
  tenant_id: TenantIdSchema.optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type DeleteEpisodeInput = z.infer<typeof DeleteEpisodeSchema>;

export const DeleteEdgeSchema = z.strictObject({
  uuid: RecordIdSchema,
  tenant_id: TenantIdSchema.optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type DeleteEdgeInput = z.infer<typeof DeleteEdgeSchema>;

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
