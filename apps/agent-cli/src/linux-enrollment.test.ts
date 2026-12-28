import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  completeLinuxEnrollment,
  continuePrivilegedLinuxEnrollment,
  LinuxEnrollmentPrivilegeBoundary,
} from "./linux-enrollment.js";

describe("Linux enrollment privilege separation", () => {
  it("invokes only the fixed signed machine continuation through sudo", async () => {
    const launch = vi.fn(() => successfulChild());
    const canonicalize = vi.fn(async (path: string) => path);
    const boundary = new LinuxEnrollmentPrivilegeBoundary({
      payloadRoot: "/tmp/faultline",
      ownerUserId: 1001,
      platform: "linux",
      runtimeExecutable: "/tmp/faultline/runtime/user/node",
      managerExecutable: "/tmp/faultline/bin/faultline-manager.js",
      launch: launch as never,
      canonicalize,
    });

    await boundary.completeMachineScope();
    await boundary.synchronizeMachineState();

    expect(launch).toHaveBeenNthCalledWith(1, "sudo", [
      "--",
      "/tmp/faultline/runtime/user/node",
      "/tmp/faultline/bin/faultline-manager.js",
      "machine-enrollment",
      "--action",
      "complete",
      "--payload-root",
      "/tmp/faultline",
      "--owner-user-id",
      "1001",
    ], expect.objectContaining({ stdio: "inherit" }));
    expect(launch).toHaveBeenNthCalledWith(2, "sudo", [
      "--",
      "/tmp/faultline/runtime/user/node",
      "/tmp/faultline/bin/faultline-manager.js",
      "machine-enrollment",
      "--action",
      "synchronize",
      "--payload-root",
      "/tmp/faultline",
      "--owner-user-id",
      "1001",
    ], expect.objectContaining({ stdio: "inherit" }));
  });

  it("refuses elevation from a relocated manager", async () => {
    const boundary = new LinuxEnrollmentPrivilegeBoundary({
      payloadRoot: "/tmp/faultline",
      ownerUserId: 1001,
      platform: "linux",
      runtimeExecutable: "/usr/bin/node",
      managerExecutable: "/tmp/faultline/bin/faultline-manager.js",
      canonicalize: async (path) => path,
    });

    await expect(boundary.completeMachineScope()).rejects.toThrow(
      /signed package runtime/i,
    );
  });

  it("keeps user work outside sudo and finalizes between machine setup and activation", async () => {
    const calls: string[] = [];
    let machineReady!: () => void;
    let brokerFinalized!: () => void;
    const machineReadyPromise = new Promise<void>((resolve) => {
      machineReady = resolve;
    });
    const brokerFinalizedPromise = new Promise<void>((resolve) => {
      brokerFinalized = resolve;
    });
    const session = sessionFixture(calls, {
      waitForMachineScopeReady: async () => machineReadyPromise as never,
      finalizeEnrollment: async () => {
        calls.push("finalize");
        brokerFinalized();
        return {} as never;
      },
      waitForBrokerFinalization: async () => brokerFinalizedPromise as never,
    });
    const privilege = {
      completeMachineScope: vi.fn(async () => {
        await continuePrivilegedLinuxEnrollment(session, "complete");
      }),
    } as unknown as LinuxEnrollmentPrivilegeBoundary;
    session.installPreauthorizedMachineScope = vi.fn(async () => {
      calls.push("machine-install");
      machineReady();
      return {} as never;
    });

    await completeLinuxEnrollment(
      session,
      ["developer", "intake"],
      privilege,
    );

    expect(calls).toEqual([
      "user-install",
      "authorize",
      "machine-install",
      "finalize",
      "machine-activate",
      "user-activate",
      "user-sync",
      "complete",
    ]);
  });

  it("does not request privilege for Developer-only enrollment", async () => {
    const calls: string[] = [];
    const session = sessionFixture(calls);

    await completeLinuxEnrollment(session, ["developer"]);

    expect(calls).toEqual([
      "user-install",
      "machine-noop",
      "finalize",
      "user-activate",
      "machine-activate",
      "complete",
    ]);
  });

  it("synchronizes the machine record after a cross-role add-on completes", async () => {
    const calls: string[] = [];
    const session = sessionFixture(calls);
    const privilege = {
      synchronizeMachineState: vi.fn(async () => {
        calls.push("machine-sync");
      }),
    } as unknown as LinuxEnrollmentPrivilegeBoundary;

    await completeLinuxEnrollment(
      session,
      ["developer"],
      privilege,
      true,
    );

    expect(calls).toEqual([
      "user-install",
      "machine-noop",
      "finalize",
      "user-activate",
      "machine-activate",
      "complete",
      "machine-sync",
    ]);
  });
});

function sessionFixture(
  calls: string[],
  overrides: Record<string, unknown> = {},
): any {
  return {
    installUserScope: vi.fn(async () => {
      calls.push("user-install");
      return {};
    }),
    authorizeMachineScope: vi.fn(async () => {
      calls.push("authorize");
      return {};
    }),
    installMachineScope: vi.fn(async () => {
      calls.push("machine-noop");
      return {};
    }),
    installPreauthorizedMachineScope: vi.fn(async () => ({})),
    finalizeEnrollment: vi.fn(async () => {
      calls.push("finalize");
      return {};
    }),
    activateUserScope: vi.fn(async () => {
      calls.push("user-activate");
      return {};
    }),
    activateMachineScope: vi.fn(async () => {
      calls.push("machine-activate");
      return {};
    }),
    synchronizeUserState: vi.fn(async () => {
      calls.push("user-sync");
      return {};
    }),
    synchronizeMachineState: vi.fn(async () => {
      calls.push("machine-sync");
      return {};
    }),
    waitForMachineScopeReady: vi.fn(async () => ({})),
    waitForBrokerFinalization: vi.fn(async () => ({})),
    complete: vi.fn(async () => {
      calls.push("complete");
      return {};
    }),
    cancelMachineScope: vi.fn(async () => ({})),
    ...overrides,
  };
}

function successfulChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.kill = vi.fn(() => true) as never;
  queueMicrotask(() => child.emit("exit", 0, null));
  return child;
}
