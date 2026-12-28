import type { DeviceRole } from "@faultline/contracts";
import {
  stageEmergencyCleanup,
  type StagedEmergencyCleanup,
} from "./emergency-cleanup-stager.js";
import {
  readInstallationRecord,
} from "./installation-record.js";
import { requestDeviceSelfDecommission } from "./self-decommission.js";

export interface EmergencyRemovalInput {
  endpointRole?: DeviceRole;
  removeWorktrees: boolean;
  removeMetadata: boolean;
  allowOffline: boolean;
}

export interface EmergencyRemovalResult {
  brokerNotified: boolean;
  localCleanupStarted: boolean;
  detail: string;
}

export interface EmergencyRemovalOptions {
  notify?: typeof requestDeviceSelfDecommission;
  stage?: typeof stageEmergencyCleanup;
  launch(staged: StagedEmergencyCleanup): Promise<void>;
}

export async function executeEmergencyRemoval(
  installationRecordPath: string,
  input: EmergencyRemovalInput,
  options: EmergencyRemovalOptions,
): Promise<EmergencyRemovalResult> {
  const record = await readInstallationRecord(installationRecordPath);
  const notify = options.notify ?? requestDeviceSelfDecommission;
  try {
    const request = await notify(record, {
      endpointRole: input.endpointRole,
      removeWorktrees: input.removeWorktrees,
      removeMetadata: input.removeMetadata,
    });
    return {
      brokerNotified: true,
      localCleanupStarted: false,
      detail: `The Hub accepted removal request ${
        request.decommissionRequestId
      }. The installed endpoint will revoke access and start cleanup.`,
    };
  } catch (error) {
    if (!input.allowOffline) {
      throw new Error(
        `The Hub could not authorize removal. Nothing was removed locally. ${
          safeReason(error)
        } Confirm offline removal to continue and leave a stale Hub entry.`,
      );
    }
  }
  const stage = options.stage ?? stageEmergencyCleanup;
  const staged = await stage(installationRecordPath, {
    endpointRole: input.endpointRole,
    removeWorktrees: input.removeWorktrees,
    removeMetadata: input.removeMetadata,
  });
  await options.launch(staged);
  return {
    brokerNotified: false,
    localCleanupStarted: true,
    detail: "Local cleanup started without Hub revocation. A tenant administrator must force-remove the stale Hub entry.",
  };
}

function safeReason(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : "The Hub is unavailable.";
  return message.replace(/\s+/g, " ").trim().slice(0, 500);
}
