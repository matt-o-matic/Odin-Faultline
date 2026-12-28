import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { LinuxLifecycleLauncher } from "./linux-lifecycle-launcher.js";

describe("LinuxLifecycleLauncher", () => {
  it("uses sudo only for the fixed Intake lifecycle invocation", async () => {
    const launch = vi.fn(() => successfulChild());
    const launcher = new LinuxLifecycleLauncher(
      launch as never,
      "linux",
    );

    await launcher.repair({
      runtimeExecutable: "/opt/faultline/runtime/node",
      lifecycleExecutable: "/opt/faultline/lifecycle.js",
      planPath: "/var/lib/faultline/repair/plan.json",
      roles: ["intake"],
    });

    expect(launch).toHaveBeenCalledWith("sudo", [
      "--",
      resolve("/opt/faultline/runtime/node"),
      resolve("/opt/faultline/lifecycle.js"),
      resolve("/var/lib/faultline/repair/plan.json"),
    ], expect.objectContaining({
      stdio: "inherit",
    }));
  });

  it("runs Developer lifecycle work without elevation", async () => {
    const launch = vi.fn(() => successfulChild());
    const launcher = new LinuxLifecycleLauncher(
      launch as never,
      "linux",
    );

    await launcher.cleanup({
      operationId: "local_test",
      runtimeExecutable: "/home/user/faultline/runtime/node",
      lifecycleExecutable: "/home/user/faultline/lifecycle.js",
      planPath: "/home/user/faultline/plan.json",
      roles: ["developer"],
      requiresElevation: false,
    });

    expect(launch).toHaveBeenCalledWith(
      resolve("/home/user/faultline/runtime/node"),
      [
        resolve("/home/user/faultline/lifecycle.js"),
        resolve("/home/user/faultline/plan.json"),
      ],
      expect.any(Object),
    );
  });
});

function successfulChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.kill = vi.fn(() => true) as never;
  queueMicrotask(() => child.emit("exit", 0, null));
  return child;
}
