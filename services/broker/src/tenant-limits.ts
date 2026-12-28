export interface TenantResourceLimits {
  pendingCommands: number;
  openInvestigations: number;
  artifacts: number;
  pendingTriage: number;
}

export type TenantQuotaResource = keyof TenantResourceLimits;

export const DEFAULT_TENANT_RESOURCE_LIMITS: TenantResourceLimits = {
  pendingCommands: 10_000,
  openInvestigations: 10_000,
  artifacts: 100_000,
  pendingTriage: 50_000,
};

export class TenantQuotaExceededError extends Error {
  readonly code = "FAULTLINE_TENANT_QUOTA";
  readonly statusCode = 429;

  constructor(
    readonly resource: TenantQuotaResource,
    readonly limit: number,
  ) {
    super(
      `Tenant ${resourceLabel(resource)} quota reached; `
      + "wait for queued work or retention cleanup, or contact a tenant administrator.",
    );
    this.name = "TenantQuotaExceededError";
  }
}

export function tenantResourceLimits(
  overrides: Partial<TenantResourceLimits> = {},
): TenantResourceLimits {
  return {
    pendingCommands: positiveLimit(
      overrides.pendingCommands,
      DEFAULT_TENANT_RESOURCE_LIMITS.pendingCommands,
    ),
    openInvestigations: positiveLimit(
      overrides.openInvestigations,
      DEFAULT_TENANT_RESOURCE_LIMITS.openInvestigations,
    ),
    artifacts: positiveLimit(
      overrides.artifacts,
      DEFAULT_TENANT_RESOURCE_LIMITS.artifacts,
    ),
    pendingTriage: positiveLimit(
      overrides.pendingTriage,
      DEFAULT_TENANT_RESOURCE_LIMITS.pendingTriage,
    ),
  };
}

export function assertTenantQuota(
  resource: TenantQuotaResource,
  current: number,
  incoming: number,
  limit: number,
): void {
  if (current + incoming > limit) {
    throw new TenantQuotaExceededError(resource, limit);
  }
}

export function isTenantQuotaExceededError(
  error: unknown,
): error is TenantQuotaExceededError {
  return error instanceof TenantQuotaExceededError;
}

function positiveLimit(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value > 0
    ? value
    : fallback;
}

function resourceLabel(resource: TenantQuotaResource): string {
  switch (resource) {
    case "pendingCommands":
      return "pending-command";
    case "openInvestigations":
      return "open-investigation";
    case "artifacts":
      return "artifact";
    case "pendingTriage":
      return "pending-triage";
  }
}
