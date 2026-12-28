import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertPathContained } from "@faultline/platform-paths";
import type {
  DeviceInstallationRecord,
} from "./installation-record.js";
import type {
  DeviceUpdatePeerRequest,
} from "./device-update-stager.js";

export async function prepareInstalledUpdatePeer(
  record: DeviceInstallationRecord,
  peerRole: "developer" | "intake",
  request: DeviceUpdatePeerRequest,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<boolean> {
  const response = await peerRequest(record, peerRole, "prepare", request, fetcher)
    .catch(() => undefined);
  if (!response) return false;
  if (!response.ok) return false;
  const body = await response.json() as { ready?: unknown };
  return body.ready === true;
}

export async function cancelInstalledUpdatePeer(
  record: DeviceInstallationRecord,
  peerRole: "developer" | "intake",
  operationId: string,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<void> {
  const response = await peerRequest(
    record,
    peerRole,
    "cancel",
    { operationId },
    fetcher,
  );
  if (!response.ok) {
    throw new Error(`Installed ${peerRole} endpoint rejected update cancellation.`);
  }
}

async function peerRequest(
  record: DeviceInstallationRecord,
  peerRole: "developer" | "intake",
  operation: "prepare" | "cancel",
  body: DeviceUpdatePeerRequest | { operationId: string },
  fetcher: typeof fetch,
): Promise<Response> {
  const endpoint = record.endpoints.find((candidate) => candidate.role === peerRole);
  if (!endpoint) throw new Error(`Installed ${peerRole} endpoint is unavailable.`);
  const root = resolve(dirname(endpoint.identityPath));
  const tokenPath = assertPathContained(resolve(root, "data", "internal-token"), root);
  const token = (await readFile(tokenPath, "utf8")).trim();
  if (!token) throw new Error(`Installed ${peerRole} endpoint control token is unavailable.`);
  const port = peerRole === "developer" ? 9683 : 9682;
  return fetcher(`http://127.0.0.1:${port}/lifecycle/update/${operation}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}
