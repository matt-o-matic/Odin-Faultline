import { lstat, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  canonicalJson, DeviceHardwareUpgradeRequestSchema, DeviceHardwareUpgradeStatusRequestSchema,
  deviceHardwareUpgradeProof, deviceHardwareUpgradeStatusProof,
  type DeviceHardwareUpgradeRequest, type DeviceHardwareUpgradeStatusRequest,
  type DeviceReleaseManifest,
} from "@faultline/contracts";
import { validateInstallationRecord, type DeviceInstallationRecord } from "./installation-record.js";
import { DeviceReleaseVerifier, sha256File, type ReleaseTrustValue } from "./release-verifier.js";
import { installedLifecycleRuntime } from "./device-update-files.js";
import {
  adoptHardwareRecord, assertHardwareMachinePath, hardwareInstallationDigest, hardwareUpgradeAcknowledgmentPath, hardwareUpgradeOperationRoot,
  publicBindingKey, readBoundedHardwareJson, sameBinding, writeHardwareJson,
} from "./device-hardware-upgrade-state.js";
import { assertHardwareReceipt, postHardwareUpgrade, verifyHardwareSignature } from "./device-hardware-upgrade-protocol.js";

export interface DeviceHardwareRecordPlan {
  schemaVersion: 1;
  kind: "device-hardware-upgrade";
  operationId: string;
  installationRecordPath: string;
  installationSha256: string;
  releaseVersion: string;
  upgradeRequest: DeviceHardwareUpgradeRequest;
  statusRequest: DeviceHardwareUpgradeStatusRequest;
  signature: string;
}

export function hardwareRecordPlanProof(plan: Omit<DeviceHardwareRecordPlan, "signature">): string {
  return `faultline:hardware-installation-record:v1\n${canonicalJson(plan)}`;
}

export async function executeDeviceHardwareUpgradePlan(planPath: string, options: {
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  request?: typeof fetch;
  machineInstallationRecordPath?: string;
  effectiveUserId?: number;
  machineOwnerId?: number;
  writeRecord?: typeof adoptHardwareRecord;
}): Promise<void> {
  if ((options.effectiveUserId ?? process.geteuid?.()) !== 0) {
    throw new Error("Updating the machine hardware record requires administrator authorization.");
  }
  const machineOwner = options.machineOwnerId ?? 0;
  const recordPath = resolve(options.machineInstallationRecordPath ?? "/Library/Application Support/Faultline/config/installation.json");
  await assertHardwareMachinePath(recordPath, machineOwner);
  const record = validateInstallationRecord(await readBoundedHardwareJson(recordPath, machineOwner));
  if (record.paths.platform !== "macos" || recordPath !== resolve(record.paths.machine.config, "installation.json")
    || !record.bindingPublicJwk || !record.installationOwnershipId || !record.statusSeed) {
    throw new Error("The trusted machine installation record is incomplete.");
  }
  const user = await lstat(record.paths.user.root);
  if (!user.isDirectory() || user.isSymbolicLink() || user.uid <= 0) throw new Error("The Device owning-user directory is invalid.");
  const plan = await readBoundedHardwareJson(planPath, user.uid, false, true) as DeviceHardwareRecordPlan;
  if (plan.schemaVersion !== 1 || plan.kind !== "device-hardware-upgrade"
    || plan.installationRecordPath !== recordPath || plan.installationSha256 !== hardwareInstallationDigest(record)
    || plan.releaseVersion !== record.releaseVersion || typeof plan.signature !== "string"
    || Object.keys(plan).some((key) => !["schemaVersion", "kind", "operationId", "installationRecordPath", "installationSha256",
      "releaseVersion", "upgradeRequest", "statusRequest", "signature"].includes(key))) {
    throw new Error("The hardware record plan does not match this installation.");
  }
  const operationRoot = hardwareUpgradeOperationRoot(record, plan.operationId);
  if (resolve(planPath) !== resolve(operationRoot, "device-hardware-upgrade.json.running")) {
    throw new Error("The hardware record plan is outside its exact operation directory.");
  }
  const request = DeviceHardwareUpgradeRequestSchema.parse(plan.upgradeRequest);
  const status = DeviceHardwareUpgradeStatusRequestSchema.parse(plan.statusRequest);
  const currentBinding = publicBindingKey(record.bindingPublicJwk);
  if (request.operationId !== plan.operationId || request.deviceId !== record.deviceId || request.organizationId !== record.organizationId
    || !/^faultline-se-device-[a-f0-9]{32}$/.test(request.newKeyId)
    || canonicalJson(request.endpointIds) !== canonicalJson(record.endpoints.map((endpoint) => endpoint.endpointId).sort())
    || (!sameBinding(currentBinding, request.expectedBindingKey) && !sameBinding(currentBinding, request.newBindingKey))
    || status.operationId !== request.operationId || status.deviceId !== request.deviceId || status.organizationId !== request.organizationId) {
    throw new Error("The hardware record plan changes an unapproved Device identity or endpoint.");
  }
  const { signature, ...unsigned } = plan;
  const { oldKeySignature, newKeySignature, ...intent } = request;
  const { signature: statusSignature, ...statusIntent } = status;
  if (!verifyHardwareSignature(request.expectedBindingKey, deviceHardwareUpgradeProof(intent), oldKeySignature)
    || !verifyHardwareSignature(request.newBindingKey, deviceHardwareUpgradeProof(intent), newKeySignature)
    || !verifyHardwareSignature(request.newBindingKey, hardwareRecordPlanProof(unsigned), signature)
    || !verifyHardwareSignature(request.newBindingKey, deviceHardwareUpgradeStatusProof(statusIntent), statusSignature)) {
    throw new Error("The hardware record authorization did not prove Device key ownership.");
  }
  if (process.arch !== "arm64" && process.arch !== "x64") throw new Error("Unsupported Mac architecture.");
  const intake = record.endpoints.find((endpoint) => endpoint.role === "intake");
  if (!intake) throw new Error("The Device has no machine installation to update.");
  const manifest = new DeviceReleaseVerifier(options.trust, { platform: "macos", architecture: process.arch })
    .verifyManifest(await readBoundedHardwareJson(resolve(intake.installRoot, "manifest.json"), machineOwner));
  await verifiedHardwareInvocation(record, manifest, machineOwner);
  const receipt = await postHardwareUpgrade(record, status, true, options.request);
  assertHardwareReceipt(record, { operationId: plan.operationId, newKeyId: request.newKeyId, newBindingKey: request.newBindingKey }, receipt);
  await (options.writeRecord ?? adoptHardwareRecord)(record, { newKeyId: request.newKeyId, newBindingKey: request.newBindingKey }, "machine");
  const acknowledgmentPath = hardwareUpgradeAcknowledgmentPath(record, plan.operationId);
  await assertHardwareMachinePath(record.paths.machine.config, machineOwner);
  await mkdir(dirname(acknowledgmentPath), { recursive: true, mode: 0o755 });
  await assertHardwareMachinePath(dirname(acknowledgmentPath), machineOwner);
  await writeHardwareJson(acknowledgmentPath, {
    operationId: plan.operationId, installationSha256: plan.installationSha256,
    newKeyId: request.newKeyId,
  }, 0o644);
}

export async function verifiedHardwareInvocation(record: DeviceInstallationRecord, manifest: DeviceReleaseManifest, machineOwner = 0): Promise<{
  lifecycleExecutable: string; runtimeExecutable: string;
}> {
  const runtimeExecutable = installedLifecycleRuntime(record);
  const endpoint = record.endpoints.find((candidate) => candidate.role === "intake");
  if (!endpoint || manifest.version !== record.releaseVersion) throw new Error("The hardware helper release does not match this installation.");
  await assertHardwareMachinePath(record.paths.machine.install, machineOwner);
  if (!resolve(endpoint.installRoot).startsWith(`${resolve(record.paths.machine.install)}/releases/`)) {
    throw new Error("The privileged hardware helper is outside the installed machine release directory.");
  }
  for (const [path, name] of [[record.lifecycleExecutable, "lifecycle-runner-machine"], [runtimeExecutable, "node-runtime-machine"]] as const) {
    await assertHardwareMachinePath(path, machineOwner);
    const component = manifest.components.find((candidate) => candidate.name === name);
    const metadata = await lstat(path);
    if (!component || !metadata.isFile() || metadata.isSymbolicLink()
      || resolve(endpoint.installRoot, component.relativePath) !== resolve(path)
      || await sha256File(path) !== component.sha256) {
      throw new Error("The installed privileged hardware helper does not match the signed Device release.");
    }
  }
  return { lifecycleExecutable: record.lifecycleExecutable, runtimeExecutable };
}
