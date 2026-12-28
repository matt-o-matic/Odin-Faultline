import { posix, resolve, win32 } from "node:path";
import type {
  AgentObservedState,
  DeviceReleaseState,
} from "@faultline/contracts";

export interface DeviceUpdatePlan {
  schemaVersion: 1;
  kind: "device-update";
  operationId: string;
  installationRecordPath: string;
  stagedRoot: string;
  statePath: string;
  desiredVersion: string;
  previousVersion: string;
  allowDowngrade: boolean;
  rolloutRing: "canary" | "stable";
  updatePolicy: "drain" | "emergency";
  manifestSha256: string;
  createdAt: string;
}

export function validateDeviceUpdatePlan(input: unknown): DeviceUpdatePlan {
  if (!input || typeof input !== "object") throw new Error("Device update plan is invalid.");
  const plan = input as Partial<DeviceUpdatePlan>;
  if (plan.schemaVersion !== 1
    || plan.kind !== "device-update"
    || typeof plan.operationId !== "string"
    || !/^upd_[A-Za-z0-9._-]{8,200}$/.test(plan.operationId)
    || !absolute(plan.installationRecordPath)
    || !absolute(plan.stagedRoot)
    || !absolute(plan.statePath)
    || !version(plan.desiredVersion)
    || !version(plan.previousVersion)
    || typeof plan.allowDowngrade !== "boolean"
    || !["canary", "stable"].includes(String(plan.rolloutRing))
    || !["drain", "emergency"].includes(String(plan.updatePolicy))
    || typeof plan.manifestSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(plan.manifestSha256)
    || typeof plan.createdAt !== "string"
    || Number.isNaN(Date.parse(plan.createdAt))) {
    throw new Error("Device update plan is invalid.");
  }
  return plan as DeviceUpdatePlan;
}

export function compareDeviceVersions(left: string, right: string): number {
  const a = parsedVersion(left);
  const b = parsedVersion(right);
  if (!a || !b) return left.trim().localeCompare(right.trim(), undefined, {
    numeric: true,
    sensitivity: "base",
  });
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x.localeCompare(y);
  }
  return 0;
}

export function deviceVersionIncluded(
  versions: readonly string[],
  candidate: string,
): boolean {
  return versions.some((version) => compareDeviceVersions(version, candidate) === 0);
}

function parsedVersion(value: string): {
  numbers: number[];
  prerelease: string[];
} | undefined {
  const normalized = value.trim().replace(/^v/i, "").split("+", 1)[0]!;
  const [core, prerelease] = normalized.split("-", 2);
  const numbers = core!.split(".").map((part) =>
    /^\d+$/.test(part) ? Number(part) : undefined);
  if (numbers.some((part) => part === undefined)) return undefined;
  return {
    numbers: numbers as number[],
    prerelease: prerelease?.split(".") ?? [],
  };
}

export function releaseStatePath(statusPath: string): string {
  return `${resolve(statusPath)}.release.json`;
}

export function releaseStateSummary(
  state: DeviceReleaseState | undefined,
): {
  currentVersion: string;
  requestedVersion?: string;
  state: "idle" | "draining" | "downloading" | "verifying" | "installing" | "healthy" | "failed" | "rolled-back";
  detail?: string;
  lastCheckedAt: string;
} | undefined {
  if (!state) return undefined;
  const mapped = state.state === "current" ? "idle"
    : state.state === "pending" || state.state === "downloading" ? "downloading"
      : state.state === "staged" ? "installing"
        : state.state === "draining" ? "draining"
        : state.state === "installing" || state.state === "verifying" || state.state === "healthy"
          ? state.state
          : state.state === "rolling_back" || state.state === "rolled_back"
            ? "rolled-back"
            : "failed";
  return {
    currentVersion: state.currentVersion,
    requestedVersion: state.desiredVersion,
    state: mapped,
    detail: state.failureDetail ?? state.rollbackDetail,
    lastCheckedAt: state.completedAt ?? state.startedAt ?? state.requestedAt,
  };
}

export function releaseStateObservation(
  state: DeviceReleaseState | undefined,
): AgentObservedState["deviceUpdate"] {
  if (!state) return undefined;
  return {
    desiredVersion: state.desiredVersion,
    currentVersion: state.currentVersion,
    previousVersion: state.previousVersion,
    stagedVersion: state.stagedVersion,
    manifestSha256: state.manifestSha256,
    rolloutRing: state.rolloutRing,
    state: state.state,
    componentHealth: state.componentHealth,
    updateAttempts: state.updateAttempts,
    nextAttemptAt: state.nextAttemptAt,
    interventionRequired: state.interventionRequired,
    requestedAt: state.requestedAt,
    startedAt: state.startedAt,
    completedAt: state.completedAt,
    failureDetail: state.failureDetail,
    rollbackDetail: state.rollbackDetail,
  };
}

function absolute(value: unknown): value is string {
  return typeof value === "string"
    && (posix.isAbsolute(value) || win32.isAbsolute(value));
}

function version(value: unknown): value is string {
  return typeof value === "string"
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value);
}
