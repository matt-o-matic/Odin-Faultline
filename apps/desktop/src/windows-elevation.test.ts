import { describe, expect, it } from "vitest";
import {
  elevatedEnrollmentAction,
  validateElevatedEnrollmentArguments,
} from "./elevated-enrollment.js";
import {
  WindowsEnrollmentPrivilegeBoundary,
  type ElevationExecutor,
} from "./windows-elevation.js";

describe("Windows enrollment elevation mode", () => {
  it("recognizes only fixed internal machine operations", () => {
    expect(elevatedEnrollmentAction([
      "Faultline.exe",
      "--faultline-elevated-complete-machine",
    ])).toBe("complete-machine");
    expect(elevatedEnrollmentAction([
      "Faultline.exe",
      "--payload-root",
      "C:\\untrusted",
    ])).toBeUndefined();
    expect(() => elevatedEnrollmentAction([
      "Faultline.exe",
      "--faultline-elevated-complete-machine",
      "--faultline-elevated-cancel-machine",
    ])).toThrow(/ambiguous/i);
    expect(() => elevatedEnrollmentAction([
      "Faultline.exe",
      "--faultline-elevated-complete-machine",
      "--faultline-elevated-complete-machine",
    ])).toThrow(/ambiguous/i);
    expect(elevatedEnrollmentAction([
      "Faultline.exe",
      "--faultline-elevated-cancel-machine",
    ])).toBe("cancel-machine");
  });

  it("rejects every argument outside the fixed operation and owner identity", () => {
    expect(() => validateElevatedEnrollmentArguments([
      "Faultline.exe",
      "--faultline-elevated-complete-machine",
      "--faultline-user-sid",
      "S-1-5-21-111111111-222222222-333333333-1001",
    ], "--faultline-user-sid")).not.toThrow();
    expect(() => validateElevatedEnrollmentArguments([
      "Faultline.exe",
      "--faultline-elevated-complete-machine",
      "--faultline-user-sid",
      "S-1-5-21-111111111-222222222-333333333-1001",
      "--payload-root",
      "C:\\untrusted",
    ], "--faultline-user-sid")).toThrow(/arguments are invalid/i);
  });

  it("launches one bounded helper without forwarding enrollment material", async () => {
    let executable = "";
    let arguments_: readonly string[] = [];
    const execute: ElevationExecutor = (file, args, _options, callback) => {
      executable = file;
      arguments_ = args;
      callback(null);
    };
    const boundary = new WindowsEnrollmentPrivilegeBoundary(
      "C:\\Program Files\\Faultline\\Faultline.exe",
      true,
      "C:\\Windows",
      async () => "S-1-5-21-111111111-222222222-333333333-1001",
      "win32",
      execute,
    );

    await boundary.completeMachineScope();

    expect(executable).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    const encodedIndex = arguments_.indexOf("-EncodedCommand");
    const script = Buffer.from(
      arguments_[encodedIndex + 1]!,
      "base64",
    ).toString("utf16le");
    expect(script).toContain("--faultline-elevated-complete-machine");
    expect(script).toContain(
      "S-1-5-21-111111111-222222222-333333333-1001",
    );
    expect(script.match(/Start-Process/g)).toHaveLength(1);
    expect(script).not.toMatch(
      /pairing|setup_[A-Za-z0-9_-]+|token|payload|manifest/i,
    );
  });
});
