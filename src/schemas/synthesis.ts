import { z } from "zod";
import {
  GroupIdSchema,
  MAX_SEARCH_LIMIT,
  NonEmptyStringSchema,
  TenantIdSchema,
} from "./primitives";

export const ClearGraphSchema = z.strictObject({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.optional(),
  group_ids: z.array(GroupIdSchema).min(1).max(MAX_SEARCH_LIMIT).optional(),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type ClearGraphInput = z.infer<typeof ClearGraphSchema>;

export const ReembedGraphSchema = z.strictObject({
  tenant_id: TenantIdSchema.optional(),
  group_id: GroupIdSchema.default("main"),
  dry_run: z.boolean().optional(),
  confirm_token: NonEmptyStringSchema.optional(),
});
export type ReembedGraphInput = z.infer<typeof ReembedGraphSchema>;

export const BuildCommunitiesSchema = z.strictObject({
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
