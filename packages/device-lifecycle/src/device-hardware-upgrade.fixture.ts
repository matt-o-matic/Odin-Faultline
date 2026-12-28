import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { expect, vi } from "vitest";
import {
  CONTRACT_VERSION, DeviceHardwareUpgradeRequestSchema, DeviceHardwareUpgradeStatusRequestSchema,
  DeviceReleaseManifestSchema, deviceHardwareUpgradeProof, deviceHardwareUpgradeStatusProof,
  deviceReleaseManifestPayload, type DeviceHardwareUpgradeFailure, type DeviceHardwareUpgradeRequest,
  type DeviceHardwareUpgradeResponse, type DeviceHardwareUpgradeStatusRequest, type DeviceReleaseComponent,
  type DeviceRole,
} from "@faultline/contracts";
import { LocalStatusRepository } from "@faultline/local-manager";
import { SoftwarePlatformCryptoProvider, type PlatformCryptoProvider } from "@faultline/platform-crypto";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { executeDeviceHardwareUpgradePlan } from "./device-hardware-upgrade-execution.js";
import type { DeviceHardwareUpgradeOptions } from "./device-hardware-upgrade.js";
import { installationRecordPath, writeInstallationRecords, type DeviceInstallationRecord } from "./installation-record.js";

export async function hardwareUpgradeFixture(roles: DeviceRole[] = ["developer", "intake"]) {
  const root = await mkdtemp(join(await realpath(homedir()), ".faultline-hardware-test-"));
  try {
  const paths = fixturePaths(root);
  const cryptoRoot = join(paths.user.data, "device", "platform-crypto");
  const software = new SoftwarePlatformCryptoProvider(cryptoRoot, undefined, { storagePlatform: "linux" });
  const oldKey = await software.createKey("device", "Synthetic old Device binding");
  const stats = { created: 0, deleted: [] as string[] };
  // These are real disposable software signatures with simulated hardware evidence, not a native acceptance probe.
  const cryptoFactory = async (): Promise<PlatformCryptoProvider> => {
    const provider = new SoftwarePlatformCryptoProvider(cryptoRoot, undefined, { storagePlatform: "linux" });
    return {
      probe: async () => ({ available: true, hardwareBacked: true, assuranceLevel: "hardware_bound", provider: "macos_secure_enclave", detail: "Synthetic hardware fixture" }),
      createKey: async (scope, label) => {
        const key = await provider.createKey(scope, label);
        stats.created++;
        return { ...key, keyId: `faultline-se-device-${key.keyId.slice(5).replaceAll("-", "")}`,
          assuranceLevel: "hardware_bound", assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true, attested: false } };
      },
      sign: async (keyId, challenge) => ({ ...await provider.sign(softwareKeyId(keyId), challenge), keyId }),
      deleteKey: async (keyId) => { stats.deleted.push(keyId); await provider.deleteKey(softwareKeyId(keyId)); },
      bindingCommitment: (challenge) => provider.bindingCommitment(challenge),
    };
  };
  const payloadRoot = join(root, "payload");
  const { trust, manifest } = await signedPayload(payloadRoot);
  const endpoints = roles.map((role) => ({
    endpointId: role === "developer" ? "dev_hardware_fixture" : "mon_hardware_fixture",
    role, owningUserId: process.geteuid?.(),
    identityPath: join(role === "developer" ? paths.user.data : paths.machine.data, role, "identity.json"),
    platformCryptoRoot: join(role === "developer" ? paths.user.data : paths.machine.data, role, "crypto"),
    serviceStatePath: join(role === "developer" ? paths.user.data : paths.machine.data, role, "service-state.json"),
    installRoot: join(role === "developer" ? paths.user.developerInstall : paths.machine.install, "releases", "0.2.0"),
  }));
  for (const endpoint of endpoints) {
    await cp(payloadRoot, endpoint.installRoot, { recursive: true });
    await mkdir(dirname(endpoint.identityPath), { recursive: true, mode: 0o700 });
    await writeFile(endpoint.identityPath, JSON.stringify({ version: 4, agent: { id: endpoint.endpointId } }), { mode: 0o600 });
  }
  const lifecycleEndpoint = endpoints.find((endpoint) => endpoint.role === "intake") ?? endpoints[0]!;
  const record: DeviceInstallationRecord = {
    schemaVersion: 1, deviceId: "dvc_hardware_fixture", organizationId: "org_hardware_fixture",
    installationOwnershipId: "install_hardware_fixture", releaseVersion: "0.2.0",
    brokerOrigin: "https://synthetic-hardware.invalid", bindingKeyId: oldKey.keyId,
    bindingPublicJwk: oldKey.publicJwk, assuranceEvidence: oldKey.assuranceEvidence, machineCommitment: "a".repeat(64),
    deviceCryptoRoot: cryptoRoot, statusPath: join(paths.user.data, "status.json"),
    statusSeed: { hostname: "synthetic-mac", friendlyName: "Synthetic Mac", platform: { os: "macos", architecture: process.arch, version: "fixture" }, assuranceLevel: "reduced", assuranceProvider: "macos_keychain" },
    paths, lifecycleExecutable: join(lifecycleEndpoint.installRoot, "bin", lifecycleEndpoint.role === "intake" ? "machine" : "user", "lifecycle-runner.js"),
    endpoints, worktrees: [], updatedAt: new Date().toISOString(),
  };
  await writeInstallationRecords(paths, record, roles.includes("intake") ? ["user", "machine"] : ["user"]);
  await new LocalStatusRepository(record.statusPath).write({
    schemaVersion: 1, deviceId: record.deviceId, ...record.statusSeed!, enrollmentState: "active",
    managerVersion: record.releaseVersion, updateState: "healthy", brokerOrigin: record.brokerOrigin,
    brokerConnection: "online", updatedAt: record.updatedAt,
    endpoints: endpoints.map((endpoint) => ({ role: endpoint.role, installed: true, lifecycleState: "active", healthState: "healthy", readinessState: "ready", installedVersion: record.releaseVersion, connectionState: "online", capabilitySummary: [] })),
  });
  const hub: {
    receipt?: DeviceHardwareUpgradeResponse;
    endpointState: DeviceHardwareUpgradeResponse["endpoints"][number]["state"];
    loseNextResponse: boolean;
    rejection?: DeviceHardwareUpgradeFailure["code"];
    submissions: DeviceHardwareUpgradeRequest[];
    statuses: DeviceHardwareUpgradeStatusRequest[];
  } = { endpointState: "pending", loseNextResponse: false, submissions: [], statuses: [] };
  const request = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.redirect).toBe("error");
    const body: unknown = JSON.parse(String(init?.body));
    if (new URL(String(url)).pathname.endsWith("/status")) {
      const status = DeviceHardwareUpgradeStatusRequestSchema.parse(body);
      hub.statuses.push(status);
      if (!hub.receipt) return Response.json({ code: "operation_not_found", error: "Synthetic missing operation" }, { status: 404 });
      expect(validSignature(hub.receipt.bindingKey.publicJwk, deviceHardwareUpgradeStatusProof(status), status.signature)).toBe(true);
    } else {
      const intent = DeviceHardwareUpgradeRequestSchema.parse(body);
      expect(validSignature(intent.expectedBindingKey.publicJwk, deviceHardwareUpgradeProof(intent), intent.oldKeySignature)).toBe(true);
      expect(validSignature(intent.newBindingKey.publicJwk, deviceHardwareUpgradeProof(intent), intent.newKeySignature)).toBe(true);
      hub.submissions.push(intent);
      if (hub.rejection) return Response.json({ code: hub.rejection, error: "Synthetic untrusted raw diagnostic must not reach the UI" }, { status: 409 });
      if (hub.receipt) {
        expect(intent.operationId).toBe(hub.receipt.operationId);
        expect(intent.newKeyId).toBe(hub.receipt.newKeyId);
        expect(intent.newBindingKey).toEqual(hub.receipt.bindingKey);
      } else {
        hub.receipt = {
          schemaVersion: 1, operationId: intent.operationId, organizationId: intent.organizationId,
          deviceId: intent.deviceId, acceptedAt: new Date().toISOString(), bindingKey: intent.newBindingKey, newKeyId: intent.newKeyId,
          endpointCommandIds: intent.endpointIds.map((endpointId) => ({ endpointId, commandId: `cmd_${endpointId}` })),
          endpoints: intent.endpointIds.map((endpointId) => ({ endpointId, commandId: `cmd_${endpointId}`, state: "pending", message: "Synthetic pending endpoint" })),
        };
      }
      if (hub.loseNextResponse) { hub.loseNextResponse = false; throw new Error("Synthetic response lost after Hub commit"); }
    }
    return Response.json({ ...hub.receipt!, endpoints: hub.receipt!.endpoints.map((endpoint) => ({ ...endpoint, state: hub.endpointState })) });
  });
  const recordPath = installationRecordPath(paths, "user");
  const machineRecordPath = installationRecordPath(paths, "machine");
  const executeStaged = vi.fn(async (staged: { planPath: string }) => executeDeviceHardwareUpgradePlan(staged.planPath, {
    trust, request, machineInstallationRecordPath: machineRecordPath, machineOwnerId: process.geteuid?.(), effectiveUserId: 0,
  }));
  const options: DeviceHardwareUpgradeOptions = { installationRecordPath: recordPath, payloadRoot, trust, request, cryptoFactory, executeStaged, acknowledgmentOwner: process.geteuid?.() };
  return { root, record, recordPath, machineRecordPath, payloadRoot, trust, manifest, options,
    cryptoFactory, provider: await cryptoFactory(), request, hub, stats, executeStaged,
    cleanup: () => rm(root, { recursive: true, force: true }) };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

function softwareKeyId(keyId: string): string {
  if (!keyId.startsWith("faultline-se-device-")) return keyId;
  const id = keyId.slice("faultline-se-device-".length);
  return `pkey_${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

function validSignature(key: JsonWebKey, proof: string, signature: string): boolean {
  return verify("sha256", Buffer.from(proof), createPublicKey({ key, format: "jwk" }), Buffer.from(signature, "base64url"));
}

function fixturePaths(root: string): FaultlinePlatformPaths {
  return {
    platform: "macos", supervision: { developerRegistrationRoot: join(root, "services/user"), intakeRegistrationRoot: join(root, "services/machine") },
    user: { root: join(root, "user"), config: join(root, "user/config"), data: join(root, "user/data"), logs: join(root, "user/logs"), runtime: join(root, "user/runtime"), developerInstall: join(root, "user/app"), worktrees: join(root, "user/worktrees") },
    machine: { install: join(root, "machine/app"), config: join(root, "machine/config"), data: join(root, "machine/data"), logs: join(root, "machine/logs"), runtime: join(root, "machine/runtime") },
  };
}

async function signedPayload(root: string) {
  const components: DeviceReleaseComponent[] = [];
  const definitions = [
    ["local-manager", "bin/faultline-manager.js", "user", []],
    ["lifecycle-runner-user", "bin/user/lifecycle-runner.js", "user", []],
    ["lifecycle-runner-machine", "bin/machine/lifecycle-runner.js", "machine", []],
    ["node-runtime-user", "runtime/user/node", "user", []],
    ["node-runtime-machine", "runtime/machine/node", "machine", []],
    ["developer-agent", "bin/developer-agent.js", "user", ["developer"]],
    ["developer-supervisor", "bin/developer-supervisor.js", "user", ["developer"]],
    ["intake-agent", "bin/intake-agent.js", "machine", ["intake"]],
    ["intake-supervisor", "bin/intake-supervisor.js", "machine", ["intake"]],
    ["native-platform-crypto-user", "native/user.fixture", "user", []],
    ["native-platform-crypto-machine", "native/machine.fixture", "machine", []],
  ] as const;
  for (const [name, relativePath, installScope, roles] of definitions) {
    const content = `Synthetic signed ${name}`;
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { mode: 0o600 });
    components.push({ name, relativePath, version: "0.2.0", size: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), installScope, roles: [...roles], executable: true });
  }
  const pair = generateKeyPairSync("ed25519");
  const unsigned = DeviceReleaseManifestSchema.parse({ schemaVersion: 1, releaseId: "drel_0.2.0", version: "0.2.0", builtAt: new Date().toISOString(), platform: "macos", architecture: process.arch,
    minimumBrokerContractVersion: CONTRACT_VERSION, maximumBrokerContractVersion: CONTRACT_VERSION, components, lifecycleRunnerVersion: "0.2.0",
    rollback: { compatibleFrom: ["0.2.0"], minimumRetainedVersion: "0.2.0" }, signingKeyId: "fixture", signature: "unsigned-placeholder-value-with-sufficient-length" });
  const manifest = { ...unsigned, signature: sign(null, Buffer.from(deviceReleaseManifestPayload(unsigned)), pair.privateKey).toString("base64url") };
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
  return { manifest, trust: { fixture: pair.publicKey.export({ type: "spki", format: "pem" }).toString() } };
}
