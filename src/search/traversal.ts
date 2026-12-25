import { assertGroupAllowed, resolveReadableGroupIds } from "../auth/scopes";
import { type AuthContext, AuthError } from "../auth/types";
import { resolveTargetTenantId } from "../db/tenants";

export const DEFAULT_TRAVERSAL_MAX_HOPS = 2;
export const HARD_CAP_TRAVERSAL_HOPS = 3;
export const DEFAULT_TRAVERSAL_MAX_VISITED = 200;
export const HARD_CAP_TRAVERSAL_VISITED = 200;

export interface TraverseGraphParams {
  centerNodeUuid: string;
  groupIds?: string[];
  maxHops?: number;
  maxVisited?: number;
  onlyActive?: boolean;
  edgeTypes?: string[];
  tenantId?: string;
}

export interface GraphTraversalResult {
  nodeDistances: Map<string, number>;
  edgeDistances: Map<string, number>;
}

interface TraversalEdgeRow {
  edge_uuid: string;
  source_node_uuid: string;
  target_node_uuid: string;
}

function clampMaxHops(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_TRAVERSAL_MAX_HOPS;
  }
  return Math.min(Math.max(1, Math.floor(requested)), HARD_CAP_TRAVERSAL_HOPS);
}

function clampMaxVisited(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_TRAVERSAL_MAX_VISITED;
  }
  return Math.min(Math.max(1, Math.floor(requested)), HARD_CAP_TRAVERSAL_VISITED);
}

export async function traverseGraphFromCenter(
  db: D1Database,
  auth: AuthContext,
  params: TraverseGraphParams,
): Promise<GraphTraversalResult> {
  if (typeof params.centerNodeUuid !== "string" || params.centerNodeUuid.length === 0) {
    throw new AuthError(400, "invalid_input", "centerNodeUuid must be a non-empty string");
  }

  const allowedGroups = resolveReadableGroupIds(auth, params.groupIds);

  let normalizedEdgeTypes: string[] | undefined;
  if (params.edgeTypes !== undefined) {
    for (const edgeType of params.edgeTypes) {
      if (typeof edgeType !== "string" || edgeType.length === 0) {
        throw new AuthError(400, "invalid_input", "edgeTypes entries must be non-empty strings");
      }
    }
    if (params.edgeTypes.length > 0) {
      normalizedEdgeTypes = Array.from(new Set(params.edgeTypes));
    }
  }

  const effectiveRequestedTenantId =
    params.tenantId ??
    (auth.kind === "bootstrap" && auth.tenantId !== "__platform__" ? auth.tenantId : undefined);
  const tenantId = await resolveTargetTenantId(db, auth, effectiveRequestedTenantId);

  const centerNode = await db
    .prepare("SELECT uuid, group_id FROM entities WHERE tenant_id = ? AND uuid = ? LIMIT 1")
    .bind(tenantId, params.centerNodeUuid)
    .first<{ uuid: string; group_id: string }>();

  if (!centerNode) {
    return { nodeDistances: new Map(), edgeDistances: new Map() };
  }

  assertGroupAllowed(auth, centerNode.group_id);

  if (allowedGroups !== null && !allowedGroups.includes(centerNode.group_id)) {
    return { nodeDistances: new Map(), edgeDistances: new Map() };
  }

  const maxHops = clampMaxHops(params.maxHops);
  const maxVisited = clampMaxVisited(params.maxVisited);
  const onlyActive = params.onlyActive === true;

  const centerUuid = centerNode.uuid;
  const nodeDistances = new Map<string, number>();
  const edgeDistances = new Map<string, number>();
  nodeDistances.set(centerUuid, 0);

  let frontier: string[] = [centerUuid];

  for (
    let hop = 1;
    hop <= maxHops && frontier.length > 0 && edgeDistances.size < maxVisited;
    hop++
  ) {
    const frontierJson = JSON.stringify(frontier);
    const conditions: string[] = [
      "e.tenant_id = ?",
      "e.source_node_uuid != e.target_node_uuid",
      "(e.source_node_uuid IN (SELECT value FROM json_each(?)) OR e.target_node_uuid IN (SELECT value FROM json_each(?)))",
    ];
    const bindings: unknown[] = [tenantId, frontierJson, frontierJson];

    if (allowedGroups !== null) {
      conditions.push("e.group_id IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(allowedGroups));
    }

    if (onlyActive) {
      conditions.push("e.invalid_at IS NULL");
    }

    if (normalizedEdgeTypes && normalizedEdgeTypes.length > 0) {
      conditions.push("e.name IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(normalizedEdgeTypes));
    }

    if (edgeDistances.size > 0) {
      conditions.push("e.uuid NOT IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(Array.from(edgeDistances.keys())));
    }

    const remaining = maxVisited - edgeDistances.size;
    bindings.push(remaining);

    const sql = `
      SELECT
        e.uuid AS edge_uuid,
        e.source_node_uuid,
        e.target_node_uuid
      FROM edges e
      WHERE ${conditions.join(" AND ")}
      ORDER BY e.uuid ASC
      LIMIT ?
    `;

    const result = await db
      .prepare(sql)
      .bind(...bindings)
      .all<TraversalEdgeRow>();

    const nextFrontierSet = new Set<string>();
    for (const row of result.results) {
      if (!edgeDistances.has(row.edge_uuid)) {
        edgeDistances.set(row.edge_uuid, hop);
      }
      if (!nodeDistances.has(row.source_node_uuid)) {
        nextFrontierSet.add(row.source_node_uuid);
      }
      if (!nodeDistances.has(row.target_node_uuid)) {
        nextFrontierSet.add(row.target_node_uuid);
      }
    }

    const nextFrontier = Array.from(nextFrontierSet).sort();
    for (const uuid of nextFrontier) {
      nodeDistances.set(uuid, hop);
    }
    frontier = nextFrontier;
  }

  return { nodeDistances, edgeDistances };
}
