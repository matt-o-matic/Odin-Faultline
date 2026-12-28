import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DeviceReleaseStateRepository,
  DeviceRepairStateRepository,
} from "@faultline/device-lifecycle";
import type {
  LocalSupportLifecycleEvidence,
  LocalSupportLifecycleEvidenceSource,
  LocalSupportRepairEvidence,
} from "@faultline/local-manager";
import {
  assertPathContained,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";

const maximumRepairDirectories = 500;

export class DesktopLifecycleSupportEvidence
implements LocalSupportLifecycleEvidenceSource {
  constructor(
    private readonly paths: FaultlinePlatformPaths,
    private readonly statusPath: string,
  ) {}

  async collect(): Promise<LocalSupportLifecycleEvidence> {
    const unavailableScopes: string[] = [];
    const [update, userRepairs, machineRepairs] = await Promise.all([
      this.updateEvidence().catch(() => {
        unavailableScopes.push("update-history");
        return undefined;
      }),
      this.repairEvidence("user", this.paths.user.data).catch(() => {
        unavailableScopes.push("user-repair-history");
        return [];
      }),
      this.repairEvidence("machine", this.paths.machine.data).catch(() => {
        unavailableScopes.push("machine-repair-history");
        return [];
      }),
    ]);
    const repairs = [...userRepairs, ...machineRepairs]
      .sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, 20);
    return {
      ...(update ? { update } : {}),
      repairs,
      unavailableScopes,
    };
  }

  private async updateEvidence() {
    const state = await new DeviceReleaseStateRepository(
      `${resolve(this.statusPath)}.release.json`,
    ).read();
    return state
      ? {
          desiredVersion: state.desiredVersion,
          currentVersion: state.currentVersion,
          previousVersion: state.previousVersion,
          state: state.state,
          requestedAt: state.requestedAt,
          startedAt: state.startedAt,
          completedAt: state.completedAt,
          failureDetail: state.failureDetail,
          rollbackDetail: state.rollbackDetail,
        }
      : undefined;
  }

  private async repairEvidence(
    scope: "user" | "machine",
    dataRoot: string,
  ): Promise<LocalSupportRepairEvidence[]> {
    const root = assertPathContained(
      resolve(dataRoot, "lifecycle", "repairs"),
      dataRoot,
    );
    const entries = await readdir(root, { withFileTypes: true })
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      });
    const directories = entries.filter((entry) =>
      entry.isDirectory()
      && /^rep_[A-Za-z0-9._-]{8,200}$/.test(entry.name));
    if (directories.length > maximumRepairDirectories) {
      throw new Error(`${scope} repair history exceeded its scan limit.`);
    }
    const states = await Promise.all(directories.map(async (entry) => {
      const path = assertPathContained(
        resolve(root, entry.name, "repair-state.json"),
        root,
      );
      return new DeviceRepairStateRepository(path).read();
    }));
    return states.flatMap((state) =>
      state
        ? [{
            operationId: state.operationId,
            releaseVersion: state.releaseVersion,
            roles: [...state.roles],
            state: state.state,
            attempt: state.attempt,
            startedAt: state.startedAt,
            updatedAt: state.updatedAt,
            detail: state.detail,
          }]
        : []);
  }
}
