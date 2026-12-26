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
export const MAX_JSON_ATTRIBUTES_KEYS = 50;
export const MAX_JSON_ATTRIBUTE_KEY_CHARS = 64;
export const MAX_JSON_ATTRIBUTES_CHARS = 8192;

export const BoundedJsonAttributesSchema = z
  .record(z.string().max(MAX_JSON_ATTRIBUTE_KEY_CHARS), z.unknown())
  .refine(
    (rec) => {
      if (Object.keys(rec).length > MAX_JSON_ATTRIBUTES_KEYS) {
        return false;
      }
      try {
        return JSON.stringify(rec).length <= MAX_JSON_ATTRIBUTES_CHARS;
      } catch {
        return false;
      }
    },
    {
      message: `attributes must not exceed ${MAX_JSON_ATTRIBUTES_KEYS} keys or ${MAX_JSON_ATTRIBUTES_CHARS} serialized chars`,
    },
  );

export const BoundedTypeHintRecordSchema = z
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

export const MAX_ISO_YEAR = 2100;

export function canonicalizeIsoTimestamp(value: string): string {
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs) || new Date(parsedMs).getUTCFullYear() > MAX_ISO_YEAR) {
    throw new Error(`Must be a valid ISO-8601 timestamp on or before year ${MAX_ISO_YEAR}`);
  }
  return new Date(parsedMs).toISOString();
}

export const IsoTimestampSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => {
      const parsedMs = Date.parse(value);
      return Number.isFinite(parsedMs) && new Date(parsedMs).getUTCFullYear() <= MAX_ISO_YEAR;
    },
    {
      message: `Must be a valid ISO-8601 timestamp on or before year ${MAX_ISO_YEAR}`,
    },
  );

export const CanonicalIsoTimestampSchema = IsoTimestampSchema.transform(canonicalizeIsoTimestamp);

export const ScopeSchema = z.enum(["read", "write", "admin"]);
export const LlmProviderSchema = z.enum(["gemini", "openai", "workers-ai", "openai-compat"]);
export const EmbeddingProviderSchema = z.enum(["workers-ai", "gemini", "openai"]);
export const DecisionProviderSchema = z.enum(["jev", "workers-ai", "gemini", "openai"]);
