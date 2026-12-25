import { resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { resolveTargetTenantId } from "../db/tenants";
import { compareLex } from "../lib/collections";

export interface SearchScope {
  tenantId: string;
  allowedGroups: string[] | null;
  scopedAuth: AuthContext;
}

export function clampBoundedInt(
  requested: number | undefined,
  defaultValue: number,
  maxValue: number,
  minValue = 1,
): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return defaultValue;
  }
  return Math.min(Math.max(minValue, Math.floor(requested)), maxValue);
}

export function normalizeIsoTimestampForComparison(value: string): string {
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs)) {
    throw new AuthError(400, "invalid_input", "Temporal filter must be a valid ISO-8601 timestamp");
  }
  return new Date(parsedMs).toISOString();
}

export function validateAndDeduplicateEdgeTypes(edgeTypes?: string[]): string[] | undefined {
  if (edgeTypes === undefined) {
    return undefined;
  }
  for (const edgeType of edgeTypes) {
    if (typeof edgeType !== "string" || edgeType.length === 0) {
      throw new AuthError(400, "invalid_input", "edgeTypes entries must be non-empty strings");
    }
  }
  return edgeTypes.length > 0 ? Array.from(new Set(edgeTypes)) : undefined;
}

export function compareByScoreDescUuidAsc<T extends { score: number; uuid: string }>(
  a: T,
  b: T,
): number {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  return compareLex(a.uuid, b.uuid);
}

export async function resolveSearchScope(
  db: D1Database,
  auth: AuthContext,
  requestedGroupIds?: string[],
  requestedTenantId?: string,
): Promise<SearchScope> {
  const allowedGroups = resolveReadableGroupIds(auth, requestedGroupIds);
  const effectiveRequestedTenantId =
    requestedTenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);
  const scopedAuth: AuthContext = auth.tenantId === tenantId ? auth : { ...auth, tenantId };
  return { tenantId, allowedGroups, scopedAuth };
}
