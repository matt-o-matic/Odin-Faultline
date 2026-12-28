import {
  DeviceLifecycleDetailSchema,
  EnrollmentTransactionListSchema,
  EnrollmentTransactionSummarySchema,
  PublicEnrollmentTransactionSchema,
  type DeviceLifecycleDetail,
  type EnrollmentTransactionList,
  type EnrollmentTransactionRecord,
  type EnrollmentTransactionSummary,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { pairingSummary } from "./store-device-helpers.js";

export class DeviceViewStore {
  constructor(private readonly context: StoreContext) {}

  async listEnrollmentTransactions(
    organizationId: string,
  ): Promise<EnrollmentTransactionList> {
    const data = await this.context.read({
      organizationId,
      collections: ["enrollmentTransactions"],
    });
    return EnrollmentTransactionListSchema.parse({
      items: data.enrollmentTransactions
        .filter((transaction) =>
          transaction.organizationId === organizationId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .slice(0, 200)
        .map(enrollmentSummary),
    });
  }

  async getDeviceLifecycle(
    organizationId: string,
    deviceId: string,
  ): Promise<DeviceLifecycleDetail | undefined> {
    const data = await this.context.read({
      organizationId,
      collections: [
        "devices",
        "deviceEndpoints",
        "enrollmentTransactions",
        "pairingKeys",
        "decommissionRequests",
        "deviceReleaseStates",
        "audits",
      ],
    });
    const device = data.devices.find((candidate) =>
      candidate.organizationId === organizationId
      && candidate.deviceId === deviceId);
    if (!device) return undefined;
    const endpoints = data.deviceEndpoints.filter((endpoint) =>
      endpoint.organizationId === organizationId
      && endpoint.deviceId === deviceId);
    const enrollments = data.enrollmentTransactions
      .filter((transaction) =>
        transaction.organizationId === organizationId
        && belongsToDevice(transaction, deviceId, device.machineCommitment))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, 100);
    const pairingIds = new Set(enrollments.map((transaction) =>
      transaction.pairingKeyId));
    const pairingKeys = data.pairingKeys
      .filter((key) =>
        key.organizationId === organizationId
        && (key.existingDeviceId === deviceId
          || pairingIds.has(key.pairingKeyId)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, 100);
    const decommissions = data.decommissionRequests
      .filter((request) =>
        request.organizationId === organizationId
        && request.deviceId === deviceId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, 100);
    const relatedTargets = new Set([
      deviceId,
      ...endpoints.map((endpoint) => endpoint.endpointId),
      ...pairingKeys.map((key) => key.pairingKeyId),
      ...enrollments.map((transaction) =>
        transaction.enrollmentTransactionId),
      ...decommissions.map((request) => request.decommissionRequestId),
    ]);
    return DeviceLifecycleDetailSchema.parse({
      deviceId,
      pairingKeys: pairingKeys.map(pairingSummary),
      enrollments: enrollments.map(enrollmentSummary),
      releaseState: data.deviceReleaseStates.find((release) =>
        release.organizationId === organizationId
        && release.deviceId === deviceId),
      decommissions,
      audits: data.audits
        .filter((audit) =>
          audit.organizationId === organizationId
          && relatedTargets.has(audit.targetId))
        .sort((left, right) => right.at.localeCompare(left.at))
        .slice(0, 100),
    });
  }
}

function belongsToDevice(
  transaction: EnrollmentTransactionRecord,
  deviceId: string,
  machineCommitment: string | undefined,
): boolean {
  return transaction.existingDeviceId === deviceId
    || transaction.completedDeviceId === deviceId
    || Boolean(
      transaction.state === "completed"
      && machineCommitment
      && transaction.machineCommitment === machineCommitment,
    );
}

function enrollmentSummary(
  transaction: EnrollmentTransactionRecord,
): EnrollmentTransactionSummary {
  return EnrollmentTransactionSummarySchema.parse({
    ...PublicEnrollmentTransactionSchema.parse(transaction),
    createdAt: transaction.createdAt,
    existingDeviceId: transaction.existingDeviceId,
    completedDeviceId: transaction.completedDeviceId,
    hostname: transaction.hostname,
    proposedFriendlyName: transaction.proposedFriendlyName,
    platform: transaction.platform,
    installerVersion: transaction.installerVersion,
    assuranceLevel: transaction.assuranceLevel,
    assuranceProvider: transaction.assuranceEvidence.provider,
  });
}
