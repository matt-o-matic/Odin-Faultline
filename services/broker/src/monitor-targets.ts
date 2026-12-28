import type {
  AgentInventory,
  MonitorSourceDefinition,
} from "@faultline/contracts";

export interface MonitorTarget {
  id: string;
  displayName: string;
  kind: "fabric" | "local";
  status: "online" | "offline" | "pending";
  detail: string;
  platform?: AgentInventory["platform"];
  supportedAdapterIds: Array<MonitorSourceDefinition["adapterId"]>;
  desiredRevisionId: string;
  appliedRevisionId?: string;
  rejectedRevisionId?: string;
  rejectionReason?: string;
  observedAt?: string;
  sourceHealth: Array<{
    id: string;
    status: "online" | "idle" | "offline" | "disabled" | "paused";
    detail: string;
    lastActivityAt?: string;
    lastPolledAt?: string;
    lastSuccessfulPollAt?: string;
    nextPollAt?: string;
    lastPollResultCount?: number;
    lastPollNewEventCount?: number;
  }>;
}

const sourceAdapterIds = new Set<MonitorSourceDefinition["adapterId"]>([
  "pm2",
  "flat-file",
  "app-insights",
  "systemd-journal",
  "windows-event-log",
  "macos-unified-log",
  "container",
]);

export function supportedSourceAdapterIds(
  capabilityIds: string[],
): Array<MonitorSourceDefinition["adapterId"]> {
  return capabilityIds.flatMap((capabilityId) => {
    if (!capabilityId.startsWith("monitor.source.")) return [];
    const adapterId = capabilityId.slice(
      "monitor.source.".length,
    ) as MonitorSourceDefinition["adapterId"];
    return sourceAdapterIds.has(adapterId) ? [adapterId] : [];
  });
}

export function publicCapabilityIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((capability) => {
    if (typeof capability !== "object" || capability === null) return [];
    const id = "id" in capability ? capability.id : undefined;
    return typeof id === "string" ? [id] : [];
  });
}

export function publicPlatform(
  value: unknown,
): AgentInventory["platform"] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const platform = value as Record<string, unknown>;
  if (
    (platform.os !== "windows"
      && platform.os !== "linux"
      && platform.os !== "macos")
    || (platform.architecture !== "x64"
      && platform.architecture !== "arm64")
    || typeof platform.version !== "string"
  ) {
    return undefined;
  }
  return {
    os: platform.os,
    architecture: platform.architecture,
    version: platform.version,
  };
}

export function publicSourceHealth(
  value: unknown,
): MonitorTarget["sourceHealth"] {
  if (!Array.isArray(value)) return [];
  const statuses = new Set([
    "online",
    "idle",
    "offline",
    "disabled",
    "paused",
  ]);
  return value.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const source = entry as Record<string, unknown>;
    if (
      typeof source.id !== "string"
      || typeof source.status !== "string"
      || !statuses.has(source.status)
      || typeof source.detail !== "string"
    ) {
      return [];
    }
    return [{
      id: source.id,
      status: source.status as MonitorTarget["sourceHealth"][number]["status"],
      detail: source.detail,
      ...(typeof source.lastActivityAt === "string"
        ? { lastActivityAt: source.lastActivityAt }
        : {}),
      ...(typeof source.lastPolledAt === "string"
        ? { lastPolledAt: source.lastPolledAt }
        : {}),
      ...(typeof source.lastSuccessfulPollAt === "string"
        ? { lastSuccessfulPollAt: source.lastSuccessfulPollAt }
        : {}),
      ...(typeof source.nextPollAt === "string"
        ? { nextPollAt: source.nextPollAt }
        : {}),
      ...(Number.isInteger(source.lastPollResultCount)
        && Number(source.lastPollResultCount) >= 0
        ? { lastPollResultCount: Number(source.lastPollResultCount) }
        : {}),
      ...(Number.isInteger(source.lastPollNewEventCount)
        && Number(source.lastPollNewEventCount) >= 0
        ? { lastPollNewEventCount: Number(source.lastPollNewEventCount) }
        : {}),
    }];
  });
}
