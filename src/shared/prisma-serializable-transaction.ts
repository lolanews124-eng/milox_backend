import { Prisma, type PrismaClient } from "@prisma/client";

function isRetryableSerializationError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  // P2034: write conflict / deadlock
  // P2024: timed out fetching a pool connection
  // P2028: transaction maxWait / timeout
  return error.code === "P2034" || error.code === "P2024" || error.code === "P2028";
}

function backoffMs(attempt: number): number {
  // 25, 50, 100, 200… + small jitter — avoids thundering herd on P2034.
  const base = Math.min(25 * 2 ** (attempt - 1), 400);
  return base + Math.floor(Math.random() * 40);
}

export async function runSerializableTransaction<T>(
  database: PrismaClient,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  attempts = 8,
): Promise<T> {
  return runTransactionWithRetry(database, operation, {
    attempts,
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  });
}

/** Retries Postgres write conflicts and deadlocks (Prisma P2034). */
export async function runTransactionWithRetry<T>(
  database: PrismaClient,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  options: {
    attempts?: number;
    isolationLevel?: Prisma.TransactionIsolationLevel;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? 5;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await database.$transaction(
        operation,
        options.isolationLevel
          ? { isolationLevel: options.isolationLevel }
          : undefined,
      );
    } catch (error) {
      lastError = error;
      if (attempt < attempts && isRetryableSerializationError(error)) {
        await new Promise((resolve) =>
          setTimeout(resolve, backoffMs(attempt)),
        );
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Transaction retry exhausted");
}
