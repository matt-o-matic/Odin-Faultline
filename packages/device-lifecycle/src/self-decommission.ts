import { randomBytes } from "node:crypto";
import {
  DecommissionRequestSchema,
  deviceSelfDecommissionProof,
  type DecommissionRequest,
  type DeviceRole,
  type DeviceSelfDecommissionRequest,
} from "@faultline/contracts";
import {
  createPlatformCrypto,
  type PlatformCryptoProvider,
} from "@faultline/platform-crypto";
import type { DeviceInstallationRecord } from "./installation-record.js";

export interface SelfDecommissionInput {
  endpointRole?: DeviceRole;
  removeWorktrees: boolean;
  removeMetadata: boolean;
}

export interface SelfDecommissionOptions {
  fetch?: typeof fetch;
  cryptoFactory?(
    dataRoot: string,
  ): Promise<PlatformCryptoProvider>;
  now?: () => Date;
  nonce?: () => string;
}

export async function requestDeviceSelfDecommission(
  record: DeviceInstallationRecord,
  input: SelfDecommissionInput,
  options: SelfDecommissionOptions = {},
): Promise<DecommissionRequest> {
  if (!record.organizationId || !record.bindingKeyId) {
    throw new Error(
      "Installed Device identity is incomplete; re-enrollment is required.",
    );
  }
  const endpointId = input.endpointRole
    ? record.endpoints.find((endpoint) => endpoint.role === input.endpointRole)
      ?.endpointId
    : undefined;
  if (input.endpointRole && !endpointId) {
    throw new Error("The selected endpoint is not installed on this Device.");
  }
  const unsigned = {
    organizationId: record.organizationId,
    deviceId: record.deviceId,
    endpointId,
    timestamp: (options.now?.() ?? new Date()).toISOString(),
    nonce: options.nonce?.() ?? randomBytes(24).toString("base64url"),
    removeWorktrees: input.removeWorktrees,
    removeMetadata: input.removeMetadata,
  };
  const crypto = await (
    options.cryptoFactory?.(record.deviceCryptoRoot)
    ?? createPlatformCrypto({ dataRoot: record.deviceCryptoRoot })
  );
  const signed = await crypto.sign(
    record.bindingKeyId,
    deviceSelfDecommissionProof(unsigned),
  );
  if (signed.keyId !== record.bindingKeyId) {
    throw new Error(
      "Installed Device identity no longer matches; re-enrollment is required.",
    );
  }
  const request: DeviceSelfDecommissionRequest = {
    ...unsigned,
    signature: signed.signature,
  };
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const endpoint = new URL("/api/device-self-decommission", record.brokerOrigin);
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  const payload = await readResponse(response);
  if (!response.ok) {
    throw new Error(
      typeof payload.error === "string"
        ? payload.error.slice(0, 1_000)
        : `The Hub rejected local removal (${response.status}).`,
    );
  }
  return DecommissionRequestSchema.parse(payload.decommission);
}

async function readResponse(
  response: Response,
): Promise<Record<string, unknown>> {
  const payload = await response.json().catch(() => undefined);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(
      `The Hub returned an invalid local removal response (${response.status}).`,
    );
  }
  return payload as Record<string, unknown>;
}
