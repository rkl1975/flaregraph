export function isFeatureFlagEnabled(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}
