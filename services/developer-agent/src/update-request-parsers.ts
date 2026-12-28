export function parseUpdatePreparation(input: unknown): {
  operationId: string;
  updatePolicy: "drain" | "emergency";
} | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = input as Record<string, unknown>;
  if (typeof value.operationId !== "string"
    || !/^upd_[A-Za-z0-9._-]{8,200}$/.test(value.operationId)
    || (value.updatePolicy !== "drain" && value.updatePolicy !== "emergency")) return undefined;
  return {
    operationId: value.operationId,
    updatePolicy: value.updatePolicy,
  };
}

export function parseUpdateOperationId(input: unknown): string | undefined {
  const value = (input as { operationId?: unknown } | undefined)?.operationId;
  return typeof value === "string" && /^upd_[A-Za-z0-9._-]{8,200}$/.test(value)
    ? value
    : undefined;
}
