import { assertGroupAllowed, requireScope, requireScopes } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { getEdgeWithGroupCheck } from "../db/scoped-records";
import { getTenantById, resolveTargetTenantId } from "../db/tenants";
import type { EdgeRecord } from "../db/types";
import { type AddTripletResult, addTriplet } from "../graph/triplets";
import {
  AddTripletSchema,
  type DeleteEdgeInput,
  DeleteEdgeSchema,
  GetEdgeSchema,
} from "../schemas/core";
import type { IssueConfirmTokenResult } from "../security/confirm-token";
import { detectSecretInUnknownValue } from "../security/ingest-hygiene";
import { parseInput, ServiceError } from "./errors";
import { assertGroupRegisteredIfStrict } from "./groups";
import {
  deleteVectorsIfPresent,
  resolveAiForTenant,
  runConfirmTokenGate,
  type ServiceRuntimeDeps,
} from "./runtime";

export async function addTripletService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<AddTripletResult> {
  requireScope(auth, "write");
  const parsed = parseInput(AddTripletSchema, input);
  assertGroupAllowed(auth, parsed.group_id);

  const secretMatch = detectSecretInUnknownValue({
    group_id: parsed.group_id,
    source_entity: parsed.source_entity,
    target_entity: parsed.target_entity,
    edge: parsed.edge,
  });
  if (secretMatch) {
    throw new ServiceError(
      400,
      "secret_detected",
      `Triplet rejected: detected potential secret or credential (${secretMatch.category}). Remove secrets before storing in memory.`,
    );
  }

  const tenantId = await resolveTargetTenantId(deps.db, auth, parsed.tenant_id);
  await assertGroupRegisteredIfStrict(deps.db, auth, tenantId, parsed.group_id);
  const tenant = await getTenantById(deps.db, tenantId);
  const tenantAi = resolveAiForTenant(deps, tenant);

  return addTriplet(
    {
      db: deps.db,
      vectorize: deps.vectorize,
      embedding: tenantAi.embedding,
    },
    auth,
    {
      tenantId,
      groupId: parsed.group_id,
      sourceEntity: parsed.source_entity,
      targetEntity: parsed.target_entity,
      edge: parsed.edge,
    },
  );
}

export async function getEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<EdgeRecord> {
  requireScope(auth, "read");
  const parsed = parseInput(GetEdgeSchema, input);

  const edge = await getEdgeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!edge) {
    throw new AuthError(404, "edge_not_found", `Edge '${parsed.uuid}' not found`);
  }
  return edge;
}

export interface DeleteEdgeResult {
  deleted: true;
  tenant_id: string;
  uuid: string;
  impact: { edges: number };
}

export async function deleteEdgeService(
  deps: ServiceRuntimeDeps,
  auth: AuthContext,
  input: unknown,
): Promise<IssueConfirmTokenResult | DeleteEdgeResult> {
  requireScopes(auth, "write", "admin");
  const parsed: DeleteEdgeInput = parseInput(DeleteEdgeSchema, input);

  const edge = await getEdgeWithGroupCheck(deps.db, auth, parsed.uuid, parsed.tenant_id);
  if (!edge) {
    throw new AuthError(404, "edge_not_found", `Edge '${parsed.uuid}' not found`);
  }

  const tenantId = edge.tenant_id;
  const impact = { edges: 1 };
  const nowMs = deps.nowMs?.() ?? Date.now();
  const dryRunResult = await runConfirmTokenGate({
    deps,
    auth,
    tenantId,
    action: "delete_edge",
    // Bind the token to the previewed group and record version so a replacement edge
    // reusing the same UUID cannot be deleted with this token (SEC-008).
    params: {
      tenant_id: tenantId,
      uuid: edge.uuid,
      group_id: edge.group_id,
      text_sha256: edge.text_sha256,
      created_at: edge.created_at,
    },
    dryRun: parsed.dry_run,
    confirmToken: parsed.confirm_token,
    nowMs,
    getImpact: () => impact,
  });
  if (dryRunResult) {
    return dryRunResult;
  }

  await deleteVectorsIfPresent(deps, tenantId, [{ kind: "f", uuid: edge.uuid }]);
  await deps.db
    .prepare("DELETE FROM edges WHERE tenant_id = ? AND uuid = ?")
    .bind(tenantId, edge.uuid)
    .run();

  return {
    deleted: true,
    tenant_id: tenantId,
    uuid: edge.uuid,
    impact,
  };
}
