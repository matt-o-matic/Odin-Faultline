import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export function loadOptionalProjectEnvironment(projectRoot: string): void {
  const loadEnvFile = (
    process as NodeJS.Process & {
      loadEnvFile?: (path?: string) => void;
    }
  ).loadEnvFile;
  if (!loadEnvFile) return;
  try {
    loadEnvFile(resolve(projectRoot, ".env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
}

export async function loadSecretEnvironment(name: string): Promise<void> {
  if (process.env[name]?.trim()) return;
  const path = process.env[`${name}_FILE`]?.trim();
  if (path) process.env[name] = (await readFile(path, "utf8")).trim();
}
