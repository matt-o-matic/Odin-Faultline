import {
  describe,
  expect,
  it,
} from "vitest";
import {
  assertTenantQuota,
  DEFAULT_TENANT_RESOURCE_LIMITS,
  TenantQuotaExceededError,
  tenantResourceLimits,
} from "./tenant-limits.js";

describe("tenant resource limits", () => {
  it("uses positive safe overrides and rejects invalid limits", () => {
    expect(tenantResourceLimits({
      pendingCommands: 7,
      openInvestigations: 0,
      artifacts: Number.NaN,
      pendingTriage: Number.MAX_VALUE,
    })).toEqual({
      ...DEFAULT_TENANT_RESOURCE_LIMITS,
      pendingCommands: 7,
    });
  });

  it("allows the exact cap and reports a typed 429 above it", () => {
    expect(() => assertTenantQuota(
      "pendingCommands",
      4,
      1,
      5,
    )).not.toThrow();
    expect(() => assertTenantQuota(
      "pendingCommands",
      5,
      1,
      5,
    )).toThrow(expect.objectContaining({
      code: "FAULTLINE_TENANT_QUOTA",
      limit: 5,
      resource: "pendingCommands",
      statusCode: 429,
    }));
    expect(new TenantQuotaExceededError(
      "artifacts",
      10,
    ).message).toMatch(/retention cleanup|tenant administrator/i);
  });
});
