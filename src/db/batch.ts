export const D1_MAX_IN_PARAMS = 90;
export const D1_BATCH_STATEMENT_LIMIT = 50;

export function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError(`chunkSize must be a positive integer, received ${chunkSize}`);
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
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
