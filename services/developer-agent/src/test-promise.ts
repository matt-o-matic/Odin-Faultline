export async function captureFailure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    throw new Error("Expected the operation to fail.");
  } catch (error) {
    return error;
  }
}
