import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  CONTRACT_VERSION,
  deviceEnrollmentFinalizationPayload,
  deviceEnrollmentProofPayload,
  type DeviceEnrollmentBeginRequest,
  type DeviceRole,
  type ObservedError,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { PostgresStateBackend } from "./state-backend.js";

export const POSTGRES_TEST_DISPLAY_SECRET =
  "postgres-integration-display-secret-with-more-than-32-characters";

export function observedError(
  organizationId: string,
  service: string,
): ObservedError {
  return {
    organizationId,
    source: "flat-file",
    service,
    environment: "production",
    severity: "error",
    message: `Error: ${service} failed`,
    occurredAt: new Date().toISOString(),
    repository: { slug: `example/${service}` },
    attributes: {},
  };
}

export function brokerStore(stateBackend: PostgresStateBackend): BrokerStore {
  return new BrokerStore(stateBackend, {
    pairingDisplaySecret: POSTGRES_TEST_DISPLAY_SECRET,
  });
}

export async function enroll(
  storeInstance: BrokerStore,
  organizationId: string,
  roles: DeviceRole[],
) {
  const binding = p256Key();
  const pairing = await storeInstance.createPairingKey(
    organizationId,
    { roles },
    `oidc:${organizationId}:admin`,
  );
  const reserved = await storeInstance.beginEnrollment(enrollmentBegin(
    pairing.secret,
    binding,
    roles,
    "c".repeat(64),
    `complete-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  ));
  const setup = await storeInstance.proveEnrollment(
    reserved.enrollmentTransactionId,
    {
      nonce: reserved.proofNonce,
      signature: signature(
        binding.privateKey,
        deviceEnrollmentProofPayload(
          reserved.enrollmentTransactionId,
          reserved.proofNonce,
        ),
      ),
    },
  );
  for (const step of [
    "manager_installed",
    "supervision_configured",
    "health_verified",
  ] as const) {
    await storeInstance.updateEnrollmentStep(
      reserved.enrollmentTransactionId,
      setup.setupToken,
      step,
      { state: "succeeded", completedAt: new Date().toISOString() },
    );
  }
  for (const role of roles) {
    await storeInstance.updateEnrollmentStep(
      reserved.enrollmentTransactionId,
      setup.setupToken,
      role === "developer" ? "developer_installed" : "intake_installed",
      { state: "succeeded", completedAt: new Date().toISOString() },
    );
  }
  const endpointKeys = Object.fromEntries(
    roles.map((role) => [role, p256Key()]),
  );
  const result = await storeInstance.finalizeEnrollment(
    reserved.enrollmentTransactionId,
    setup.setupToken,
    {
      endpointKeys: Object.fromEntries(
        roles.map((role) => [role, endpointKeys[role]!.publicKey]),
      ),
      endpointHealth: Object.fromEntries(roles.map((role) => [role, {
        healthy: true,
        installedVersion: "0.1.0",
        capabilities: [{ id: `${role}.status`, version: 1 }],
        supportedContractVersions: [CONTRACT_VERSION],
      }])),
      bindingNonce: setup.finalizeNonce,
      bindingSignature: signature(
        binding.privateKey,
        deviceEnrollmentFinalizationPayload(
          reserved.enrollmentTransactionId,
          setup.finalizeNonce,
        ),
      ),
    },
  );
  return { ...result, binding };
}

export function enrollmentBegin(
  pairingKey: string,
  binding: ReturnType<typeof p256Key>,
  requestedRoles: DeviceRole[],
  machineCommitment: string,
  idempotencyKey: string,
): DeviceEnrollmentBeginRequest {
  return {
    pairingKey,
    requestedRoles,
    bindingKey: binding.publicKey,
    platform: { os: "linux", architecture: "x64", version: "test" },
    hostname: "postgres-integration-host",
    friendlyName: "PostgreSQL integration host",
    machineCommitment,
    assuranceLevel: "hardware_bound",
    assuranceEvidence: { provider: "linux_tpm", hardwareBacked: true },
    reducedAssuranceAcknowledged: false,
    installerVersion: "0.1.0",
    idempotencyKey,
  };
}

export function p256Key() {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKey: pair.privateKey,
    publicKey: {
      algorithm: "ES256" as const,
      publicJwk: pair.publicKey.export({ format: "jwk" }) as
        JsonWebKey & Record<string, unknown> & {
          kty: "EC";
          crv: "P-256";
          x: string;
          y: string;
        },
    },
  };
}

function signature(privateKey: KeyObject, payload: string): string {
  return sign("sha256", Buffer.from(payload, "utf8"), privateKey)
    .toString("base64url");
}

export function document(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a state document.");
  }
  return value as Record<string, unknown>;
}

export function records(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object"
          && item !== null
          && !Array.isArray(item),
      )
    : [];
}

export function ids(value: unknown, property: string): string[] {
  return records(value).flatMap(
    (item) => typeof item[property] === "string" ? [item[property]] : [],
  );
}

export function withSearchPath(
  connectionString: string,
  schema: string,
): string {
  if (!/^faultline_migration_[a-z0-9_]+$/.test(schema)) {
    throw new Error("Unsafe migration-test schema name.");
  }
  const url = new URL(connectionString);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}
