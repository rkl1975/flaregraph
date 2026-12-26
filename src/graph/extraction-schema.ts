import { z } from "zod";

export const MAX_ENTITY_LABELS = 20;
export const MAX_ENTITY_LABEL_CHARS = 64;
export const MAX_ATTRIBUTES_KEYS = 50;
export const MAX_ATTRIBUTE_STRING_CHARS = 1024;

export const JsonScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type JsonScalar = z.infer<typeof JsonScalarSchema>;

export const BoundedAttributesSchema = z
  .record(z.string().max(64), JsonScalarSchema)
  .refine(
    (rec) =>
      Object.keys(rec).length <= MAX_ATTRIBUTES_KEYS &&
      Object.values(rec).every(
        (v) => typeof v !== "string" || v.length <= MAX_ATTRIBUTE_STRING_CHARS,
      ),
    {
      message: `attributes must not exceed ${MAX_ATTRIBUTES_KEYS} keys or ${MAX_ATTRIBUTE_STRING_CHARS} chars per string value`,
    },
  );

export const ExtractedEntitySchema = z.object({
  name: z.string().min(1).max(512),
  labels: z
    .array(z.string().max(MAX_ENTITY_LABEL_CHARS))
    .max(MAX_ENTITY_LABELS)
    .default(["Entity"]),
  summary: z.string().max(8192).default(""),
  attributes: BoundedAttributesSchema.nullable().optional(),
});
export type ExtractedEntity = z.infer<typeof ExtractedEntitySchema>;

export const ExtractedFactSchema = z.object({
  source_entity_name: z.string().min(1).max(512),
  target_entity_name: z.string().min(1).max(512),
  name: z.string().min(1).max(512),
  fact: z.string().min(1).max(8192),
  valid_at: z.string().nullable().optional(),
  invalid_at: z.string().nullable().optional(),
  attributes: BoundedAttributesSchema.nullable().optional(),
});
export type ExtractedFact = z.infer<typeof ExtractedFactSchema>;

export const MAX_EXTRACTED_ENTITIES = 50;
export const MAX_EXTRACTED_FACTS = 100;

export const EpisodeExtractionSchema = z.object({
  entities: z.array(ExtractedEntitySchema).max(MAX_EXTRACTED_ENTITIES),
  facts: z.array(ExtractedFactSchema).max(MAX_EXTRACTED_FACTS),
});
export type EpisodeExtraction = z.infer<typeof EpisodeExtractionSchema>;
