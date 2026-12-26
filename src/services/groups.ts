import { assertGroupAllowed, requireScope, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import type { GroupRecord } from "../db/types";
import { ListGroupsSchema, RegisterGroupSchema } from "../schemas/core";
import { parseInput, ServiceError } from "./errors";
import { resolveServiceTenantId, type ServiceRuntimeDeps } from "./runtime";

export interface RegisterGroupResult {
  tenant_id: string;
  group_id: string;
  description: string | null;
  created_at: string;
  created: boolean;
}

export interface ListGroupsResult {
  tenant_id: string;
  groups: GroupRecord[];
  count: number;
}

export async function listTenantRegisteredGroupIds(
  db: D1Database,
  tenantId: string,
  allowedGroups: string[] | null,
): Promise<string[]> {
  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];
  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }
  const res = await db
    .prepare(`SELECT group_id FROM groups WHERE ${conditions.join(" AND ")} ORDER BY group_id ASC`)
    .bind(...bindings)
    .all<{ group_id: string }>();
  return res.results.map((row) => row.group_id);
}

export async function assertGroupRegisteredIfStrict(
  db: D1Database,
  auth: AuthContext,
  tenantId: string,
  groupId: string,
): Promise<void> {
  const allRegistered = await db
    .prepare("SELECT group_id FROM groups WHERE tenant_id = ? ORDER BY group_id ASC")
    .bind(tenantId)
    .all<{ group_id: string }>();

  if (allRegistered.results.length === 0) {
    return;
  }

  const registeredSet = new Set(allRegistered.results.map((row) => row.group_id));
  if (registeredSet.has(groupId)) {
    return;
  }

  const readable = resolveReadableGroupIds(auth);
  const visible =
    readable === null
      ? allRegistered.results.map((row) => row.group_id)
      : allRegistered.results.map((row) => row.group_id).filter((id) => readable.includes(id));

  const validList = visible.length > 0 ? visible.join(", ") : "(none)";
  throw new ServiceError(
    400,
    "unknown_group",
    `Unregistered group_id '${groupId}'. Use one of the registered groups [${validList}] or register the new project with register_group first.`,
    { valid_groups: visible },
  );
}

export async function registerGroupService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<RegisterGroupResult> {
  requireScope(auth, "write");
  const parsed = parseInput(RegisterGroupSchema, input);
  assertGroupAllowed(auth, parsed.group_id);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const nowIso = new Date(deps.nowMs?.() ?? Date.now()).toISOString();
  const initialDescription = parsed.description ?? null;

  const canActivateStrictGroups =
    auth.kind === "bootstrap" || auth.allowedGroupIds === null || auth.scopes.includes("admin");

  const insertResult = canActivateStrictGroups
    ? await deps.db
        .prepare(
          "INSERT OR IGNORE INTO groups (tenant_id, group_id, description, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind(tenantId, parsed.group_id, initialDescription, nowIso)
        .run()
    : await deps.db
        .prepare(
          `INSERT OR IGNORE INTO groups (tenant_id, group_id, description, created_at)
           SELECT ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM groups WHERE tenant_id = ?)`,
        )
        .bind(tenantId, parsed.group_id, initialDescription, nowIso, tenantId)
        .run();

  const created = (insertResult.meta.changes ?? 0) === 1;
  if (!created && !canActivateStrictGroups) {
    const existingGroup = await deps.db
      .prepare("SELECT group_id FROM groups WHERE tenant_id = ? AND group_id = ? LIMIT 1")
      .bind(tenantId, parsed.group_id)
      .first<{ group_id: string }>();
    if (!existingGroup) {
      throw new AuthError(
        403,
        "insufficient_scope",
        "Only an admin or unrestricted key can register the first group for a tenant",
      );
    }
  }
  if (!created && parsed.description !== undefined) {
    await deps.db
      .prepare("UPDATE groups SET description = ? WHERE tenant_id = ? AND group_id = ?")
      .bind(parsed.description, tenantId, parsed.group_id)
      .run();
  }

  const saved = await deps.db
    .prepare(
      "SELECT tenant_id, group_id, description, created_at FROM groups WHERE tenant_id = ? AND group_id = ? LIMIT 1",
    )
    .bind(tenantId, parsed.group_id)
    .first<GroupRecord>();

  return {
    tenant_id: tenantId,
    group_id: parsed.group_id,
    description: saved?.description ?? initialDescription,
    created_at: saved?.created_at ?? nowIso,
    created,
  };
}

export async function listGroupsService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input?: unknown,
): Promise<ListGroupsResult> {
  requireScope(auth, "read");
  const parsed = parseInput(ListGroupsSchema, input ?? {});
  const allowedGroups = resolveReadableGroupIds(auth);
  const tenantId = await resolveServiceTenantId(deps.db, auth, parsed.tenant_id);

  const conditions = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];
  if (allowedGroups !== null) {
    const placeholders = allowedGroups.map(() => "?").join(", ");
    conditions.push(`group_id IN (${placeholders})`);
    bindings.push(...allowedGroups);
  }

  const res = await deps.db
    .prepare(
      `SELECT tenant_id, group_id, description, created_at
         FROM groups
        WHERE ${conditions.join(" AND ")}
        ORDER BY group_id ASC`,
    )
    .bind(...bindings)
    .all<GroupRecord>();

  return {
    tenant_id: tenantId,
    groups: res.results,
    count: res.results.length,
  };
}
