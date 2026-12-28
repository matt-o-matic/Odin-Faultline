import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  RepositoryDesiredStateSchema,
  type RepositoryDesiredState,
} from "@faultline/contracts";

export class IntakeDesiredStateStore {
  private readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  async load(): Promise<RepositoryDesiredState | undefined> {
    try {
      return RepositoryDesiredStateSchema.parse(
        JSON.parse(await readFile(this.path, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(
        `Persisted Intake desired state is invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  async save(state: RepositoryDesiredState): Promise<void> {
    const parsed = RepositoryDesiredStateSchema.parse(state);
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(parsed)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, this.path);
  }
}

export { IntakeDesiredStateStore as MonitorDesiredStateStore };
