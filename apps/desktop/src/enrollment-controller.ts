import { redactCredentials } from "@faultline/contracts";
import type { DeviceEnrollmentSession } from "@faultline/device-lifecycle";
import type { InstallerJournal } from "@faultline/installer-core";
import {
  DesktopEnrollmentStartSchema,
  type DesktopEnrollmentResult,
  type DesktopEnrollmentState,
  type DesktopEnrollmentStart,
} from "./types.js";
import type {
  ElevatedEnrollmentAction,
  EnrollmentPrivilegeBoundary,
} from "./elevated-enrollment.js";

export type DesktopEnrollmentSession = Pick<
  DeviceEnrollmentSession,
  | "inspect"
  | "reserve"
  | "start"
  | "resume"
  | "installUserScope"
  | "authorizeMachineScope"
  | "installMachineScope"
  | "installPreauthorizedMachineScope"
  | "finalizeEnrollment"
  | "activateUserScope"
  | "activateMachineScope"
  | "synchronizeUserState"
  | "waitForMachineScopeReady"
  | "waitForBrokerFinalization"
  | "complete"
  | "cancelMachineScope"
  | "cancelUserScope"
  | "cancel"
>;

export class DesktopEnrollmentController {
  private operation?: Promise<DesktopEnrollmentResult>;

  constructor(
    private readonly session?: DesktopEnrollmentSession,
    private readonly unavailableDetail =
      "This local manager does not include a verified enrollment payload.",
    private readonly privilegeBoundary?: EnrollmentPrivilegeBoundary,
  ) {}

  async state(): Promise<DesktopEnrollmentState> {
    if (!this.session) {
      return {
        available: false,
        phase: "unavailable",
        detail: this.unavailableDetail,
      };
    }
    try {
      const inspection = await this.session.inspect();
      if (inspection.phase === "active") {
        if (inspection.installedRoles.length < 2) {
          return {
            available: true,
            phase: "add-role",
            cancellable: false,
            installedRoles: [...inspection.installedRoles],
            release: {
              version: inspection.manifest.version,
              platform: inspection.manifest.platform,
              architecture: inspection.manifest.architecture,
            },
            capability: {
              available: inspection.capability.available,
              assuranceLevel: inspection.capability.assuranceLevel,
              provider: inspection.capability.provider,
              hardwareBacked: inspection.capability.hardwareBacked,
              detail: inspection.capability.detail,
            },
          };
        }
        return {
          available: false,
          phase: "invalid",
          detail: "Developer and Intake are already installed on this Device.",
        };
      }
      return {
        available: true,
        phase: inspection.authorizationExpired
          ? "expired"
          : inspection.resumable
            ? "resumable"
            : "ready",
        cancellable: inspection.cancellable,
        release: {
          version: inspection.manifest.version,
          platform: inspection.manifest.platform,
          architecture: inspection.manifest.architecture,
        },
        capability: {
          available: inspection.capability.available,
          assuranceLevel: inspection.capability.assuranceLevel,
          provider: inspection.capability.provider,
          hardwareBacked: inspection.capability.hardwareBacked,
          detail: inspection.capability.detail,
        },
      };
    } catch (error) {
      return {
        available: false,
        phase: "invalid",
        detail: safeError(error, "The enrollment payload could not be verified."),
      };
    }
  }

  start(input: DesktopEnrollmentStart): Promise<DesktopEnrollmentResult> {
    const parsed = DesktopEnrollmentStartSchema.parse(input);
    return this.run(async () => {
      const session = this.requiredSession();
      const inspection = await session.inspect();
      if (inspection.phase === "active"
        && inspection.installedRoles.length >= 2) {
        throw new Error("Developer and Intake are already installed on this Device.");
      }
      if (inspection.resumable || inspection.cancellable) {
        throw new Error("Resume or cancel the protected enrollment already in progress.");
      }
      if (this.privilegeBoundary) {
        const reserved = await session.reserve(parsed);
        return this.completeStagedEnrollment(session, reserved.authorizedRoles);
      }
      return session.start(parsed);
    });
  }

  resume(): Promise<DesktopEnrollmentResult> {
    return this.run(async () => {
      const session = this.requiredSession();
      const inspection = await session.inspect();
      if (!inspection.resumable) {
        throw new Error("No protected enrollment transaction is ready to resume.");
      }
      if (this.privilegeBoundary?.requiresElevation(inspection.authorizedRoles)) {
        return this.completeStagedEnrollment(session, inspection.authorizedRoles);
      }
      return session.resume();
    });
  }

  continueElevated(
    action: ElevatedEnrollmentAction,
    machineScopePreauthorized = false,
  ): Promise<DesktopEnrollmentResult> {
    return this.run(async () => {
      const session = this.requiredSession();
      const inspection = await session.inspect();
      if (!inspection.resumable || !inspection.authorizedRoles.includes("intake")) {
        throw new Error("No broker-authorized Intake enrollment is ready for elevation.");
      }
      if (action === "complete-machine") {
        if (machineScopePreauthorized) {
          await session.installPreauthorizedMachineScope();
        } else {
          await session.installMachineScope();
        }
        await session.waitForBrokerFinalization();
        return session.activateMachineScope();
      }
      return session.cancelMachineScope();
    });
  }

  cancel(): Promise<DesktopEnrollmentResult> {
    return this.run(async () => {
      const session = this.requiredSession();
      const inspection = await session.inspect();
      if (!inspection.phase
        || ["active", "cancelled"].includes(inspection.phase)) {
        throw new Error("No pending enrollment is available to cancel.");
      }
      if (!inspection.cancellable) {
        throw new Error(
          "Broker finalization is complete; resume setup to finish local activation.",
        );
      }
      if (inspection.machineScopeStarted
        && this.privilegeBoundary?.requiresElevation(inspection.authorizedRoles)) {
        await this.privilegeBoundary.cancelMachineScope();
        return session.cancelUserScope("Cancelled from the local manager.");
      }
      return session.cancel("Cancelled from the local manager.");
    });
  }

  private run(
    operation: () => Promise<InstallerJournal>,
  ): Promise<DesktopEnrollmentResult> {
    if (this.operation) {
      throw new Error("Another enrollment operation is already running.");
    }
    const pending = operation()
      .then(result)
      .catch((error) => {
        throw new Error(safeError(error, "The enrollment operation failed."));
      })
      .finally(() => {
        if (this.operation === pending) this.operation = undefined;
      });
    this.operation = pending;
    return pending;
  }

  private requiredSession(): DesktopEnrollmentSession {
    if (!this.session) throw new Error(this.unavailableDetail);
    return this.session;
  }

  private async completeStagedEnrollment(
    session: DesktopEnrollmentSession,
    roles: readonly ("developer" | "intake")[],
  ): Promise<InstallerJournal> {
    await session.installUserScope();
    const elevated = this.privilegeBoundary?.requiresElevation(roles) ?? false;
    let machineCompletion: Promise<void> | undefined;
    if (elevated) {
      if (this.privilegeBoundary!.requiresOwningUserAuthorization()) {
        await session.authorizeMachineScope();
      }
      machineCompletion = this.privilegeBoundary!.completeMachineScope();
      const waitAbort = new AbortController();
      try {
        await Promise.race([
          session.waitForMachineScopeReady(waitAbort.signal),
          machineCompletion.then(() => {
            throw new Error(
              "The elevated Intake helper exited before machine setup was ready.",
            );
          }),
        ]);
      } catch (error) {
        waitAbort.abort();
        throw error;
      }
    } else {
      await session.installMachineScope();
    }
    await session.finalizeEnrollment();
    if (machineCompletion) await machineCompletion;
    await session.activateUserScope();
    if (!elevated) await session.activateMachineScope();
    await session.synchronizeUserState();
    return session.complete();
  }
}

function result(journal: InstallerJournal): DesktopEnrollmentResult {
  return {
    phase: journal.phase,
    deviceId: journal.deviceId,
    roles: [...journal.authorizedRoles],
    message: resultMessage(journal),
  };
}

function resultMessage(journal: InstallerJournal): string {
  if (journal.phase === "active") {
    const roles = journal.authorizedRoles.length
      ? journal.authorizedRoles.join(" + ")
      : "authorized";
    return `Device enrollment completed with ${roles} endpoints.`;
  }
  if (journal.phase === "cancelled") {
    return "The pending enrollment was cancelled and staged components were removed.";
  }
  return `Enrollment is ${journal.phase.replace(/_/g, " ")}.`;
}

function safeError(error: unknown, fallback: string): string {
  const detail = error instanceof Error ? error.message : fallback;
  return redactCredentials(detail).slice(0, 2_000);
}
