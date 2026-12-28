import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readlink,
  rename,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  assertPathContained,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";

export interface LinuxCommandLink {
  path: string;
  target: string;
}

export function linuxCommandPath(paths: FaultlinePlatformPaths): string {
  if (paths.platform !== "linux") {
    throw new Error("The terminal command link is available only on Linux.");
  }
  const bin = paths.user.bin;
  if (!bin) {
    throw new Error(
      "The installed Device record does not declare its Linux command directory.",
    );
  }
  return assertPathContained(resolve(bin, "faultline"), resolve(bin));
}

export async function inspectLinuxCommandLink(
  paths: FaultlinePlatformPaths,
): Promise<LinuxCommandLink | undefined> {
  if (paths.platform !== "linux" || !paths.user.bin) return undefined;
  const path = linuxCommandPath(paths);
  const metadata = await lstat(path).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!metadata) return undefined;
  if (!metadata.isSymbolicLink()) {
    throw new Error(
      "The Linux Faultline command path exists but is not a managed symbolic link.",
    );
  }
  const target = resolve(dirname(path), await readlink(path));
  const releases = resolve(paths.user.developerInstall, "releases");
  assertPathContained(target, releases);
  if (!/[\\/]bin[\\/]faultline$/.test(target)) {
    throw new Error(
      "The Linux Faultline command link does not target a signed release launcher.",
    );
  }
  return { path, target };
}

export async function installLinuxCommandLink(
  paths: FaultlinePlatformPaths,
  signedLauncherPath: string,
): Promise<void> {
  if (paths.platform !== "linux") return;
  const releases = resolve(paths.user.developerInstall, "releases");
  const target = assertPathContained(resolve(signedLauncherPath), releases);
  if (!/[\\/]bin[\\/]faultline$/.test(target)) {
    throw new Error(
      "The Linux command target is not the signed release launcher.",
    );
  }
  const path = linuxCommandPath(paths);
  const existing = await inspectLinuxCommandLink(paths);
  if (existing?.target === target) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await symlink(target, temporary, "file");
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(ignoreMissing);
  }
}

export async function removeLinuxCommandLink(
  paths: FaultlinePlatformPaths,
  expectedTarget?: string,
): Promise<void> {
  if (paths.platform !== "linux") return;
  const existing = await inspectLinuxCommandLink(paths);
  if (!existing) return;
  if (expectedTarget && existing.target !== resolve(expectedTarget)) return;
  await unlink(existing.path);
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
