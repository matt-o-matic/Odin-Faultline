import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

type RenameFile = (source: string, destination: string) => Promise<void>;

const TRANSIENT_RENAME_ERRORS = new Set(["EACCES", "EBUSY", "EPERM"]);
const RETRY_DELAYS_MS = [20, 40, 80, 160, 320, 640];

export async function replaceFileAtomically(
  source: string,
  destination: string,
  renameFile: RenameFile = rename,
  wait: (milliseconds: number) => Promise<unknown> = delay,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFile(source, destination);
      return;
    } catch (error) {
      const code = fileErrorCode(error);
      const retryDelay = RETRY_DELAYS_MS[attempt];
      if (!code || !TRANSIENT_RENAME_ERRORS.has(code) || retryDelay === undefined) {
        throw error;
      }
      await wait(retryDelay);
    }
  }
}

function fileErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}
