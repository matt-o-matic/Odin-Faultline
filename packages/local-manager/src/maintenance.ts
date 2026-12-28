import {
  DeviceRoleSchema,
  LocalDeviceStatusProjectionSchema,
  redactCredentials,
  type DeviceHardwareUpgradeProgress,
  type DeviceRole,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import { z } from "zod";
import type { LocalStatusRepository } from "./status-repository.js";

export const LocalRepairRequestSchema = z.object({
  roles: z.array(DeviceRoleSchema).min(1).max(2).optional(),
}).strict();
export type LocalRepairRequest = z.infer<typeof LocalRepairRequestSchema>;

export const LocalRemovalRequestSchema = z.object({
  endpointRole: DeviceRoleSchema.optional(),
  removeWorktrees: z.boolean().default(false),
  removeMetadata: z.boolean().default(true),
  allowOffline: z.boolean().default(false),
}).strict();
export type LocalRemovalRequest = z.infer<typeof LocalRemovalRequestSchema>;

export interface LocalRepairResult {
  operationId: string;
  roles: DeviceRole[];
  resumed: boolean;
}

export interface LocalRemovalResult {
  brokerNotified: boolean;
  localCleanupStarted: boolean;
  detail: string;
}

export interface LocalMaintenanceExecutor {
  hardwareUpgrade?(): Promise<DeviceHardwareUpgradeProgress>;
  hardwareUpgradeStatus?(): Promise<DeviceHardwareUpgradeProgress | undefined>;
  repair(roles?: readonly DeviceRole[]): Promise<LocalRepairResult>;
  reconcileUpdate(): Promise<void>;
  remove(input: LocalRemovalRequest): Promise<LocalRemovalResult>;
}

export type LocalMaintenanceResult =
  | {
      operation: "repair";
      message: string;
      status: LocalDeviceStatusProjection;
      repair: LocalRepairResult;
    }
  | {
      operation: "update";
      message: string;
      status: LocalDeviceStatusProjection;
    }
  | {
      operation: "remove";
      message: string;
      removal: LocalRemovalResult;
    };

export class LocalMaintenanceController {
  private activeOperation?: "repair" | "update" | "remove" | "hardware upgrade";

  constructor(
    private readonly statusRepository: LocalStatusRepository,
    private readonly executor: LocalMaintenanceExecutor,
  ) {}

  get supportsHardwareUpgrade(): boolean {
    return Boolean(this.executor.hardwareUpgrade && this.executor.hardwareUpgradeStatus);
  }

  async hardwareUpgrade(): Promise<DeviceHardwareUpgradeProgress> {
    return this.exclusive("hardware upgrade", async () => {
      const status = await this.installedStatus();
      if (status.platform.os !== "macos" || !this.supportsHardwareUpgrade) {
        throw new Error("Hardware protection requires a supported macOS Device package.");
      }
      return this.executor.hardwareUpgrade!();
    });
  }

  async hardwareUpgradeStatus(): Promise<DeviceHardwareUpgradeProgress | undefined> {
    const status = await this.installedStatus();
    if (status.platform.os !== "macos" || !this.supportsHardwareUpgrade) return undefined;
    return this.executor.hardwareUpgradeStatus!();
  }

  async repair(input: LocalRepairRequest): Promise<LocalMaintenanceResult> {
    return this.exclusive("repair", async () => {
      const status = await this.installedStatus();
      const parsed = LocalRepairRequestSchema.parse(input);
      const installed = new Set(
        status.endpoints
          .filter((endpoint) => endpoint.installed)
          .map((endpoint) => endpoint.role),
      );
      const roles = parsed.roles ?? [...installed];
      if (!roles.length || roles.some((role) => !installed.has(role))) {
        throw new Error("Repair selected an endpoint that is not installed.");
      }
      const repair = await this.executor.repair(roles);
      const next = await this.installedStatus();
      return {
        operation: "repair",
        message: `Repair ${repair.operationId} restored and verified ${
          repair.roles.join(" and ")
        }${repair.resumed ? " after resuming interrupted work" : ""}.`,
        status: next,
        repair,
      };
    });
  }

  async reconcileUpdate(): Promise<LocalMaintenanceResult> {
    return this.exclusive("update", async () => {
      const before = await this.installedStatus();
      await this.executor.reconcileUpdate();
      const status = await this.installedStatus();
      const pending = status.desiredVersion
        && status.desiredVersion !== status.managerVersion;
      return {
        operation: "update",
        message: pending
          ? `Faultline is reconciling broker-selected release ${
              status.desiredVersion
            }; arbitrary local artifacts are not accepted.`
          : before.updateState === "failed"
            ? "No replacement release is authorized; the last update failure remains visible."
            : `Faultline ${status.managerVersion} is the broker-selected release.`,
        status,
      };
    });
  }

  async remove(input: LocalRemovalRequest): Promise<LocalMaintenanceResult> {
    return this.exclusive("remove", async () => {
      const status = await this.installedStatus();
      const parsed = LocalRemovalRequestSchema.parse(input);
      if (parsed.endpointRole
        && !status.endpoints.some((endpoint) =>
          endpoint.installed && endpoint.role === parsed.endpointRole)) {
        throw new Error("Removal selected an endpoint that is not installed.");
      }
      const removal = await this.executor.remove(parsed);
      return {
        operation: "remove",
        message: removal.detail,
        removal,
      };
    });
  }

  private async installedStatus(): Promise<LocalDeviceStatusProjection> {
    const value = await this.statusRepository.read();
    if (!value || !value.deviceId || value.enrollmentState !== "active") {
      throw new Error(
        value?.enrollmentState === "identity_mismatch"
          ? "This Device identity no longer matches; re-enrollment is required."
          : "Faultline is not an active installed Device.",
      );
    }
    return LocalDeviceStatusProjectionSchema.parse(value);
  }

  private async exclusive<T>(
    operation: "repair" | "update" | "remove" | "hardware upgrade",
    action: () => Promise<T>,
  ): Promise<T> {
    if (this.activeOperation) {
      throw new Error(
        `Local ${this.activeOperation} is already running; wait for it to finish.`,
      );
    }
    this.activeOperation = operation;
    try {
      return await action();
    } catch (error) {
      throw new Error(safeFailure(error, `Local ${operation} failed.`));
    } finally {
      this.activeOperation = undefined;
    }
  }
}

function safeFailure(error: unknown, fallback: string): string {
  return redactCredentials(
    error instanceof Error ? error.message : fallback,
  ).replace(/\s+/g, " ").trim().slice(0, 2_000);
}
