const warnedInvalidCollections = new Set<string>();

export function parseCollection<T>(
  value: unknown,
  schema: {
    safeParse(input: unknown): { success: true; data: T } | { success: false };
  },
  collection = "unknown",
): T[] {
  return Array.isArray(value)
    ? value.map((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success
          ? parsed.data
          : preserveInvalidRow(item, collection) as T;
      })
    : [];
}

export function preserveInvalidRow(
  input: unknown,
  collection: string,
): unknown {
  if (!warnedInvalidCollections.has(collection)) {
    warnedInvalidCollections.add(collection);
    console.warn(
      `[broker-state] Preserving a schema-invalid ${collection} row in place.`,
    );
  }
  return input;
}
