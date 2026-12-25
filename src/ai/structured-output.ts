import { z } from "zod";
import { redactText } from "../observability/redact";
import { AIProviderError } from "./errors";

function stripJsonSchemaKeys(value: unknown, keysToStrip: Set<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripJsonSchemaKeys(item, keysToStrip));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, propValue] of Object.entries(value)) {
    if (keysToStrip.has(key)) {
      continue;
    }
    out[key] = stripJsonSchemaKeys(propValue, keysToStrip);
  }
  return out;
}

export function toOpenAIJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  return stripJsonSchemaKeys(raw, new Set(["$schema"])) as Record<string, unknown>;
}

export function toGeminiResponseSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema);
  return stripJsonSchemaKeys(
    raw,
    new Set([
      "$schema",
      "additionalProperties",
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
