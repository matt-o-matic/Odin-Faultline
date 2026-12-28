import { describe, expect, it } from "vitest";

import {
  DeviceReleaseManifestSchema,
  EnrollmentTransactionRecordSchema,
  canTransitionDecommission,
  canTransitionDeviceRelease,
  canTransitionEnrollment,
  deviceReleaseManifestPayload,
} from "./index.js";

const p256 = {
  algorithm: "ES256" as const,
  publicJwk: {
    kty: "EC" as const,
    crv: "P-256" as const,
    x: "A".repeat(43),
    y: "B".repeat(43),
  },
};

describe("Device lifecycle contracts", () => {
  it("requires explicit acknowledgment for reduced assurance", () => {
    const base = {
      enrollmentTransactionId: "enr_test",
      pairingKeyId: "pkey_test",
      organizationId: "org_test",
      requestedRoles: ["developer"] as const,
      state: "installing" as const,
      reservationOwner: "installer:test",
      leaseExpiresAt: "2026-07-23T18:00:00.000Z",
      lastRenewedAt: "2026-07-23T17:30:00.000Z",
      idempotencyKey: "install-test",
      platform: { os: "linux" as const, architecture: "x64", version: "24.04" },
      hostname: "devbox",
      proposedFriendlyName: "devbox",
      installerVersion: "1.0.0",
      bindingKey: p256,
      machineCommitment: "a".repeat(64),
      assuranceLevel: "reduced" as const,
      assuranceEvidence: {
        provider: "linux_restricted_file" as const,
        hardwareBacked: false,
      },
      steps: [],
      endpointKeys: {},
      proofNonceHash: "c".repeat(64),
      proofNonceExpiresAt: "2026-07-23T17:45:00.000Z",
      createdAt: "2026-07-23T17:00:00.000Z",
    };
    expect(EnrollmentTransactionRecordSchema.safeParse({
      ...base,
      reducedAssuranceAcknowledged: false,
    }).success).toBe(false);
    expect(EnrollmentTransactionRecordSchema.safeParse({
      ...base,
      reducedAssuranceAcknowledged: true,
    }).success).toBe(true);
  });

  it("enforces enrollment terminal states and atomic finalization order", () => {
    expect(canTransitionEnrollment("reserved", "installing")).toBe(true);
    expect(canTransitionEnrollment("verifying", "finalizing")).toBe(true);
    expect(canTransitionEnrollment("finalizing", "completed")).toBe(true);
    expect(canTransitionEnrollment("installing", "completed")).toBe(false);
    expect(canTransitionEnrollment("completed", "installing")).toBe(false);
  });

  it("allows drain cancellation only before revocation and update rollback after failure", () => {
    expect(canTransitionDecommission("draining", "cancelled")).toBe(true);
    expect(canTransitionDecommission("ready_for_revocation", "cancelled")).toBe(false);
    expect(canTransitionDeviceRelease("verifying", "rolling_back")).toBe(true);
    expect(canTransitionDeviceRelease("rolling_back", "rolled_back")).toBe(true);
    expect(canTransitionDeviceRelease("healthy", "rolling_back")).toBe(false);
  });

  it("accepts one bounded whole-Device manifest and rejects escaping or duplicate components", () => {
    const manifest = {
      schemaVersion: 1,
      releaseId: "drel_1.2.3",
      version: "1.2.3",
      builtAt: "2026-07-23T17:00:00.000Z",
      platform: "linux",
      architecture: "x64",
      minimumBrokerContractVersion: 2,
      maximumBrokerContractVersion: 2,
      components: [{
        name: "local-manager",
        version: "1.2.3",
        relativePath: "bin/faultline-manager",
        size: 42,
        sha256: "a".repeat(64),
        installScope: "user",
        roles: [],
        executable: true,
      }],
      lifecycleRunnerVersion: "1.2.3",
      rollback: { compatibleFrom: ["1.2.2"], minimumRetainedVersion: "1.2.2" },
      signingKeyId: "release-2026",
      signature: "s".repeat(64),
    } as const;
    expect(DeviceReleaseManifestSchema.parse(manifest).components).toHaveLength(1);
    const extended = DeviceReleaseManifestSchema.parse({
      ...manifest,
      futureReleaseField: { enabled: true },
      components: [{
        ...manifest.components[0],
        futureComponentField: "preserved",
      }],
    });
    expect(extended).toMatchObject({
      futureReleaseField: { enabled: true },
      components: [{ futureComponentField: "preserved" }],
    });
    const reordered = Object.fromEntries(
      Object.entries(extended).reverse(),
    ) as typeof extended;
    expect(deviceReleaseManifestPayload(reordered)).toBe(
      deviceReleaseManifestPayload(extended),
    );
    const contractBridge = DeviceReleaseManifestSchema.parse({
      ...manifest,
      minimumBrokerContractVersion: 1,
    });
    const { signature: _signature, ...legacyPayload } = contractBridge;
    expect(deviceReleaseManifestPayload(contractBridge)).toBe(
      JSON.stringify(legacyPayload),
    );
    expect(DeviceReleaseManifestSchema.safeParse({
      ...manifest,
      components: [{ ...manifest.components[0], relativePath: "../outside" }],
    }).success).toBe(false);
    expect(DeviceReleaseManifestSchema.safeParse({
      ...manifest,
      components: [
        manifest.components[0],
        { ...manifest.components[0], relativePath: "bin/other" },
      ],
    }).success).toBe(false);
    expect(DeviceReleaseManifestSchema.safeParse({
      ...manifest,
      components: [
        manifest.components[0],
        {
          ...manifest.components[0],
          name: "machine-manager",
          installScope: "machine",
        },
      ],
    }).success).toBe(true);
  });
});
