import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export async function lockInstallationRecord(path: string): Promise<FileHandle | undefined> {
  if (process.platform !== "darwin") return undefined;
  const lockPath = `${path}.mutation-lock`;
  const owner = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return lstat(dirname(path));
  });
  let file: FileHandle;
  try {
    file = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      await file.chown(owner.uid, owner.gid);
    } catch (error) { await file.close(); throw error; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    file = await open(lockPath, constants.O_RDWR | constants.O_NOFOLLOW);
  }
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.uid !== owner.uid || metadata.gid !== owner.gid || (metadata.mode & 0o077) !== 0) {
      throw new Error("Installation record lock permissions are invalid.");
    }
    // flock is retained by this open descriptor after lockf exits, and released on process exit.
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/usr/bin/lockf", ["-s", "-t", "10", "3"], {
        stdio: ["ignore", "ignore", "ignore", file.fd],
        env: {},
      });
      child.once("error", () => reject(new Error("The installation record lock could not start.")));
      child.once("exit", (code) => code === 0 ? resolve()
        : reject(new Error("Another operation is updating the installation record. Retry when it finishes.")));
    });
    return file;
  } catch (error) { await file.close(); throw error; }
}
