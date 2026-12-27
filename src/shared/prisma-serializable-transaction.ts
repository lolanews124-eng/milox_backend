import { Prisma, type PrismaClient } from "@prisma/client";

function isRetryableSerializationError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  // P2034: write conflict / deadlock
  // P2024: timed out fetching a pool connection
  if (error.code === "P2034" || error.code === "P2024") return true;
  // P2028: retry only start-time contention ("Unable to start a transaction"),
  // not mid-transaction timeouts ("Transaction already closed") which would
  // multiply slow queries under load.
  if (error.code === "P2028") {
    return error.message.includes("Unable to start a transaction");
  }
  return false;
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

/** Retries Postgres write conflicts, deadlocks (P2034), and tx start contention. */
export async function runTransactionWithRetry<T>(
  database: PrismaClient,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  options: {
    attempts?: number;
    isolationLevel?: Prisma.TransactionIsolationLevel;
    maxWait?: number;
    timeout?: number;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? 5;
  const txOptions =
    options.isolationLevel !== undefined ||
    options.maxWait !== undefined ||
    options.timeout !== undefined
      ? {
          ...(options.isolationLevel !== undefined
            ? { isolationLevel: options.isolationLevel }
            : {}),
          ...(options.maxWait !== undefined ? { maxWait: options.maxWait } : {}),
          ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
        }
      : undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await database.$transaction(operation, txOptions);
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
