import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { posix } from "node:path";
import {
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";

export interface LinuxOwnerContext {
  userId: number;
  paths: FaultlinePlatformPaths;
}

export type LinuxAccountRunner = (
  executable: string,
  arguments_: readonly string[],
) => Promise<string>;

export type LinuxHomeInspector = (
  path: string,
) => Promise<{
  canonicalPath: string;
  ownerId: number;
  directory: boolean;
}>;

export function currentLinuxOwner(
  platform: NodeJS.Platform = process.platform,
  identity: () => { uid: number; homedir: string } = userInfo,
): LinuxOwnerContext {
  if (platform !== "linux") {
    throw new Error("Linux owning-user identity is unavailable on this platform.");
  }
  const owner = identity();
  validateLinuxUserId(owner.uid);
  if (owner.uid === 0) {
    throw new Error(
      "Run the Faultline installer as the owning user, not with sudo. "
      + "It will request sudo only if Intake is authorized.",
    );
  }
  return {
    userId: owner.uid,
    paths: faultlinePathsForLinuxHome(owner.homedir, owner.uid),
  };
}

export async function faultlinePathsForLinuxUser(
  userId: number,
  runner: LinuxAccountRunner = runAccountCommand,
  inspect: LinuxHomeInspector = inspectHome,
): Promise<FaultlinePlatformPaths> {
  validateLinuxUserId(userId);
  if (userId === 0) {
    throw new Error("The Linux owning user cannot be root.");
  }
  const account = await runner("/usr/bin/getent", ["passwd", String(userId)]);
  const rows = account.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (rows.length !== 1) {
    throw new Error("Linux did not resolve exactly one owning-user account.");
  }
  const fields = rows[0]!.split(":");
  if (fields.length !== 7 || Number(fields[2]) !== userId) {
    throw new Error("Linux returned an invalid owning-user account.");
  }
  const home = fields[5] ?? "";
  if (!posix.isAbsolute(home) || home === "/" || home.includes("\0")) {
    throw new Error("Linux returned an invalid owning-user home directory.");
  }
  const state = await inspect(posix.resolve(home));
  if (!state.directory || state.ownerId !== userId) {
    throw new Error("Linux owning-user home ownership is invalid.");
  }
  return faultlinePathsForLinuxHome(state.canonicalPath, userId);
}

export function validateLinuxUserId(value: number): number {
  if (!Number.isSafeInteger(value)
    || value < 0
    || value > 2_147_483_647) {
    throw new Error("The Linux owning-user identifier is invalid.");
  }
  return value;
}

function faultlinePathsForLinuxHome(
  homeInput: string,
  userId: number,
): FaultlinePlatformPaths {
  const home = posix.resolve(homeInput);
  if (!posix.isAbsolute(home) || home === "/" || home.includes("\0")) {
    throw new Error("The Linux owning-user home directory is invalid.");
  }
  return faultlinePlatformPaths({
    platform: "linux",
    home,
    xdgDataHome: posix.join(home, ".local", "share"),
    xdgConfigHome: posix.join(home, ".config"),
    xdgStateHome: posix.join(home, ".local", "state"),
    xdgRuntimeDir: `/run/user/${userId}`,
  });
}

async function inspectHome(
  path: string,
): Promise<{
  canonicalPath: string;
  ownerId: number;
  directory: boolean;
}> {
  const canonicalPath = await realpath(path);
  const info = await lstat(canonicalPath);
  return {
    canonicalPath,
    ownerId: info.uid,
    directory: info.isDirectory() && !info.isSymbolicLink(),
  };
}

async function runAccountCommand(
  executable: string,
  arguments_: readonly string[],
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      executable,
      [...arguments_],
      {
        timeout: 10_000,
        maxBuffer: 32 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          rejectRun(new Error("Linux could not resolve the owning-user account."));
          return;
        }
        resolveRun(stdout);
      },
    );
  });
}
