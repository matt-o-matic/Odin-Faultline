import { execFile } from "node:child_process";
import {
  elevatedEnrollmentArgument,
  type ElevatedEnrollmentAction,
  type EnrollmentPrivilegeBoundary,
} from "./elevated-enrollment.js";
import {
  currentMacosUserId,
  parseMacosUserId,
} from "./macos-user-context.js";
import {
  enrollmentPrivilegeNarration,
  type PrivilegeNarrator,
  withPrivilegeNarration,
} from "./privilege-narration.js";

const installedManager =
  "/Applications/Faultline.app/Contents/MacOS/Faultline";

export type MacosElevationExecutor = (
  executable: string,
  arguments_: readonly string[],
  options: {
    timeout: number;
    windowsHide: boolean;
  },
  callback: (error: Error | null) => void,
) => void;

export class MacosEnrollmentPrivilegeBoundary implements EnrollmentPrivilegeBoundary {
  constructor(
    private readonly packaged = true,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly userId: () => number = currentMacosUserId,
    private readonly execute: MacosElevationExecutor = executeElevation,
    private readonly managerPath = installedManager,
    private readonly narrator: PrivilegeNarrator = async () => undefined,
  ) {}

  requiresElevation(roles: readonly ("developer" | "intake")[]): boolean {
    return this.platform === "darwin" && roles.includes("intake");
  }

  requiresOwningUserAuthorization(): boolean {
    return true;
  }

  completeMachineScope(): Promise<void> {
    return this.run("complete-machine");
  }

  cancelMachineScope(): Promise<void> {
    return this.run("cancel-machine");
  }

  private async run(action: ElevatedEnrollmentAction): Promise<void> {
    if (this.platform !== "darwin" || !this.packaged
      || this.managerPath !== installedManager) {
      throw new Error(
        "Machine-level Intake enrollment requires the signed packaged macOS manager.",
      );
    }
    const userId = String(parseMacosUserId([
      "--faultline-user-id",
      String(this.userId()),
    ]));
    const command = [
      shellLiteral(installedManager),
      shellLiteral(elevatedEnrollmentArgument(action)),
      shellLiteral("--faultline-user-id"),
      shellLiteral(userId),
    ].join(" ");
    const script = `do shell script ${appleScriptLiteral(command)} with administrator privileges`;
    return withPrivilegeNarration(
      this.narrator,
      enrollmentPrivilegeNarration(action),
      () => new Promise((resolveRun, rejectRun) => {
        this.execute(
          "/usr/bin/osascript",
          ["-e", script],
          {
            timeout: 30 * 60_000,
            windowsHide: true,
          },
          (error) => {
            if (error) {
              rejectRun(new Error(
                "macOS did not complete the administrator-authorized Intake setup.",
              ));
              return;
            }
            resolveRun();
          },
        );
      }),
    );
  }
}

function executeElevation(
  executable: string,
  arguments_: readonly string[],
  options: {
    timeout: number;
    windowsHide: boolean;
  },
  callback: (error: Error | null) => void,
): void {
  execFile(executable, [...arguments_], options, (error) => callback(error));
}

function shellLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function appleScriptLiteral(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
