import type { DeviceRole } from "@faultline/contracts";

export interface PrivilegeNarration {
  presentation: "persistent" | "confirmation";
  title: string;
  reason: string;
  affectedServices: string[];
  preserved: string;
  waiting: string;
}

export interface PrivilegeNarrationEvent {
  id: string;
  narration?: PrivilegeNarration;
}

export type PrivilegeNarrator = (
  narration?: PrivilegeNarration,
) => Promise<void>;

export async function withPrivilegeNarration<T>(
  narrator: PrivilegeNarrator,
  narration: PrivilegeNarration,
  action: () => Promise<T>,
): Promise<T> {
  try {
    await narrator(narration);
    return await action();
  } finally {
    await narrator(undefined);
  }
}

export function enrollmentPrivilegeNarration(
  action: "complete-machine" | "cancel-machine",
  presentation: PrivilegeNarration["presentation"] = "persistent",
): PrivilegeNarration {
  return action === "complete-machine"
    ? {
        presentation,
        title: "Administrator permission required",
        reason:
          "Faultline is requesting elevated permission to install or repair the machine-level Intake service.",
        affectedServices: ["Intake service"],
        preserved:
          "Your Device identity, Developer service, configuration, and repository checkouts will remain intact.",
        waiting:
          "Installation is paused until you approve or cancel the macOS authorization request.",
      }
    : {
        presentation,
        title: "Administrator permission required",
        reason:
          "Faultline is requesting elevated permission to remove staged machine-level Intake components from the cancelled setup.",
        affectedServices: ["Staged Intake service"],
        preserved:
          "Existing enrolled services, configuration, and repository checkouts will remain intact.",
        waiting:
          "Cancellation is paused until you approve or cancel the macOS authorization request.",
      };
}

export function repairPrivilegeNarration(
  roles: readonly DeviceRole[],
  presentation: PrivilegeNarration["presentation"] = "persistent",
): PrivilegeNarration {
  return {
    presentation,
    title: "Administrator permission required",
    reason:
      "Faultline is requesting elevated permission to verify and restore the selected signed services.",
    affectedServices: serviceLabels(roles),
    preserved:
      "Your Device identity, enrollment, configuration, and repository checkouts will remain intact.",
    waiting:
      "Repair is paused until you approve or cancel the operating-system authorization request.",
  };
}

export function removalPrivilegeNarration(
  roles: readonly DeviceRole[],
  presentation: PrivilegeNarration["presentation"] = "persistent",
): PrivilegeNarration {
  return {
    presentation,
    title: "Administrator permission required",
    reason:
      "Faultline is requesting elevated permission to stop and remove the selected Faultline services.",
    affectedServices: serviceLabels(roles),
    preserved:
      "Options selected in the removal form control Faultline metadata and worktree cleanup. Main repository checkouts are never removed.",
    waiting:
      "Removal is paused until you approve or cancel the operating-system authorization request.",
  };
}

export function hardwareUpgradePrivilegeNarration(): PrivilegeNarration {
  return {
    presentation: "persistent",
    title: "Administrator permission required",
    reason: "The next action creates exactly 1 macOS administrator prompt, solely to save the hardware-protected Device binding in the machine installation record. No other prompts are expected.",
    affectedServices: [],
    preserved: "Device and endpoint IDs stay the same. Developer and Intake keep running.",
    waiting: "Hardware protection is paused until you approve or cancel the macOS authorization request.",
  };
}

function serviceLabels(roles: readonly DeviceRole[]): string[] {
  return [...new Set(roles)].map((role) =>
    role === "intake" ? "Intake service" : "Developer service"
  );
}
