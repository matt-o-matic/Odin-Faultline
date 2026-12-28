import {
  spawn,
  type ChildProcess,
} from "node:child_process";
import { resolve } from "node:path";
import type {
  StagedDeviceRepairExecution,
  StagedEmbeddedDeviceUpdate,
  StagedEmergencyCleanup,
} from "@faultline/device-lifecycle";

interface LifecycleInvocation {
  runtimeExecutable: string;
  lifecycleExecutable: string;
  planPath: string;
  roles: Array<"developer" | "intake">;
}

export class LinuxLifecycleLauncher {
  constructor(
    private readonly launch = spawn,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  repair(staged: StagedDeviceRepairExecution): Promise<void> {
    return this.run(staged, 10 * 60_000);
  }

  update(staged: StagedEmbeddedDeviceUpdate): Promise<void> {
    return this.run(staged, 10 * 60_000);
  }

  cleanup(staged: StagedEmergencyCleanup): Promise<void> {
    return this.run(staged, 10 * 60_000);
  }

  private run(
    staged: LifecycleInvocation,
    timeoutMilliseconds: number,
  ): Promise<void> {
    if (this.platform !== "linux") {
      throw new Error("The headless lifecycle launcher is available only on Linux.");
    }
    const runtime = resolve(staged.runtimeExecutable);
    const lifecycle = resolve(staged.lifecycleExecutable);
    const plan = resolve(staged.planPath);
    const elevated = staged.roles.includes("intake");
    const executable = elevated ? "sudo" : runtime;
    const arguments_ = elevated
      ? ["--", runtime, lifecycle, plan]
      : [lifecycle, plan];
    const child = this.launch(executable, arguments_, {
      stdio: "inherit",
      env: safeEnvironment(),
      windowsHide: true,
    });
    return waitForLifecycle(child, timeoutMilliseconds);
  }
}

function waitForLifecycle(
  child: ChildProcess,
  timeoutMilliseconds: number,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("The Faultline lifecycle operation timed out."));
    }, timeoutMilliseconds);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("The Faultline lifecycle helper did not start."));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(
        `The Faultline lifecycle helper failed${
          code === null ? ` after signal ${signal ?? "unknown"}` : ` with code ${code}`
        }.`,
      ));
    });
  });
}

function safeEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "LANG",
      "LC_ALL",
      "TERM",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
    ].flatMap((name) =>
      process.env[name] ? [[name, process.env[name]!]] : []),
  );
}
