import { execFile } from "node:child_process";
import { win32 } from "node:path";
import type { DeviceRole } from "@faultline/contracts";
import {
  currentWindowsUserSid,
  parseWindowsUserSid,
} from "./windows-user-context.js";
import {
  elevatedEnrollmentArgument,
  type ElevatedEnrollmentAction,
  type EnrollmentPrivilegeBoundary,
} from "./elevated-enrollment.js";
import {
  enrollmentPrivilegeNarration,
  type PrivilegeNarrator,
  withPrivilegeNarration,
} from "./privilege-narration.js";

export type ElevationExecutor = (
  executable: string,
  arguments_: readonly string[],
  options: {
    windowsHide: boolean;
    timeout: number;
  },
  callback: (error: Error | null) => void,
) => void;

export class WindowsEnrollmentPrivilegeBoundary implements EnrollmentPrivilegeBoundary {
  constructor(
    private readonly executable = process.execPath,
    private readonly packaged = true,
    private readonly systemRoot = process.env.SystemRoot ?? "C:\\Windows",
    private readonly userSid: () => Promise<string> = currentWindowsUserSid,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly execute: ElevationExecutor = executeElevation,
    private readonly narrator: PrivilegeNarrator = async () => undefined,
  ) {}

  requiresElevation(roles: readonly DeviceRole[]): boolean {
    return this.platform === "win32" && roles.includes("intake");
  }

  requiresOwningUserAuthorization(): boolean {
    return false;
  }

  completeMachineScope(): Promise<void> {
    return this.run("complete-machine");
  }

  cancelMachineScope(): Promise<void> {
    return this.run("cancel-machine");
  }

  private async run(action: ElevatedEnrollmentAction): Promise<void> {
    if (this.platform !== "win32" || !this.packaged) {
      throw new Error(
        "Machine-level Intake enrollment requires the signed packaged Windows manager.",
      );
    }
    const powershell = win32.join(
      this.systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const sid = await this.userSid();
    parseWindowsUserSid(["--faultline-user-sid", sid]);
    const actionArgument = elevatedEnrollmentArgument(action);
    const script = [
      "$process = Start-Process",
      `-FilePath ${powershellLiteral(this.executable)}`,
      `-ArgumentList @('${actionArgument}', '--faultline-user-sid', ${powershellLiteral(sid)})`,
      "-Verb RunAs",
      "-Wait",
      "-PassThru;",
      "exit $process.ExitCode",
    ].join(" ");
    return withPrivilegeNarration(
      this.narrator,
      enrollmentPrivilegeNarration(action, "confirmation"),
      () => new Promise((resolve, reject) => {
        this.execute(
          powershell,
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
          ],
          {
            windowsHide: true,
            timeout: 30 * 60_000,
          },
          (error) => {
            if (error) {
              reject(new Error(
                "Windows did not complete the administrator-authorized Intake setup.",
              ));
              return;
            }
            resolve();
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
    windowsHide: boolean;
    timeout: number;
  },
  callback: (error: Error | null) => void,
): void {
  execFile(executable, [...arguments_], options, (error) => callback(error));
}

function powershellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
