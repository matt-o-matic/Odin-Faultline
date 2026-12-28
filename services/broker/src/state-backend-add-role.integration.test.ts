import { sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  deviceEnrollmentFinalizationPayload,
  deviceEnrollmentProofPayload,
} from "@faultline/contracts";
import type { BrokerStore } from "./store.js";
import { PostgresStateBackend } from "./state-backend.js";
import {
  brokerStore,
  enroll,
  enrollmentBegin,
  p256Key,
} from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const organizationId = `org_add_role_${Date.now()}_${
  Math.random().toString(36).slice(2, 8)
}`;
let backend: PostgresStateBackend;
let store: BrokerStore;

integration("PostgreSQL Device add-role persistence", () => {
  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
  });

  afterAll(async () => backend?.close());

  it("keeps the Device and Intake identity while adding Developer across restart", async () => {
    const initial = await enroll(store, organizationId, ["intake"]);
    const originalIntake = initial.endpoints[0]!;
    const pairing = await store.createPairingKey(
      organizationId,
      {
        roles: ["developer"],
        existingDeviceId: initial.device.deviceId,
      },
      "oidc:add-role-admin",
    );
    const beginRequest = enrollmentBegin(
      pairing.secret,
      initial.binding,
      ["developer"],
      initial.device.machineCommitment!,
      `postgres-add-role-${Date.now()}`,
    );
    beginRequest.existingDeviceId = initial.device.deviceId;
    const reserved = await store.beginEnrollment(beginRequest);
    const setup = await store.proveEnrollment(
      reserved.enrollmentTransactionId,
      {
        nonce: reserved.proofNonce,
        signature: signature(
          initial.binding.privateKey,
          deviceEnrollmentProofPayload(
            reserved.enrollmentTransactionId,
            reserved.proofNonce,
          ),
        ),
      },
    );
    for (const step of [
      "manager_installed",
      "developer_installed",
      "supervision_configured",
      "health_verified",
    ] as const) {
      await store.updateEnrollmentStep(
        reserved.enrollmentTransactionId,
        setup.setupToken,
        step,
        { state: "succeeded", completedAt: new Date().toISOString() },
      );
    }
    const developer = p256Key();
    const completed = await store.finalizeEnrollment(
      reserved.enrollmentTransactionId,
      setup.setupToken,
      {
        endpointKeys: { developer: developer.publicKey },
        endpointHealth: {
          developer: {
            healthy: true,
            installedVersion: "0.1.0",
            capabilities: [{ id: "developer.status", version: 1 }],
            supportedContractVersions: [CONTRACT_VERSION],
          },
        },
        bindingNonce: setup.finalizeNonce,
        bindingSignature: signature(
          initial.binding.privateKey,
          deviceEnrollmentFinalizationPayload(
            reserved.enrollmentTransactionId,
            setup.finalizeNonce,
          ),
        ),
      },
    );

    expect(completed.device.deviceId).toBe(initial.device.deviceId);
    expect(completed.device.bindingKey).toEqual(initial.device.bindingKey);
    expect(completed.endpoints).toEqual([
      expect.objectContaining({
        role: "developer",
        lifecycleState: "active",
      }),
    ]);
    expect((await store.getDevice(
      organizationId,
      initial.device.deviceId,
    ))?.endpoints).toEqual(expect.arrayContaining([
      expect.objectContaining({
        endpointId: originalIntake.endpointId,
        role: "intake",
        lifecycleState: "active",
      }),
      expect.objectContaining({
        role: "developer",
        lifecycleState: "active",
      }),
    ]));

    await backend.close();
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    const restarted = await store.getDevice(
      organizationId,
      initial.device.deviceId,
    );
    expect(restarted?.deviceId).toBe(initial.device.deviceId);
    expect(restarted?.bindingKey).toEqual(initial.device.bindingKey);
    expect(restarted?.endpoints.map((endpoint) => endpoint.role).sort())
      .toEqual(["developer", "intake"]);
  });
});

function signature(
  privateKey: ReturnType<typeof p256Key>["privateKey"],
  payload: string,
): string {
  return sign("sha256", Buffer.from(payload, "utf8"), privateKey)
    .toString("base64url");
}
