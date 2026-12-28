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
  DeviceReleaseStateSchema,
  canTransitionDeviceRelease,
  type DeviceReleaseState,
} from "@faultline/contracts";

export class DeviceReleaseStateRepository {
  readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  async read(): Promise<DeviceReleaseState | undefined> {
    try {
      return DeviceReleaseStateSchema.parse(
        JSON.parse(await readFile(this.path, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async write(state: DeviceReleaseState): Promise<DeviceReleaseState> {
    const validated = DeviceReleaseStateSchema.parse(state);
    const prior = await this.read();
    if (prior
      && prior.desiredVersion === validated.desiredVersion
      && prior.state !== validated.state
      && !canTransitionDeviceRelease(prior.state, validated.state)) {
      throw new Error(
        `Invalid Device release transition ${prior.state} -> ${validated.state}.`,
      );
    }
    await atomicWrite(this.path, validated);
    return validated;
  }

  async replace(state: DeviceReleaseState): Promise<DeviceReleaseState> {
    const validated = DeviceReleaseStateSchema.parse(state);
    await atomicWrite(this.path, validated);
    return validated;
  }
}

async function atomicWrite(path: string, value: DeviceReleaseState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    const existing = await lstat(path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    const owner = existing ?? await lstat(dirname(path));
    const temporaryOwner = await lstat(temporary);
    if (process.geteuid?.() === 0 && temporaryOwner.uid !== owner.uid) {
      await chown(temporary, owner.uid, owner.gid);
    }
  }
  await rename(temporary, path);
}
