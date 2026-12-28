import {
  spawn,
  type ChildProcess,
} from "node:child_process";
import { realpath } from "node:fs/promises";
import { posix } from "node:path";
import type { DeviceRole } from "@faultline/contracts";
import type { DeviceEnrollmentSession } from "@faultline/device-lifecycle";
import type { InstallerJournal } from "@faultline/installer-core";
import { validateLinuxUserId } from "./linux-user-context.js";

type LinuxEnrollmentSession = Pick<
  DeviceEnrollmentSession,
  | "installUserScope"
  | "authorizeMachineScope"
  | "installMachineScope"
  | "installPreauthorizedMachineScope"
  | "finalizeEnrollment"
  | "activateUserScope"
  | "activateMachineScope"
  | "synchronizeUserState"
  | "synchronizeMachineState"
  | "waitForMachineScopeReady"
  | "waitForBrokerFinalization"
  | "complete"
  | "cancelMachineScope"
>;

export interface LinuxEnrollmentPrivilegeOptions {
  payloadRoot: string;
  ownerUserId: number;
  platform?: NodeJS.Platform;
  runtimeExecutable?: string;
  managerExecutable?: string;
  launch?: typeof spawn;
  canonicalize?: typeof realpath;
}

export class LinuxEnrollmentPrivilegeBoundary {
  private readonly platform: NodeJS.Platform;
  private readonly runtimeExecutable: string;
  private readonly managerExecutable: string;
  private readonly launch: typeof spawn;
  private readonly canonicalize: typeof realpath;

  constructor(private readonly options: LinuxEnrollmentPrivilegeOptions) {
    this.platform = options.platform ?? process.platform;
    this.runtimeExecutable = options.runtimeExecutable ?? process.execPath;
    this.managerExecutable = options.managerExecutable ?? process.argv[1] ?? "";
    this.launch = options.launch ?? spawn;
    this.canonicalize = options.canonicalize ?? realpath;
    validateLinuxUserId(options.ownerUserId);
  }

  completeMachineScope(): Promise<void> {
    return this.run("complete");
  }

  cancelMachineScope(): Promise<void> {
    return this.run("cancel");
  }

  synchronizeMachineState(): Promise<void> {
    return this.run("synchronize");
  }

  private async run(
    action: "complete" | "cancel" | "synchronize",
  ): Promise<void> {
    if (this.platform !== "linux") {
      throw new Error("Linux Intake enrollment is unavailable on this platform.");
    }
    const payloadRoot = await validateLinuxPayloadInvocation({
      payloadRoot: this.options.payloadRoot,
      runtimeExecutable: this.runtimeExecutable,
      managerExecutable: this.managerExecutable,
      canonicalize: this.canonicalize,
    });
    const child = this.launch(
      "sudo",
      [
        "--",
        posix.join(payloadRoot, "runtime", "user", "node"),
        posix.join(payloadRoot, "bin", "faultline-manager.js"),
        "machine-enrollment",
        "--action",
        action,
        "--payload-root",
        payloadRoot,
        "--owner-user-id",
        String(this.options.ownerUserId),
      ],
      {
        stdio: "inherit",
        env: safeEnvironment(),
        windowsHide: true,
      },
    );
    return waitForHelper(child);
  }

}

export async function validateLinuxPayloadInvocation(input: {
  payloadRoot: string;
  runtimeExecutable?: string;
  managerExecutable?: string;
  canonicalize?: typeof realpath;
}): Promise<string> {
  const canonicalize = input.canonicalize ?? realpath;
  const root = await canonicalize(posix.resolve(input.payloadRoot));
  const expectedRuntime = posix.join(root, "runtime", "user", "node");
  const expectedManager = posix.join(root, "bin", "faultline-manager.js");
  const [runtime, manager, verifiedRuntime, verifiedManager] = await Promise.all([
    canonicalize(input.runtimeExecutable ?? process.execPath),
    canonicalize(input.managerExecutable ?? process.argv[1] ?? ""),
    canonicalize(expectedRuntime),
    canonicalize(expectedManager),
  ]);
  if (runtime !== verifiedRuntime || manager !== verifiedManager) {
    throw new Error(
      "Linux Intake elevation requires the signed package runtime and manager.",
    );
  }
  return root;
}

export async function completeLinuxEnrollment(
  session: LinuxEnrollmentSession,
  roles: readonly DeviceRole[],
  privilege?: LinuxEnrollmentPrivilegeBoundary,
  synchronizeMachineAfterCompletion = false,
): Promise<InstallerJournal> {
  await session.installUserScope();
  const requiresElevation = roles.includes("intake");
  let machineCompletion: Promise<void> | undefined;
  if (requiresElevation) {
    if (!privilege) {
      throw new Error("Linux Intake enrollment requires its fixed sudo helper.");
    }
    await session.authorizeMachineScope();
    machineCompletion = privilege.completeMachineScope();
    const waitAbort = new AbortController();
    try {
      await Promise.race([
        session.waitForMachineScopeReady(waitAbort.signal),
        machineCompletion.then(() => {
          throw new Error(
            "The privileged Intake helper exited before machine setup was ready.",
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
  try {
    await session.finalizeEnrollment();
    if (machineCompletion) await machineCompletion;
  } catch (error) {
    await machineCompletion?.catch(() => undefined);
    throw error;
  }
  await session.activateUserScope();
  if (requiresElevation) {
    await session.synchronizeUserState();
  } else {
    await session.activateMachineScope();
  }
  const completed = await session.complete();
  if (synchronizeMachineAfterCompletion) {
    if (!privilege) {
      throw new Error(
        "Two-role Linux Device synchronization requires its fixed sudo helper.",
      );
    }
    await privilege.synchronizeMachineState();
  }
  return completed;
}

export async function continuePrivilegedLinuxEnrollment(
  session: LinuxEnrollmentSession,
  action: "complete" | "cancel" | "synchronize",
): Promise<void> {
  if (action === "cancel") {
    await session.cancelMachineScope();
    return;
  }
  if (action === "synchronize") {
    await session.synchronizeMachineState();
    return;
  }
  await session.installPreauthorizedMachineScope();
  await session.waitForBrokerFinalization();
  await session.activateMachineScope();
}

function waitForHelper(child: ChildProcess): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("The privileged Intake helper timed out."));
    }, 30 * 60_000);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("The privileged Intake helper did not start."));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(
        `The privileged Intake helper failed${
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
      "LANG",
      "LC_ALL",
      "TERM",
    ].flatMap((name) =>
      process.env[name] ? [[name, process.env[name]!] as const] : []),
  );
}
