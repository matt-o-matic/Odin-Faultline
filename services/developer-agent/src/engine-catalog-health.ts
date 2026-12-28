import {
  EngineModelCatalogSchema,
  redactCredentials,
  type EngineAdapter,
  type EngineModelCatalog,
} from "@faultline/contracts";

export const LAST_KNOWN_GOOD_CATALOG_TTL_MS = 15 * 60_000;

export function initialCatalog(adapter: EngineAdapter): EngineModelCatalog {
  try {
    return adapter.modelCatalog
      ? EngineModelCatalogSchema.parse(adapter.modelCatalog())
      : unavailableCatalog(
          adapter.id,
          "The adapter has not implemented model discovery.",
        );
  } catch (error) {
    return unavailableCatalog(adapter.id, safeFailure(error));
  }
}

export function unavailableCatalog(
  adapterId: string,
  reason: string,
): EngineModelCatalog {
  return EngineModelCatalogSchema.parse({
    adapterId,
    observedAt: new Date().toISOString(),
    availability: "unavailable",
    unavailableReason: reason,
    models: [],
  });
}

export function catalogEligibleForNewWork(
  catalog: EngineModelCatalog | undefined,
  now = new Date().toISOString(),
): boolean {
  if (catalog?.availability !== "available") return false;
  if (!catalog.staleSince) return true;
  return Date.parse(catalog.staleSince) + LAST_KNOWN_GOOD_CATALOG_TTL_MS
    > Date.parse(now);
}

export function safeFailure(error: unknown): string {
  const fallback = "Engine model catalog is unavailable.";
  if (!(error instanceof Error)) return fallback;
  return redactCredentials(error.message).replace(/\s+/g, " ").trim()
    .slice(0, 1_000) || fallback;
}
