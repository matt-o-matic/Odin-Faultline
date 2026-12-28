import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";

export type MacosDirectoryRunner = (
  command: string,
  arguments_: readonly string[],
) => Promise<string>;

export type MacosHomeInspector = (
  path: string,
) => Promise<{ canonicalPath: string; ownerId: number; directory: boolean }>;

export function parseMacosUserId(arguments_: readonly string[]): number {
  const flag = "--faultline-user-id";
  const indexes = arguments_.flatMap((argument, index) =>
    argument === flag ? [index] : []);
  if (indexes.length !== 1) {
    throw new Error("The elevated macOS owning-user identifier is missing or ambiguous.");
  }
  const value = arguments_[indexes[0]! + 1];
  if (!value || !/^[1-9][0-9]{0,9}$/.test(value)) {
    throw new Error("The elevated macOS owning-user identifier is invalid.");
  }
  const userId = Number(value);
  if (!Number.isSafeInteger(userId) || userId > 2_147_483_647) {
    throw new Error("The elevated macOS owning-user identifier is invalid.");
  }
  return userId;
}

export function currentMacosUserId(
  platform: NodeJS.Platform = process.platform,
  getUserId: (() => number) | undefined = process.getuid,
): number {
  const userId = platform === "darwin" ? getUserId?.() : undefined;
  if (!userId || userId > 2_147_483_647) {
    throw new Error("macOS Intake authorization requires a logged-in non-root owner.");
  }
  return userId;
}

export async function faultlinePathsForMacosUser(
  userId: number,
  runner: MacosDirectoryRunner = runDirectoryCommand,
  inspect: MacosHomeInspector = inspectHome,
): Promise<FaultlinePlatformPaths> {
  const context = await resolveMacosUserContext(userId, runner, inspect);
  return faultlinePlatformPaths({ platform: "macos", home: context.home });
}

export async function resolveMacosUserHome(
  userId: number,
  runner: MacosDirectoryRunner = runDirectoryCommand,
  inspect: MacosHomeInspector = inspectHome,
): Promise<string> {
  return (await resolveMacosUserContext(userId, runner, inspect)).home;
}

export async function resolveMacosUserContext(
  userId: number,
  runner: MacosDirectoryRunner = runDirectoryCommand,
  inspect: MacosHomeInspector = inspectHome,
): Promise<{ userId: number; userName: string; home: string }> {
  parseMacosUserId(["--faultline-user-id", String(userId)]);
  const search = await runner(
    "/usr/bin/dscl",
    [".", "-search", "/Users", "UniqueID", String(userId)],
  );
  const matches = search.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (matches.length !== 1) {
    throw new Error("macOS did not resolve exactly one owning-user account.");
  }
  const account = /^([A-Za-z0-9._-]{1,255})\s+([0-9]+)$/.exec(matches[0]!);
  if (!account || Number(account[2]) !== userId) {
    throw new Error("macOS returned an invalid owning-user account.");
  }
  const record = await runner(
    "/usr/bin/dscl",
    [".", "-read", `/Users/${account[1]}`, "UniqueID", "NFSHomeDirectory"],
  );
  const values = new Map(
    record.split(/\r?\n/).flatMap((line) => {
      const match = /^([A-Za-z]+):\s*(.+)$/.exec(line.trim());
      return match ? [[match[1]!, match[2]!] as const] : [];
    }),
  );
  if (values.get("UniqueID") !== String(userId)) {
    throw new Error("macOS owning-user record changed during authorization.");
  }
  const home = values.get("NFSHomeDirectory") ?? "";
  if (!isAbsolute(home) || home === "/" || home.includes("\0")) {
    throw new Error("macOS returned an invalid owning-user home directory.");
  }
  const state = await inspect(resolve(home));
  if (!state.directory || state.ownerId !== userId) {
    throw new Error("macOS owning-user home ownership is invalid.");
  }
  return {
    userId,
    userName: account[1]!,
    home: state.canonicalPath,
  };
}

async function inspectHome(
  path: string,
): Promise<{ canonicalPath: string; ownerId: number; directory: boolean }> {
  const canonicalPath = await realpath(path);
  const info = await lstat(canonicalPath);
  return {
    canonicalPath,
    ownerId: info.uid,
    directory: info.isDirectory() && !info.isSymbolicLink(),
  };
}

async function runDirectoryCommand(
  command: string,
  arguments_: readonly string[],
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      command,
      [...arguments_],
      {
        maxBuffer: 128 * 1_024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          rejectRun(new Error("macOS could not resolve the owning-user account."));
          return;
        }
        resolveRun(stdout);
      },
    );
  });
}
