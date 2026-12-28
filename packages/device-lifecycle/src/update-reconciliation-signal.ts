import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  watch as watchFileSystem,
} from "node:fs";
import {
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  readInstallationRecord,
} from "./installation-record.js";

interface UpdateReconciliationRequest {
  schemaVersion: 1;
  requestId: string;
  requestedAt: string;
}

export async function requestDeviceUpdateReconciliation(
  installationRecordPath: string,
): Promise<string> {
  const record = await readInstallationRecord(installationRecordPath);
  const path = reconciliationPath(record.statusPath);
  const request: UpdateReconciliationRequest = {
    schemaVersion: 1,
    requestId: `reconcile_${randomUUID().replaceAll("-", "")}`,
    requestedAt: new Date().toISOString(),
  };
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(request, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
  return request.requestId;
}

export class UpdateReconciliationSignal {
  private lastRequestId?: string;

  constructor(private readonly statusPath: string) {}

  async consumeIfNew(): Promise<boolean> {
    const request = await readFile(reconciliationPath(this.statusPath), "utf8")
      .then((value) => validateRequest(JSON.parse(value)))
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
    if (!request || request.requestId === this.lastRequestId) return false;
    this.lastRequestId = request.requestId;
    return true;
  }

  watch(
    onRequest: () => void,
    onError: (error: Error) => void = () => undefined,
  ): () => void {
    const path = reconciliationPath(this.statusPath);
    const filename = basename(path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let pending: ReturnType<typeof setTimeout> | undefined;
    const watcher = watchFileSystem(dirname(path), (_event, changed) => {
      if (changed?.toString() !== filename) return;
      if (pending) clearTimeout(pending);
      pending = setTimeout(onRequest, 50);
      pending.unref();
    });
    watcher.on("error", onError);
    return () => {
      if (pending) clearTimeout(pending);
      watcher.close();
    };
  }
}

function reconciliationPath(statusPath: string): string {
  return `${resolve(statusPath)}.update-request.json`;
}

function validateRequest(input: unknown): UpdateReconciliationRequest {
  if (!input || typeof input !== "object") {
    throw new Error("Local update reconciliation request is invalid.");
  }
  const request = input as Partial<UpdateReconciliationRequest>;
  if (request.schemaVersion !== 1
    || typeof request.requestId !== "string"
    || !/^reconcile_[a-f0-9]{32}$/.test(request.requestId)
    || typeof request.requestedAt !== "string"
    || Number.isNaN(Date.parse(request.requestedAt))) {
    throw new Error("Local update reconciliation request is invalid.");
  }
  return request as UpdateReconciliationRequest;
}
