import { describe, expect, it, vi } from "vitest";
import { edgeHashStamp, entityHashStamp } from "../../src/db/hash-stamps";
import { rethrowIfGroupConflict } from "../../src/graph/write-helpers";
import { ServiceError } from "../../src/services/errors";

function createMockDb() {
  const preparedStatement = { _tag: "stmt" } as unknown as D1PreparedStatement;
  const bind = vi.fn(() => preparedStatement);
  const prepare = vi.fn(() => ({ bind }));
  return {
    db: { prepare } as unknown as D1Database,
    prepare,
    bind,
    preparedStatement,
  };
}

describe("src/graph/write-helpers: rethrowIfGroupConflict", () => {
  it.each([
    "NOT NULL constraint failed: episodes.group_id",
    "NOT NULL constraint failed: entities.group_id",
    "NOT NULL constraint failed: edges.group_id",
    "D1_ERROR: not null constraint failed:  episodes.group_id",
  ])("maps %s to ServiceError(409, group_conflict)", (errorMessage) => {
    const err = new Error(errorMessage);
    let caught: unknown;
    try {
      rethrowIfGroupConflict(err, "Concurrent conflict");
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ServiceError);
    const serviceErr = caught as ServiceError;
    expect(serviceErr.status).toBe(409);
    expect(serviceErr.code).toBe("group_conflict");
    expect(serviceErr.message).toBe("Concurrent conflict");
  });

  it("maps non-Error string group conflicts to ServiceError(409, group_conflict)", () => {
    expect(() =>
      rethrowIfGroupConflict("NOT NULL constraint failed: edges.group_id", "Edge conflict"),
    ).toThrow(ServiceError);
  });

  it.each([
    new Error("UNIQUE constraint failed: entities.uuid"),
    new Error("NOT NULL constraint failed: entities.name"),
    new Error("NOT NULL constraint failed: communities.group_id"),
    new Error("network timeout"),
    "raw string error",
  ])("rethrows unrelated errors unchanged (%s)", (original) => {
    let caught: unknown;
    try {
      rethrowIfGroupConflict(original, "Should not map");
    } catch (e) {
      caught = e;
    }

    expect(caught).toBe(original);
  });
});

describe("src/db/hash-stamps: entityHashStamp and edgeHashStamp", () => {
  it("prepares literal scoped SQL for entity hash stamps", () => {
    const mock = createMockDb();
    const stmt = entityHashStamp(mock.db, "tenant-a", "group-1", "entity-123", "abc123");

    expect(stmt).toBe(mock.preparedStatement);
    expect(mock.prepare).toHaveBeenCalledTimes(1);
    expect(mock.prepare).toHaveBeenCalledWith(
      "UPDATE entities SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
    );
    expect(mock.bind).toHaveBeenCalledWith("abc123", "tenant-a", "group-1", "entity-123");
  });

  it("prepares literal scoped SQL for edge hash stamps", () => {
    const mock = createMockDb();
    const stmt = edgeHashStamp(mock.db, "tenant-b", "group-2", "edge-456", "def456");

    expect(stmt).toBe(mock.preparedStatement);
    expect(mock.prepare).toHaveBeenCalledTimes(1);
    expect(mock.prepare).toHaveBeenCalledWith(
      "UPDATE edges SET text_sha256 = ? WHERE tenant_id = ? AND group_id = ? AND uuid = ?",
    );
    expect(mock.bind).toHaveBeenCalledWith("def456", "tenant-b", "group-2", "edge-456");
  });
});
