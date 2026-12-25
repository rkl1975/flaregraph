export function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }

  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === "function") {
    return normalizeForCanonicalJson((value as { toJSON: () => unknown }).toJSON());
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonicalJson(item));
  }

  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = Object.create(null);
  const keys = Object.keys(record).sort();
  for (const key of keys) {
    const prop = record[key];
    if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") {
      continue;
    }
    sorted[key] = normalizeForCanonicalJson(prop);
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  const normalized = normalizeForCanonicalJson(value);
  return JSON.stringify(normalized) ?? "null";
}
