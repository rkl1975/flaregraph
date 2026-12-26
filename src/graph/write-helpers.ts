import { ServiceError } from "../services/errors";

const GROUP_CONFLICT_PATTERN =
  /NOT NULL constraint failed:\s*(?:episodes|entities|edges)\.group_id/i;

export function rethrowIfGroupConflict(err: unknown, message: string): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (GROUP_CONFLICT_PATTERN.test(msg)) {
    throw new ServiceError(409, "group_conflict", message);
  }
  throw err;
}
