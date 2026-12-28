import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { StagedEmergencyCleanup } from "@faultline/device-lifecycle";
import {
  DesktopLifecycleLauncher,
  type CleanupElevationExecutor,
} from "./cleanup-launcher.js";

describe("DesktopLifecycleLauncher", () => {
  it("narrates exactly one Mac prompt before waiting for hardware record synchronization", async () => {
    const calls: string[] = [];
    const execute = vi.fn((_file, _args, _options, callback) => {
      calls.push("execute");
      callback(null);
    }) as CleanupElevationExecutor;
    const narrate = vi.fn(async (value) => { calls.push(value ? "narrate" : "clear"); });
    const launcher = new DesktopLifecycleLauncher("darwin", undefined, execute, undefined, narrate);
    await launcher.hardwareUpgrade(staged(true));
    expect(calls).toEqual(["narrate", "execute", "clear"]);
    expect(execute).toHaveBeenCalledOnce();
    expect(narrate).toHaveBeenCalledWith(expect.objectContaining({
      reason: expect.stringContaining("exactly 1 macOS administrator prompt"),
      affectedServices: [],
    }));
    const args = vi.mocked(execute).mock.calls[0]![1];
    expect(args[1]).toContain("with administrator privileges");
    expect(args[1]).not.toContain("nohup");
    expect(args[1]).not.toContain("launchctl");
  });

  it("does not execute a hardware update if narration is cancelled", async () => {
    const execute = vi.fn() as CleanupElevationExecutor;
    const launcher = new DesktopLifecycleLauncher("darwin", undefined, execute, undefined, async (value) => {
      if (value) throw new Error("cancelled");
    });
    await expect(launcher.hardwareUpgrade(staged(true))).rejects.toThrow("cancelled");
    expect(execute).not.toHaveBeenCalled();
  });
  it("launches user cleanup detached with no inherited credential environment", async () => {
    const child = new EventEmitter() as EventEmitter & {
      unref: ReturnType<typeof vi.fn>;
    };
    child.unref = vi.fn();
    const spawn = vi.fn((
      _command: string,
      _arguments: readonly string[],
      _options: import("node:child_process").SpawnOptions,
    ) => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    const launcher = new DesktopLifecycleLauncher(
      "win32",
      "C:\\Windows",
      vi.fn() as CleanupElevationExecutor,
      spawn as unknown as typeof import("node:child_process").spawn,
    );

    await launcher.launch(staged(false));

    expect(spawn).toHaveBeenCalledWith(
      "C:\\Faultline\\node.exe",
      [
        "C:\\Faultline\\lifecycle.js",
        "C:\\Faultline\\owned\\plan.json",
      ],
      expect.objectContaining({
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      }),
    );
    expect(child.unref).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]![2].env).not.toHaveProperty("OPENAI_API_KEY");
  });

  it("uses one hidden UAC launch for fixed Windows Intake cleanup", async () => {
    const execute = vi.fn((
      _executable,
      _arguments,
      _options,
      callback,
    ) => callback(null)) as CleanupElevationExecutor;
    const narrate = vi.fn(async () => undefined);
    const launcher = new DesktopLifecycleLauncher(
      "win32",
      "C:\\Windows",
      execute,
      undefined,
      narrate,
    );

    await launcher.launch(staged(true));

    expect(execute).toHaveBeenCalledOnce();
    const [executable, arguments_, options] = vi.mocked(execute).mock.calls[0]!;
    expect(executable).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(arguments_).toEqual(expect.arrayContaining([
      "-NonInteractive",
      "-EncodedCommand",
    ]));
    expect(options).toMatchObject({ windowsHide: true });
    const encoded = arguments_[arguments_.indexOf("-EncodedCommand") + 1]!;
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    expect(script).toContain("-Verb RunAs");
    expect(script).toContain("-WindowStyle Hidden");
    expect(script).toContain("C:\\Faultline\\lifecycle.js");
    expect(script).toContain("C:\\Faultline\\owned\\plan.json");
    expect(narrate.mock.calls).toEqual([
      [expect.objectContaining({
        presentation: "confirmation",
        affectedServices: ["Developer service", "Intake service"],
      })],
      [undefined],
    ]);
  });

  it("uses macOS administrator authorization without arbitrary shell input", async () => {
    const execute = vi.fn((
      _executable,
      _arguments,
      _options,
      callback,
    ) => callback(null)) as CleanupElevationExecutor;
    const launcher = new DesktopLifecycleLauncher(
      "darwin",
      "/unused",
      execute,
    );
    const input = {
      ...staged(true),
      runtimeExecutable: "/Library/Application Support/Faultline/node",
      lifecycleExecutable:
        "/Library/Application Support/Faultline/lifecycle.js",
      planPath:
        "/Users/o'wner/Library/\"plan\"; touch /tmp/faultline-pwned; $(id) \\.json",
    };

    await launcher.launch(input);

    const [executable, arguments_] = vi.mocked(execute).mock.calls[0]!;
    expect(executable).toBe("/usr/bin/osascript");
    const script = /^do shell script "((?:[^"\\]|\\.)*)" with administrator privileges$/u
      .exec(arguments_[1]!);
    expect(script).not.toBeNull();
    const command = script![1]!.replace(/\\(.)/gu, "$1");
    const prefix = "/usr/bin/nohup ";
    const suffix = " >/dev/null 2>&1 &";
    expect(command.startsWith(prefix)).toBe(true);
    expect(command.endsWith(suffix)).toBe(true);
    if (process.platform !== "win32") {
      const words = execFileSync("/bin/sh", [
        "-c",
        `printf '%s\\n' ${command.slice(prefix.length, -suffix.length)}`,
      ], { encoding: "utf8" });
      expect(words.split("\n").slice(0, -1)).toEqual([
        input.runtimeExecutable,
        input.lifecycleExecutable,
        input.planPath,
      ]);
    }
  });

  it("waits for privileged repair and propagates its exit status", async () => {
    const execute = vi.fn((
      _executable,
      _arguments,
      _options,
      callback,
    ) => callback(null)) as CleanupElevationExecutor;
    const launcher = new DesktopLifecycleLauncher(
      "win32",
      "C:\\Windows",
      execute,
    );

    await launcher.repair({
      runtimeExecutable: "C:\\Faultline\\node.exe",
      lifecycleExecutable: "C:\\Faultline\\lifecycle.js",
      planPath: "C:\\Faultline\\repair\\plan.json.running",
      roles: ["developer", "intake"],
    });

    const arguments_ = vi.mocked(execute).mock.calls[0]![1];
    const encoded = arguments_[arguments_.indexOf("-EncodedCommand") + 1]!;
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    expect(script).toContain("-Wait");
    expect(script).toContain("$process.ExitCode");
  });
});

function staged(requiresElevation: boolean): StagedEmergencyCleanup {
  return {
    operationId: "local_test",
    planPath: "C:\\Faultline\\owned\\plan.json",
    lifecycleExecutable: "C:\\Faultline\\lifecycle.js",
    runtimeExecutable: "C:\\Faultline\\node.exe",
    roles: requiresElevation ? ["developer", "intake"] : ["developer"],
    requiresElevation,
  };
}
