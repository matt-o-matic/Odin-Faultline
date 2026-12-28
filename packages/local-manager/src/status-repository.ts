import { randomUUID } from "node:crypto";
import {
  chown,
  lstat,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  LocalDeviceStatusProjectionSchema,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";

export class LocalStatusRepository {
  readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  async read(): Promise<LocalDeviceStatusProjection | undefined> {
    try {
      return LocalDeviceStatusProjectionSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async write(status: LocalDeviceStatusProjection): Promise<void> {
    const safe = LocalDeviceStatusProjectionSchema.parse(status);
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(safe, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await inheritFilesystemOwner(this.path, temporary);
    await rename(temporary, this.path);
  }
}

async function inheritFilesystemOwner(
  target: string,
  temporary: string,
): Promise<void> {
  if (process.platform === "win32") return;
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const owner = existing ?? await lstat(dirname(target));
  await chown(temporary, owner.uid, owner.gid);
}
