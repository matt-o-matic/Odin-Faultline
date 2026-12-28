const retryableTransactionCodes = new Set(["40001", "40P01"]);

export async function retryPostgresTransaction<T>(
  operation: () => Promise<T>,
  attempts = 5,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt + 1 >= attempts || !isRetryableTransactionError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (2 ** attempt)));
    }
  }
}

function isRetryableTransactionError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "code" in error
    && retryableTransactionCodes.has(String(error.code)),
  );
}
