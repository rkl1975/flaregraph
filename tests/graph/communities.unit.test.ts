import { describe, expect, it } from "vitest";
import { clusterEntitiesWithLabelPropagation } from "../../src/graph/communities";

describe("src/graph/communities: clusterEntitiesWithLabelPropagation", () => {
  it("clusters connected components deterministically regardless of input order", () => {
    const entitiesA = ["e-c", "e-a", "e-b", "e-f", "e-d", "e-e"];
    const edgesA = [
      { source_node_uuid: "e-a", target_node_uuid: "e-b" },
      { source_node_uuid: "e-b", target_node_uuid: "e-c" },
      { source_node_uuid: "e-a", target_node_uuid: "e-c" },
      { source_node_uuid: "e-d", target_node_uuid: "e-e" },
      { source_node_uuid: "e-e", target_node_uuid: "e-f" },
      { source_node_uuid: "e-d", target_node_uuid: "e-f" },
    ];

    const clusters1 = clusterEntitiesWithLabelPropagation(entitiesA, edgesA);
    const clusters2 = clusterEntitiesWithLabelPropagation(
      [...entitiesA].reverse(),
      [...edgesA].reverse(),
    );

    expect(clusters1).toEqual([
      ["e-a", "e-b", "e-c"],
      ["e-d", "e-e", "e-f"],
    ]);
    expect(clusters2).toEqual(clusters1);
  });

  it("breaks frequency ties deterministically by lowest label string and caps at 20 iterations", () => {
    // Triangle (a-1, a-2, a-3) and Triangle (b-1, b-2, b-3), plus bridge node `z-bridge` connected to `a-1` and `b-1`.
    // Because `a-2 < b-2`, `z-bridge` ties 1 vs 1 and must choose the lower label string (`a-*`).
    const entities = ["a-1", "a-2", "a-3", "b-1", "b-2", "b-3", "z-bridge"];
    const edges = [
      { source_node_uuid: "a-1", target_node_uuid: "a-2" },
      { source_node_uuid: "a-2", target_node_uuid: "a-3" },
      { source_node_uuid: "a-1", target_node_uuid: "a-3" },
      { source_node_uuid: "b-1", target_node_uuid: "b-2" },
      { source_node_uuid: "b-2", target_node_uuid: "b-3" },
      { source_node_uuid: "b-1", target_node_uuid: "b-3" },
      { source_node_uuid: "z-bridge", target_node_uuid: "a-1" },
      { source_node_uuid: "z-bridge", target_node_uuid: "b-1" },
    ];

    const clusters = clusterEntitiesWithLabelPropagation(entities, edges, 20);
    expect(clusters).toEqual([
      ["a-1", "a-2", "a-3", "z-bridge"],
      ["b-1", "b-2", "b-3"],
    ]);
  });
});
