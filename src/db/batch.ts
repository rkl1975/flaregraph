import { chunkArray } from "../lib/collections";

export const D1_MAX_IN_PARAMS = 90;
export const D1_BATCH_STATEMENT_LIMIT = 50;

export function sqlPlaceholders(count: number): string {
  if (!Number.isInteger(count) || count <= 0) {
    throw new RangeError(`count must be a positive integer, received ${count}`);
  }
  return new Array<string>(count).fill("?").join(", ");
}

export async function runD1Batches(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
  batchSize = D1_BATCH_STATEMENT_LIMIT,
): Promise<void> {
  if (statements.length === 0) {
    return;
  }
  for (const batch of chunkArray(statements, batchSize)) {
    await db.batch(batch);
  }
}
