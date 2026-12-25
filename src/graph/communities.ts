import { compareLex } from "../lib/collections";

export const LABEL_PROPAGATION_MAX_ITERATIONS = 20;

export function clusterEntitiesWithLabelPropagation(
  entityUuids: readonly string[],
  edges: ReadonlyArray<{ source_node_uuid: string; target_node_uuid: string }>,
  maxIterations = LABEL_PROPAGATION_MAX_ITERATIONS,
): string[][] {
  const sortedUuids = Array.from(new Set(entityUuids)).sort(compareLex);
  if (sortedUuids.length === 0) {
    return [];
  }

  const entitySet = new Set(sortedUuids);
  const neighbors = new Map<string, string[]>();
  for (const uuid of sortedUuids) {
    neighbors.set(uuid, []);
  }

  for (const edge of edges) {
    const src = edge.source_node_uuid;
    const dst = edge.target_node_uuid;
    if (src === dst) {
      continue;
    }
    if (!entitySet.has(src) || !entitySet.has(dst)) {
      continue;
    }
    neighbors.get(src)?.push(dst);
    neighbors.get(dst)?.push(src);
  }

  const labels = new Map<string, string>();
  for (const uuid of sortedUuids) {
    labels.set(uuid, uuid);
  }

  const iterations = Math.max(1, maxIterations);
  for (let iter = 0; iter < iterations; iter++) {
    let changed = false;

    for (const uuid of sortedUuids) {
      const adj = neighbors.get(uuid);
      if (!adj || adj.length === 0) {
        continue;
      }

      const counts = new Map<string, number>();
      for (const neighborUuid of adj) {
        const neighborLabel = labels.get(neighborUuid);
        if (neighborLabel !== undefined) {
          counts.set(neighborLabel, (counts.get(neighborLabel) ?? 0) + 1);
        }
      }

      let bestLabel: string | null = null;
      let bestCount = -1;
      for (const [candidateLabel, count] of counts.entries()) {
        if (
          count > bestCount ||
          (count === bestCount && (bestLabel === null || compareLex(candidateLabel, bestLabel) < 0))
        ) {
          bestLabel = candidateLabel;
          bestCount = count;
        }
      }

      if (bestLabel !== null && bestLabel !== labels.get(uuid)) {
        labels.set(uuid, bestLabel);
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }

  const clustersByLabel = new Map<string, string[]>();
  for (const uuid of sortedUuids) {
    const finalLabel = labels.get(uuid) ?? uuid;
    const existing = clustersByLabel.get(finalLabel);
    if (existing) {
      existing.push(uuid);
    } else {
      clustersByLabel.set(finalLabel, [uuid]);
    }
  }

  const clusters = Array.from(clustersByLabel.values());
  clusters.sort((a, b) => compareLex(a[0] ?? "", b[0] ?? ""));
  return clusters;
}
