import { createPublicKey, randomBytes, verify } from "node:crypto";
import {
  canonicalJson, DeviceHardwareUpgradeFailureSchema, DeviceHardwareUpgradeRequestSchema, DeviceHardwareUpgradeResponseSchema,
  deviceHardwareUpgradeProof, deviceHardwareUpgradeStatusProof,
  type DeviceHardwareUpgradeRequest, type DeviceHardwareUpgradeStatusRequest,
  type DeviceHardwareUpgradeResponse,
} from "@faultline/contracts";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import type { DeviceInstallationRecord } from "./installation-record.js";
import { sameBinding, type HardwareUpgradeJournal } from "./device-hardware-upgrade-state.js";

export class HardwareUpgradeRequestError extends Error {}

export function hardwareUpgradeScope(record: DeviceInstallationRecord, journal: HardwareUpgradeJournal) {
  return { schemaVersion: 1 as const, operationId: journal.operationId,
    organizationId: record.organizationId!, deviceId: record.deviceId,
    timestamp: new Date().toISOString(), nonce: randomBytes(24).toString("base64url") };
}

export async function signHardwareUpgrade(record: DeviceInstallationRecord, journal: HardwareUpgradeJournal,
  provider: PlatformCryptoProvider, retryFailed: boolean): Promise<DeviceHardwareUpgradeRequest> {
  const intent = {
    ...hardwareUpgradeScope(record, journal), expectedBindingKey: journal.oldBindingKey,
    newBindingKey: journal.newBindingKey, newKeyId: journal.newKeyId,
    endpointIds: record.endpoints.map((endpoint) => endpoint.endpointId).sort(),
    assuranceEvidence: { provider: "macos_secure_enclave" as const, hardwareBacked: true as const, attested: false as const }, retryFailed,
  };
  const proof = deviceHardwareUpgradeProof(intent);
  return DeviceHardwareUpgradeRequestSchema.parse({ ...intent,
    oldKeySignature: (await provider.sign(journal.oldKeyId, proof)).signature,
    newKeySignature: (await provider.sign(journal.newKeyId, proof)).signature,
  });
}

export async function signHardwareStatus(record: DeviceInstallationRecord, journal: HardwareUpgradeJournal,
  provider: PlatformCryptoProvider): Promise<DeviceHardwareUpgradeStatusRequest> {
  const intent = hardwareUpgradeScope(record, journal);
  return { ...intent, signature: (await provider.sign(journal.newKeyId, deviceHardwareUpgradeStatusProof(intent))).signature };
}

export async function postHardwareUpgrade(record: DeviceInstallationRecord,
  body: DeviceHardwareUpgradeRequest | DeviceHardwareUpgradeStatusRequest,
  status: boolean, request: typeof fetch = fetch): Promise<DeviceHardwareUpgradeResponse> {
  const response = await request(new URL(`/api/device-hardware-upgrades${status ? "/status" : ""}`, record.brokerOrigin), {
    method: "POST", redirect: "error",
    headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body),
  });
  if (!response.body) {
    throw new Error("The Hub could not confirm this hardware upgrade. Saved progress is available to resume.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 64_000) throw new Error("The Hub returned an invalid hardware upgrade response.");
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!response.ok) {
    const failure = DeviceHardwareUpgradeFailureSchema.safeParse(value);
    const messages = {
      endpoints_need_update: "Update all installed Device endpoints before enabling hardware protection, then resume.",
      identity_conflict: "The local and Hub Device identities differ. Check this installation before resuming hardware protection.",
      expired_proof: "The hardware authorization expired. Resume to send a fresh signed request.",
      operation_not_found: "The Hub has not accepted this hardware upgrade. Resume to submit the saved hardware key.",
      invalid_proof: "The Hub could not verify Device binding ownership. Check this installation's existing key before resuming.",
      rejected: "The Hub could not confirm this hardware upgrade. Saved progress is available to resume.",
    };
    throw new HardwareUpgradeRequestError(messages[failure.success ? failure.data.code : "rejected"]);
  }
  return DeviceHardwareUpgradeResponseSchema.parse(value);
}

export function assertHardwareReceipt(record: DeviceInstallationRecord, journal: Pick<HardwareUpgradeJournal, "operationId" | "newKeyId" | "newBindingKey">,
  receipt: DeviceHardwareUpgradeResponse): void {
  const expectedEndpoints = record.endpoints.map((endpoint) => endpoint.endpointId).sort();
  if (receipt.deviceId !== record.deviceId || receipt.organizationId !== record.organizationId
    || receipt.operationId !== journal.operationId || receipt.newKeyId !== journal.newKeyId
    || !sameBinding(receipt.bindingKey, journal.newBindingKey)
    || canonicalJson(receipt.endpoints.map((endpoint) => endpoint.endpointId).sort()) !== canonicalJson(expectedEndpoints)
    || canonicalJson(receipt.endpointCommandIds.map((endpoint) => endpoint.endpointId).sort()) !== canonicalJson(expectedEndpoints)
    || receipt.endpoints.some((endpoint) => !receipt.endpointCommandIds.some((reference) =>
      reference.endpointId === endpoint.endpointId && reference.commandId === endpoint.commandId))) {
    throw new Error("The Hub response does not match the requested Device hardware upgrade.");
  }
}

export function verifyHardwareSignature(key: HardwareUpgradeJournal["newBindingKey"], proof: string, signature: string): boolean {
  try { return verify("sha256", Buffer.from(proof), createPublicKey({ key: key.publicJwk, format: "jwk" }), Buffer.from(signature, "base64url")); }
  catch { return false; }
}
