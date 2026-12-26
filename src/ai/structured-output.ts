import { z } from "zod";
import { redactText } from "../observability/redact";
import { AIProviderError } from "./errors";

const SCHEMA_MAP_KEYS = new Set(["properties", "$defs", "definitions"]);
const COMBINATOR_KEYS = ["anyOf", "oneOf", "allOf"] as const;
const DEF_KEYS = ["$defs", "definitions"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripJsonSchemaKeys(value: unknown, keysToStrip: Set<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripJsonSchemaKeys(item, keysToStrip));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, propValue] of Object.entries(value)) {
    if (keysToStrip.has(key)) {
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(propValue)) {
      const mapped: Record<string, unknown> = {};
      for (const [entryKey, entryValue] of Object.entries(propValue)) {
        mapped[entryKey] = stripJsonSchemaKeys(entryValue, keysToStrip);
      }
      out[key] = mapped;
    } else {
      out[key] = stripJsonSchemaKeys(propValue, keysToStrip);
    }
  }
  return out;
}

export function isOpenAIStrictCompatibleSchema(schema: unknown): boolean {
  if (!isPlainObject(schema)) {
    return false;
  }
  if (schema.propertyNames !== undefined) {
    return false;
  }

  const isObjectSchema =
    schema.type === "object" ||
    (Array.isArray(schema.type) && schema.type.includes("object")) ||
    isPlainObject(schema.properties);

  if (isObjectSchema) {
    if (schema.additionalProperties !== false) {
      return false;
    }
    if (isPlainObject(schema.properties)) {
      const requiredSet = new Set(
        Array.isArray(schema.required)
          ? schema.required.filter((item): item is string => typeof item === "string")
          : [],
      );
      for (const [propKey, propSchema] of Object.entries(schema.properties)) {
        if (!requiredSet.has(propKey)) {
          return false;
        }
        if (!isOpenAIStrictCompatibleSchema(propSchema)) {
          return false;
        }
      }
    }
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      if (!schema.items.every((item) => isOpenAIStrictCompatibleSchema(item))) {
        return false;
      }
    } else if (!isOpenAIStrictCompatibleSchema(schema.items)) {
      return false;
    }
  }

  for (const key of COMBINATOR_KEYS) {
    const branches = schema[key];
    if (branches !== undefined) {
      if (!Array.isArray(branches) || !branches.every((b) => isOpenAIStrictCompatibleSchema(b))) {
        return false;
      }
    }
  }

  for (const key of DEF_KEYS) {
    const defs = schema[key];
    if (defs !== undefined) {
      if (!isPlainObject(defs)) {
        return false;
      }
      for (const defSchema of Object.values(defs)) {
        if (!isOpenAIStrictCompatibleSchema(defSchema)) {
          return false;
        }
      }
    }
  }

  return true;
}

export function toOpenAIJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  return stripJsonSchemaKeys(raw, new Set(["$schema"])) as Record<string, unknown>;
}

export function toGeminiResponseSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  // Strip minItems/maxItems to avoid Gemini's constrained-decoding FSM state limit on
  // large/nested array bounds; parseStructuredOutput still enforces full Zod bounds locally.
  return stripJsonSchemaKeys(
    raw,
    new Set([
      "$schema",
      "propertyNames",
      "default",
      "minLength",
      "maxLength",
      "minItems",
      "maxItems",
    ]),
  ) as Record<string, unknown>;
}

function unwrapJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) {
    const firstNewline = trimmed.indexOf("\n");
    if (firstNewline >= 0) {
      return trimmed.slice(firstNewline + 1, -3).trim();
    }
  }
  return trimmed;
}

export function parseStructuredOutput<T>(raw: unknown, schema: z.ZodType<T>, provider: string): T {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const cleaned = unwrapJsonCodeFence(raw);
    if (cleaned.length === 0) {
      throw new AIProviderError(
        "malformed_structured_output",
        provider,
        `Empty structured output from ${provider}`,
      );
    }
    try {
      candidate = JSON.parse(cleaned);
    } catch (err) {
      throw new AIProviderError(
        "malformed_structured_output",
        provider,
        redactText(
          `Invalid JSON structured output from ${provider}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
        undefined,
        { cause: err },
      );
    }
  } else if (raw === null || raw === undefined) {
    throw new AIProviderError(
      "malformed_structured_output",
      provider,
      `Missing structured output from ${provider}`,
    );
  }

  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new AIProviderError(
      "malformed_structured_output",
      provider,
      redactText(`Structured output failed schema validation (${provider}): ${issueSummary}`),
    );
  }

  return parsed.data;
}
