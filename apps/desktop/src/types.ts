import { z } from "zod";
import type {
  DeviceHardwareUpgradeProgress,
  LocalDeviceStatusProjection,
  LocalDiagnosticResult,
} from "@faultline/contracts";
import type { LocalLogExcerpt } from "@faultline/local-manager";
import type {
  LocalMaintenanceResult,
  LocalNotificationEvent,
  LocalRemovalRequest,
  LocalRepairRequest,
} from "@faultline/local-manager";
import type {
  PrivilegeNarrationEvent,
} from "./privilege-narration.js";

export const DesktopLogComponentSchema = z.enum([
  "manager",
  "developer",
  "intake",
  "updater",
  "installer",
]);
export type DesktopLogComponent = z.infer<typeof DesktopLogComponentSchema>;

export const DesktopEnrollmentStartSchema = z.object({
  pairingKey: z.string()
    .trim()
    .regex(/^flk_[A-Za-z0-9_-]{32,240}$/, "Pairing key format is invalid."),
  friendlyName: z.string().trim().min(1).max(120).optional(),
  reducedAssuranceAcknowledged: z.boolean(),
}).strict();
export type DesktopEnrollmentStart = z.infer<typeof DesktopEnrollmentStartSchema>;

export type DesktopEnrollmentState =
  | {
      available: false;
      phase: "unavailable" | "invalid";
      detail: string;
    }
  | {
      available: true;
      phase: "ready" | "resumable" | "expired" | "add-role";
      cancellable: boolean;
      installedRoles?: Array<"developer" | "intake">;
      release: {
        version: string;
        platform: "windows" | "macos" | "linux";
        architecture: "x64" | "arm64";
      };
      capability: {
        available: boolean;
        assuranceLevel: "hardware_bound" | "reduced";
        provider: string;
        hardwareBacked: boolean;
        detail: string;
      };
    };

export interface DesktopEnrollmentResult {
  phase: string;
  deviceId?: string;
  roles: Array<"developer" | "intake">;
  message: string;
}

export type DesktopStatus =
  | {
      installed: true;
      appVersion: string;
      status: LocalDeviceStatusProjection;
      actions: DesktopMaintenanceActions;
    }
  | {
      installed: false;
      appVersion: string;
      hostname: string;
      platform: NodeJS.Platform;
      hubOrigin: string;
    };

export interface DesktopMaintenanceActions {
  enabled: boolean;
  repairRoles: Array<"developer" | "intake">;
  addRoles: Array<"developer" | "intake">;
  removableRoles: Array<"developer" | "intake">;
  canRemoveDevice: boolean;
  canReconcileUpdate: boolean;
  canUpgradeHardware?: boolean;
  unavailableDetail?: string;
}

export interface DesktopSupportBundleResult {
  bundleId: string;
  createdAt: string;
  file: string;
  size: number;
  sha256: string;
}

export interface DesktopManagerApi {
  platform: NodeJS.Platform;
  versions: {
    chrome: string;
    electron: string;
  };
  status(): Promise<DesktopStatus>;
  logs(component?: DesktopLogComponent): Promise<LocalLogExcerpt[]>;
  doctor(): Promise<LocalDiagnosticResult[]>;
  notifications(): Promise<LocalNotificationEvent[]>;
  createSupportBundle(): Promise<DesktopSupportBundleResult>;
  enrollment(): Promise<DesktopEnrollmentState>;
  startEnrollment(input: DesktopEnrollmentStart): Promise<DesktopEnrollmentResult>;
  resumeEnrollment(): Promise<DesktopEnrollmentResult>;
  cancelEnrollment(): Promise<DesktopEnrollmentResult>;
  repair(input: LocalRepairRequest): Promise<LocalMaintenanceResult>;
  reconcileUpdate(): Promise<LocalMaintenanceResult>;
  remove(input: LocalRemovalRequest): Promise<LocalMaintenanceResult>;
  hardwareUpgrade(): Promise<DeviceHardwareUpgradeProgress>;
  hardwareUpgradeStatus(): Promise<DeviceHardwareUpgradeProgress | undefined>;
  openHub(): Promise<void>;
  onPrivilegeNarration(
    listener: (event: PrivilegeNarrationEvent) => void,
  ): () => void;
  acknowledgePrivilegeNarration(id: string, approved: boolean): void;
}

declare global {
  interface Window {
    faultlineDesktop: DesktopManagerApi;
  }
}
