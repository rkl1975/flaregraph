import { z } from "zod";

export const JsonScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type JsonScalar = z.infer<typeof JsonScalarSchema>;

export const ExtractedEntitySchema = z.object({
  name: z.string().min(1),
  labels: z.array(z.string()).default(["Entity"]),
  summary: z.string().default(""),
  attributes: z.record(z.string(), JsonScalarSchema).nullable().optional(),
});
export type ExtractedEntity = z.infer<typeof ExtractedEntitySchema>;

export const ExtractedFactSchema = z.object({
  source_entity_name: z.string().min(1),
  target_entity_name: z.string().min(1),
  name: z.string().min(1),
  fact: z.string().min(1),
  valid_at: z.string().nullable().optional(),
  invalid_at: z.string().nullable().optional(),
  attributes: z.record(z.string(), JsonScalarSchema).nullable().optional(),
});
export type ExtractedFact = z.infer<typeof ExtractedFactSchema>;

export const MAX_EXTRACTED_ENTITIES = 50;
export const MAX_EXTRACTED_FACTS = 100;

export const EpisodeExtractionSchema = z.object({
  entities: z.array(ExtractedEntitySchema).max(MAX_EXTRACTED_ENTITIES),
  facts: z.array(ExtractedFactSchema).max(MAX_EXTRACTED_FACTS),
});
export type EpisodeExtraction = z.infer<typeof EpisodeExtractionSchema>;
