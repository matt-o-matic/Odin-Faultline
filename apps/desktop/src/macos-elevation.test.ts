import { describe, expect, it, vi } from "vitest";
import { MacosEnrollmentPrivilegeBoundary } from "./macos-elevation.js";

describe("macOS enrollment privilege boundary", () => {
  it("uses one fixed Authorization Services operation with only the owning uid", async () => {
    const execute = vi.fn((
      _executable: string,
      _arguments: readonly string[],
      _options: { timeout: number; windowsHide: boolean },
      callback: (error: Error | null) => void,
    ) => callback(null));
    const narrate = vi.fn(async () => undefined);
    const boundary = new MacosEnrollmentPrivilegeBoundary(
      true,
      "darwin",
      () => 501,
      execute,
      undefined,
      narrate,
    );
    expect(boundary.requiresElevation(["developer"])).toBe(false);
    expect(boundary.requiresElevation(["developer", "intake"])).toBe(true);
    expect(boundary.requiresOwningUserAuthorization()).toBe(true);
    await boundary.completeMachineScope();

    expect(execute).toHaveBeenCalledOnce();
    const [command, arguments_, options] = execute.mock.calls[0]!;
    expect(command).toBe("/usr/bin/osascript");
    expect(options).toEqual({ timeout: 30 * 60_000, windowsHide: true });
    expect(arguments_).toHaveLength(2);
    expect(arguments_[0]).toBe("-e");
    expect(arguments_[1]).toContain(
      "'/Applications/Faultline.app/Contents/MacOS/Faultline'",
    );
    expect(arguments_[1]).toContain("'--faultline-elevated-complete-machine'");
    expect(arguments_[1]).toContain("'--faultline-user-id' '501'");
    expect(arguments_[1]).not.toMatch(/pair|token|secret|payload|role|command/i);
    expect(narrate.mock.calls).toEqual([
      [expect.objectContaining({
        presentation: "persistent",
        affectedServices: ["Intake service"],
      })],
      [undefined],
    ]);
  });

  it("returns a generic failure when authorization is declined", async () => {
    const boundary = new MacosEnrollmentPrivilegeBoundary(
      true,
      "darwin",
      () => 501,
      (_executable, _arguments, _options, callback) =>
        callback(new Error("user canceled with sensitive platform detail")),
    );
    await expect(boundary.cancelMachineScope())
      .rejects.toThrow("macOS did not complete the administrator-authorized Intake setup.");
  });

  it("refuses development, non-macOS, and relocated-manager elevation", async () => {
    await expect(new MacosEnrollmentPrivilegeBoundary(
      false,
      "darwin",
      () => 501,
    ).completeMachineScope()).rejects.toThrow(/signed packaged/i);
    await expect(new MacosEnrollmentPrivilegeBoundary(
      true,
      "win32",
      () => 501,
    ).completeMachineScope()).rejects.toThrow(/signed packaged/i);
    await expect(new MacosEnrollmentPrivilegeBoundary(
      true,
      "darwin",
      () => 501,
      undefined,
      "/tmp/Faultline",
    ).completeMachineScope()).rejects.toThrow(/signed packaged/i);
  });
});
