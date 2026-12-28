import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureDeveloperShellEnvironment,
  initializeDeveloperEnvironment,
} from "./developer-environment.js";

const execute = promisify(execFile);
const roots: string[] = [];
const childPids: number[] = [];

afterEach(async () => {
  for (const pid of childPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("developer shell environment", () => {
  const macos = existsSync("/bin/zsh") ? it : it.skip;
  macos("loads macOS zsh startup configuration for direct tool execution", async () => {
    const root = await fixtureHome();
    await writeFile(join(root, ".zprofile"), 'export BUN_INSTALL="$HOME/.bun"\n');
    await writeFile(join(root, ".zshrc"), [
      'export PATH="relative:$HOME/tool-bin:$PATH"',
      'export JAVA_HOME="$HOME/jdk"',
      'export FAULTLINE_FIXTURE_SECRET="do-not-import"',
      'printf "startup noise\\n"',
      "",
    ].join("\n"));
    const target: NodeJS.ProcessEnv = {};

    const observation = await initializeDeveloperEnvironment({
      platform: "darwin",
      account: {
        username: "fixture",
        homedir: root,
        shell: "/bin/zsh",
      },
      target,
    });

    expect(observation).toMatchObject({
      status: "applied",
      shell: "zsh",
    });
    expect(target.PATH?.split(":")[0]).toBe(join(root, "tool-bin"));
    expect(target.PATH?.split(":")).not.toContain("relative");
    expect(target.JAVA_HOME).toBe(join(root, "jdk"));
    expect(target.BUN_INSTALL).toBe(join(root, ".bun"));
    expect(target).not.toHaveProperty("FAULTLINE_FIXTURE_SECRET");
    await expect(execute("fixture-tool", ["macos"], {
      env: target,
      timeout: 2_000,
    })).resolves.toMatchObject({ stdout: "macos\n" });
  });

  it("bounds a stuck shell probe and reaps its child process", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-developer-shell-"));
    roots.push(root);
    const shell = join(root, "hanging-shell");
    await writeFile(shell, [
      "#!/bin/sh",
      "sleep 60 &",
      "child=$!",
      'printf "%s\\n" "$child" > "$HOME/child.pid"',
      'wait "$child"',
      "",
    ].join("\n"));
    await chmod(shell, 0o755);

    await expect(captureDeveloperShellEnvironment({
      platform: "linux",
      account: {
        username: "fixture",
        homedir: root,
        shell,
      },
      timeoutMs: 1_000,
    })).rejects.toThrow("timed out");

    const childPid = Number((await readFile(join(root, "child.pid"), "utf8")).trim());
    childPids.push(childPid);
    await expect(waitForExit(childPid)).resolves.toBeUndefined();
    childPids.pop();
  });

  it("allows a valid shell probe to finish after ten seconds by default", async () => {
    vi.useFakeTimers();
    try {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 999_999,
        stdout,
        stderr,
        kill: vi.fn(),
      }) as unknown as ChildProcess;
      const captured = captureDeveloperShellEnvironment({
        platform: "darwin",
        account: {
          username: "fixture",
          homedir: "/Users/fixture",
          shell: "/bin/zsh",
        },
        launch: vi.fn(() => child) as unknown as typeof spawn,
      });
      stdout.write(
        "\0FAULTLINE_DEVELOPER_ENVIRONMENT\0PATH=/usr/bin:/bin\0",
      );
      setTimeout(() => {
        child.emit("exit", 0);
        stdout.end();
        stderr.end();
        child.emit("close", 0);
      }, 10_001);

      await vi.advanceTimersByTimeAsync(10_001);

      await expect(captured).resolves.toEqual({
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/zsh",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

async function fixtureHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-developer-environment-"));
  roots.push(root);
  const tools = join(root, "tool-bin");
  await mkdir(tools);
  const child = join(tools, "fixture-child");
  await writeFile(child, [
    "#!/bin/sh",
    'printf "%s\\n" "$1"',
    "",
  ].join("\n"));
  await chmod(child, 0o755);
  const executable = join(tools, "fixture-tool");
  await writeFile(executable, [
    "#!/bin/sh",
    'fixture-child "$1"',
    "",
  ].join("\n"));
  await chmod(executable, 0o755);
  return root;
}

async function waitForExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error(`Child process ${pid} remained after the shell probe ended.`);
}
