import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AuthError } from "../../src/auth/types";
import {
  assertNoEpisodeConflict,
  ServiceError as DirectServiceError,
  InputValidationError,
  parseInput,
  toErrorEnvelope,
} from "../../src/services/errors";
import * as graphitiBarrel from "../../src/services/graphiti";
import { ServiceError as ReexportedServiceError } from "../../src/services/graphiti";

describe("src/services/errors: ServiceError, parseInput, and toErrorEnvelope", () => {
  it("exports a single ServiceError class identity across services/errors.ts and services/graphiti.ts", () => {
    expect(ReexportedServiceError).toBe(DirectServiceError);
  });

  it("re-exports only public groups and runtime symbols from services/graphiti.ts", () => {
    const exportedKeys = new Set(Object.keys(graphitiBarrel));
    expect(exportedKeys.has("listGroupsService")).toBe(true);
    expect(exportedKeys.has("registerGroupService")).toBe(true);
    expect(exportedKeys.has("resolveServiceDeps")).toBe(true);
    for (const internalName of [
      "listTenantRegisteredGroupIds",
      "assertGroupRegisteredIfStrict",
      "resolveAiForTenant",
      "resolveServiceTenantId",
      "runConfirmTokenGate",
      "deleteVectorsIfPresent",
      "requireWorkflowBinding",
    ]) {
      expect(exportedKeys.has(internalName), `${internalName} must not be re-exported`).toBe(false);
    }
  });

  it("enforces per-code allowlists for ServiceError and AuthError details", () => {
    const unknownGroupEnv = toErrorEnvelope(
      new DirectServiceError(400, "unknown_group", "Unregistered group", {
        valid_groups: ["g1"],
        secret_leak: "SECRET_SENTINEL",
        hint: "not-allowed-on-unknown-group",
      }),
    );
    expect(unknownGroupEnv).toEqual({
      status: 400,
      body: {
        error: "unknown_group",
        message: "Unregistered group",
        valid_groups: ["g1"],
      },
    });
    expect(JSON.stringify(unknownGroupEnv)).not.toContain("SECRET_SENTINEL");

    const confirmReqEnv = toErrorEnvelope(
      new AuthError(403, "confirm_token_required", "confirm_token is required"),
    );
    expect(confirmReqEnv).toEqual({
      status: 403,
      body: {
        error: "confirm_token_required",
        message: "confirm_token is required",
        hint: "Call with dry_run=true first",
      },
    });

    const providerServiceEnv = toErrorEnvelope(
      new DirectServiceError(503, "provider_misconfigured", "Missing key", {
        provider: "openai",
        raw_secret: "SECRET_SENTINEL",
      }),
    );
    expect(providerServiceEnv).toEqual({
      status: 503,
      body: {
        error: "provider_misconfigured",
        message: "Missing key",
        provider: "openai",
      },
    });

    const internalServiceEnv = toErrorEnvelope(
      new DirectServiceError(500, "internal_error", "Unexpected failure"),
      { requestId: "req-err-500" },
    );
    expect(internalServiceEnv).toEqual({
      status: 500,
      body: {
        error: "internal_error",
        message: "Unexpected failure",
        request_id: "req-err-500",
      },
    });
  });

  it("parses valid input and maps invalid input to InputValidationError with redacted issues", () => {
    const schema = z.object({
      query: z.string().min(1),
      limit: z.number().int().min(1).max(10).default(5),
    });

    expect(parseInput(schema, { query: "alice" })).toEqual({ query: "alice", limit: 5 });

    const leakedVal = ["AIza", "X".repeat(35)].join("");
    const strictSchema = z.object({
      nested: z.object({
        name: z.string().refine(() => false, `Bad value ${leakedVal}`),
      }),
    });

    let caught: unknown;
    try {
      parseInput(strictSchema, { nested: { name: "x" } });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(InputValidationError);
    const envelope = toErrorEnvelope(caught);
    expect(envelope.status).toBe(400);
    expect(envelope.body.error).toBe("validation_error");
    expect(envelope.body.message).toBe("Request validation failed");
    const issues = envelope.body.issues as Array<Record<string, unknown>>;
    expect(issues).toHaveLength(1);
    expect(Object.keys(issues[0] ?? {}).sort()).toEqual(["code", "message", "path"]);
    expect(issues[0]?.path).toBe("nested.name");
    expect(String(issues[0]?.message)).not.toContain(leakedVal);
    expect(String(issues[0]?.message)).toContain("AIza[REDACTED]");
  });

  it("validates episode group and content conflicts via assertNoEpisodeConflict", () => {
    expect(() => assertNoEpisodeConflict("ep-1", "group-a", "group-a", true)).not.toThrow();

    expect(() => assertNoEpisodeConflict("ep-1", "group-a", "group-b", true)).toThrowError(
      DirectServiceError,
    );
    try {
      assertNoEpisodeConflict("ep-1", "group-a", "group-b", true);
    } catch (err) {
      expect(err).toMatchObject({
        status: 409,
        code: "episode_group_conflict",
        message: "Episode 'ep-1' already exists in group 'group-a'",
      });
    }

    try {
      assertNoEpisodeConflict("ep-1", "group-a", "group-b", false, {
        exposeExistingGroup: false,
      });
    } catch (err) {
      expect(err).toMatchObject({
        status: 409,
        code: "episode_group_conflict",
        message: "Cannot overwrite existing episode in a different group",
      });
    }

    try {
      assertNoEpisodeConflict("ep-1", "group-a", "group-a", false);
    } catch (err) {
      expect(err).toMatchObject({
        status: 409,
        code: "episode_conflict",
        message: "Episode 'ep-1' already exists with different content",
      });
    }
  });
});
