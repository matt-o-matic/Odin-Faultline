import { describe, expect, it, vi } from "vitest";
import type { InstallerJournal } from "@faultline/installer-core";
import {
  DesktopEnrollmentController,
  type DesktopEnrollmentSession,
} from "./enrollment-controller.js";

describe("DesktopEnrollmentController", () => {
  it("validates input and returns a journal-free activation result", async () => {
    const session = fakeSession();
    const controller = new DesktopEnrollmentController(session);
    const result = await controller.start({
      pairingKey: `flk_${"a".repeat(40)}`,
      friendlyName: "Workstation",
      reducedAssuranceAcknowledged: false,
    });

    expect(session.start).toHaveBeenCalledWith({
      pairingKey: `flk_${"a".repeat(40)}`,
      friendlyName: "Workstation",
      reducedAssuranceAcknowledged: false,
    });
    expect(result).toEqual({
      phase: "active",
      deviceId: "dvc_desktop-enrollment",
      roles: ["developer"],
      message: "Device enrollment completed with developer endpoints.",
    });
    expect(JSON.stringify(result)).not.toContain("binding-key");
    expect(JSON.stringify(result)).not.toContain("transaction");
  });

  it("reserves before crossing the Windows Intake elevation boundary without forwarding secrets", async () => {
    const session = fakeSession();
    session.reserve.mockResolvedValueOnce({
      ...activeJournal(),
      phase: "installing",
      authorizedRoles: ["developer", "intake"],
      deviceId: undefined,
    });
    let completeMachine!: () => void;
    const machineCompletion = new Promise<void>((resolve) => {
      completeMachine = resolve;
    });
    session.finalizeEnrollment.mockImplementationOnce(async () => {
      completeMachine();
      return activeJournal();
    });
    const boundary = {
      requiresElevation: vi.fn().mockReturnValue(true),
      requiresOwningUserAuthorization: vi.fn().mockReturnValue(false),
      completeMachineScope: vi.fn().mockReturnValue(machineCompletion),
      cancelMachineScope: vi.fn().mockResolvedValue(undefined),
    };
    const controller = new DesktopEnrollmentController(
      session,
      undefined,
      boundary,
    );
    const pairingKey = `flk_${"i".repeat(40)}`;

    await controller.start({
      pairingKey,
      friendlyName: "Intake host",
      reducedAssuranceAcknowledged: false,
    });

    expect(session.reserve).toHaveBeenCalledWith({
      pairingKey,
      friendlyName: "Intake host",
      reducedAssuranceAcknowledged: false,
    });
    expect(boundary.completeMachineScope).toHaveBeenCalledOnce();
    expect(session.waitForMachineScopeReady).toHaveBeenCalledOnce();
    expect(session.installUserScope).toHaveBeenCalledOnce();
    expect(session.finalizeEnrollment).toHaveBeenCalledOnce();
    expect(session.activateUserScope).toHaveBeenCalledOnce();
    expect(session.synchronizeUserState).toHaveBeenCalledOnce();
    expect(session.complete).toHaveBeenCalledOnce();
    expect(session.authorizeMachineScope).not.toHaveBeenCalled();
    expect(session.installMachineScope).not.toHaveBeenCalled();
    expect(session.activateMachineScope).not.toHaveBeenCalled();
    expect(session.resume).not.toHaveBeenCalled();
    expect(session.start).not.toHaveBeenCalled();
  });

  it("aborts the readiness wait when Windows elevation is declined", async () => {
    const session = fakeSession();
    session.reserve.mockResolvedValueOnce({
      ...activeJournal(),
      phase: "installing",
      authorizedRoles: ["developer", "intake"],
      deviceId: undefined,
    });
    let readinessSignal: AbortSignal | undefined;
    session.waitForMachineScopeReady.mockImplementationOnce((signal) => {
      readinessSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    });
    const boundary = {
      requiresElevation: vi.fn().mockReturnValue(true),
      requiresOwningUserAuthorization: vi.fn().mockReturnValue(false),
      completeMachineScope: vi.fn().mockRejectedValue(
        new Error("The administrator declined Windows elevation."),
      ),
      cancelMachineScope: vi.fn().mockResolvedValue(undefined),
    };
    const controller = new DesktopEnrollmentController(
      session,
      undefined,
      boundary,
    );

    await expect(controller.start({
      pairingKey: `flk_${"u".repeat(40)}`,
      friendlyName: "Intake host",
      reducedAssuranceAcknowledged: false,
    })).rejects.toThrow(/declined Windows elevation/i);
    expect(readinessSignal?.aborted).toBe(true);
    expect(session.finalizeEnrollment).not.toHaveBeenCalled();
  });

  it("authorizes macOS machine setup in the owning user before elevation", async () => {
    const session = fakeSession();
    session.reserve.mockResolvedValueOnce({
      ...activeJournal(),
      phase: "installing",
      authorizedRoles: ["developer", "intake"],
      deviceId: undefined,
    });
    const calls: string[] = [];
    session.installUserScope.mockImplementationOnce(async () => {
      calls.push("install-user");
      return activeJournal();
    });
    session.authorizeMachineScope.mockImplementationOnce(async () => {
      calls.push("authorize-machine");
      return activeJournal();
    });
    let completeMachine!: () => void;
    const machineCompletion = new Promise<void>((resolve) => {
      completeMachine = resolve;
    });
    const boundary = {
      requiresElevation: vi.fn().mockReturnValue(true),
      requiresOwningUserAuthorization: vi.fn().mockReturnValue(true),
      completeMachineScope: vi.fn().mockImplementation(() => {
        calls.push("elevate");
        return machineCompletion;
      }),
      cancelMachineScope: vi.fn().mockResolvedValue(undefined),
    };
    session.waitForMachineScopeReady.mockImplementationOnce(async () => {
      calls.push("machine-ready");
      return activeJournal();
    });
    session.finalizeEnrollment.mockImplementationOnce(async () => {
      calls.push("finalize");
      completeMachine();
      return activeJournal();
    });
    session.synchronizeUserState.mockImplementationOnce(async () => {
      calls.push("synchronize-user");
      return activeJournal();
    });
    session.complete.mockImplementationOnce(async () => {
      calls.push("complete");
      return activeJournal();
    });
    const controller = new DesktopEnrollmentController(
      session,
      undefined,
      boundary,
    );

    await controller.start({
      pairingKey: `flk_${"m".repeat(40)}`,
      friendlyName: "macOS Intake host",
      reducedAssuranceAcknowledged: false,
    });

    expect(calls).toEqual([
      "install-user",
      "authorize-machine",
      "elevate",
      "machine-ready",
      "finalize",
      "synchronize-user",
      "complete",
    ]);
    expect(session.installMachineScope).not.toHaveBeenCalled();
  });

  it("exposes only machine staging and activation to the unregistered elevated helper path", async () => {
    const session = fakeSession();
    session.inspect.mockResolvedValue(resumableInspection());
    const controller = new DesktopEnrollmentController(session);

    await controller.continueElevated("complete-machine");
    expect(session.installMachineScope).toHaveBeenCalledOnce();
    expect(session.waitForBrokerFinalization).toHaveBeenCalledOnce();
    expect(session.activateMachineScope).toHaveBeenCalledOnce();
    expect(session.installUserScope).not.toHaveBeenCalled();
    expect(session.finalizeEnrollment).not.toHaveBeenCalled();
    expect(session.activateUserScope).not.toHaveBeenCalled();
    expect(session.complete).not.toHaveBeenCalled();

    await controller.continueElevated("cancel-machine");
    expect(session.cancelMachineScope).toHaveBeenCalledOnce();
  });

  it("uses only the preauthorized journal marker in the macOS elevated helper", async () => {
    const session = fakeSession();
    session.inspect.mockResolvedValue(resumableInspection());
    const controller = new DesktopEnrollmentController(session);

    await controller.continueElevated("complete-machine", true);

    expect(session.installPreauthorizedMachineScope).toHaveBeenCalledOnce();
    expect(session.installMachineScope).not.toHaveBeenCalled();
    expect(session.authorizeMachineScope).not.toHaveBeenCalled();
    expect(session.waitForBrokerFinalization).toHaveBeenCalledOnce();
    expect(session.activateMachineScope).toHaveBeenCalledOnce();
  });

  it("allows only one enrollment operation and redacts credential errors", async () => {
    let settle!: (journal: InstallerJournal) => void;
    const pending = new Promise<InstallerJournal>((resolve) => {
      settle = resolve;
    });
    const session = fakeSession();
    session.start.mockReturnValueOnce(pending);
    const controller = new DesktopEnrollmentController(session);
    const active = controller.start({
      pairingKey: `flk_${"b".repeat(40)}`,
      friendlyName: "Workstation",
      reducedAssuranceAcknowledged: false,
    });

    expect(() => controller.resume()).toThrow(/already running/i);
    settle(activeJournal());
    await active;

    session.inspect.mockResolvedValueOnce(resumableInspection());
    session.resume.mockRejectedValueOnce(
      new Error("Authorization: Bearer secret-access-token"),
    );
    const failed = controller.resume();
    await expect(failed).rejects.toThrow("[redacted]");
    await expect(failed).rejects.not.toThrow("secret-access-token");
  });

  it("removes machine staging through UAC before cancelling the user transaction", async () => {
    const session = fakeSession();
    session.inspect.mockResolvedValueOnce({
      ...resumableInspection(),
      machineScopeStarted: true,
    });
    const boundary = {
      requiresElevation: vi.fn().mockReturnValue(true),
      requiresOwningUserAuthorization: vi.fn().mockReturnValue(false),
      completeMachineScope: vi.fn().mockResolvedValue(undefined),
      cancelMachineScope: vi.fn().mockResolvedValue(undefined),
    };
    const controller = new DesktopEnrollmentController(
      session,
      undefined,
      boundary,
    );

    await expect(controller.cancel()).resolves.toMatchObject({
      phase: "cancelled",
    });
    expect(boundary.cancelMachineScope).toHaveBeenCalledOnce();
    expect(session.cancelUserScope).toHaveBeenCalledWith(
      "Cancelled from the local manager.",
    );
    expect(session.cancel).not.toHaveBeenCalled();
  });

  it("cancels without elevation when Intake was authorized but no machine work started", async () => {
    const session = fakeSession();
    session.inspect.mockResolvedValueOnce(resumableInspection());
    const boundary = {
      requiresElevation: vi.fn().mockReturnValue(true),
      requiresOwningUserAuthorization: vi.fn().mockReturnValue(false),
      completeMachineScope: vi.fn().mockResolvedValue(undefined),
      cancelMachineScope: vi.fn().mockResolvedValue(undefined),
    };
    const controller = new DesktopEnrollmentController(
      session,
      undefined,
      boundary,
    );

    await expect(controller.cancel()).resolves.toMatchObject({
      phase: "cancelled",
    });
    expect(boundary.requiresElevation).not.toHaveBeenCalled();
    expect(boundary.cancelMachineScope).not.toHaveBeenCalled();
    expect(session.cancel).toHaveBeenCalledWith(
      "Cancelled from the local manager.",
    );
    expect(session.cancelUserScope).not.toHaveBeenCalled();
  });

  it("does not offer resume after setup authorization expires", async () => {
    const session = fakeSession();
    session.inspect.mockResolvedValue({
      ...resumableInspection(),
      authorizationExpired: true,
      resumable: false,
    });
    const controller = new DesktopEnrollmentController(session);

    await expect(controller.state()).resolves.toMatchObject({
      available: true,
      phase: "expired",
      cancellable: true,
    });
    await expect(controller.resume()).rejects.toThrow(
      "No protected enrollment transaction is ready to resume.",
    );
    expect(session.resume).not.toHaveBeenCalled();
  });

  it("offers add-role setup for an active Device with one installed role", async () => {
    const session = fakeSession();
    const activeInspection = {
      ...inspection(),
      phase: "active",
      installedDeviceId: "dvc_desktop-enrollment",
      installedRoles: ["developer"],
    } as const;
    session.inspect.mockResolvedValue(activeInspection);
    const controller = new DesktopEnrollmentController(session);

    await expect(controller.state()).resolves.toEqual({
      available: true,
      phase: "add-role",
      cancellable: false,
      installedRoles: ["developer"],
      release: {
        version: "1.2.3",
        platform: "windows",
        architecture: "x64",
      },
      capability: {
        available: true,
        assuranceLevel: "hardware_bound",
        provider: "windows_tpm",
        hardwareBacked: true,
        detail: "TPM identity is available.",
      },
    });
    await expect(controller.start({
      pairingKey: `flk_${"r".repeat(40)}`,
      reducedAssuranceAcknowledged: false,
    })).resolves.toMatchObject({ phase: "active" });
    expect(session.start).toHaveBeenCalledOnce();
    await expect(controller.cancel()).rejects.toThrow(/no pending enrollment/i);
    expect(session.cancel).not.toHaveBeenCalled();
  });

  it("does not cancel after broker finalization has consumed enrollment", async () => {
    const session = fakeSession();
    session.inspect.mockResolvedValue({
      ...resumableInspection(),
      phase: "activating",
      cancellable: false,
    });
    const controller = new DesktopEnrollmentController(session);

    await expect(controller.cancel()).rejects.toThrow(
      /broker finalization is complete/i,
    );
    expect(session.cancel).not.toHaveBeenCalled();
  });
});

function fakeSession() {
  return {
    inspect: vi.fn().mockResolvedValue(inspection()),
    reserve: vi.fn().mockResolvedValue({
      ...activeJournal(),
      phase: "installing",
      deviceId: undefined,
    }),
    start: vi.fn().mockResolvedValue(activeJournal()),
    resume: vi.fn().mockResolvedValue(activeJournal()),
    installUserScope: vi.fn().mockResolvedValue(activeJournal()),
    authorizeMachineScope: vi.fn().mockResolvedValue(activeJournal()),
    installMachineScope: vi.fn().mockResolvedValue(activeJournal()),
    installPreauthorizedMachineScope: vi.fn().mockResolvedValue(activeJournal()),
    finalizeEnrollment: vi.fn().mockResolvedValue(activeJournal()),
    activateUserScope: vi.fn().mockResolvedValue(activeJournal()),
    activateMachineScope: vi.fn().mockResolvedValue(activeJournal()),
    synchronizeUserState: vi.fn().mockResolvedValue(activeJournal()),
    waitForMachineScopeReady: vi.fn().mockResolvedValue(activeJournal()),
    waitForBrokerFinalization: vi.fn().mockResolvedValue(activeJournal()),
    complete: vi.fn().mockResolvedValue(activeJournal()),
    cancelMachineScope: vi.fn().mockResolvedValue(activeJournal()),
    cancelUserScope: vi.fn().mockResolvedValue({
      ...activeJournal(),
      phase: "cancelled",
      deviceId: undefined,
    }),
    cancel: vi.fn().mockResolvedValue({
      ...activeJournal(),
      phase: "cancelled",
      deviceId: undefined,
    }),
  } satisfies DesktopEnrollmentSession;
}

function inspection() {
  return {
    manifest: {
      version: "1.2.3",
      platform: "windows",
      architecture: "x64",
    },
    capability: {
      available: true,
      assuranceLevel: "hardware_bound",
      provider: "windows_tpm",
      hardwareBacked: true,
      detail: "TPM identity is available.",
    },
    authorizedRoles: [],
    installedRoles: [],
    authorizationExpired: false,
    machineScopeStarted: false,
    cancellable: false,
    resumable: false,
  } as const;
}

function resumableInspection() {
  return {
    ...inspection(),
    phase: "installing",
    authorizedRoles: ["developer", "intake"],
    cancellable: true,
    resumable: true,
  } as const;
}

function activeJournal(): InstallerJournal {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    operationId: "install_desktop-enrollment",
    phase: "active",
    brokerUrl: "https://faultline.test/",
    installerVersion: "1.2.3",
    platform: { os: "windows", architecture: "x64", version: "test" },
    hostname: "desktop-fixture",
    friendlyName: "Workstation",
    bindingKeyId: "binding-key-not-for-renderer",
    reducedAssuranceAcknowledged: false,
    enrollmentTransactionId: "transaction-not-for-renderer",
    authorizedRoles: ["developer"],
    endpoints: {},
    steps: {},
    deviceId: "dvc_desktop-enrollment",
    endpointIds: ["dev_desktop-enrollment"],
    createdAt: now,
    updatedAt: now,
  };
}
