import { randomUUID } from "node:crypto";
import {
  chown,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { assertPathContained } from "@faultline/platform-paths";
import {
  validateDeviceUpdatePlan,
} from "./device-update-plan.js";
import {
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import type { LifecycleExecutionOptions } from "./lifecycle-execution.js";
import { executeLifecyclePlan } from "./lifecycle-execution.js";

interface MacosLifecycleRequest {
  schemaVersion: 1;
  operationId: string;
  planPath: string;
}

export async function enqueueMacosLifecycleRequest(
  record: DeviceInstallationRecord,
  operationId: string,
  planPath: string,
): Promise<void> {
  if (!/^upd_[A-Za-z0-9._-]{8,200}$/.test(operationId)) {
    throw new Error("The privileged lifecycle operation ID is invalid.");
  }
  const requestDirectory = requiredRequestDirectory(record);
  await mkdir(requestDirectory, { recursive: true, mode: 0o700 });
  const directory = await lstat(requestDirectory);
  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    throw new Error("The privileged lifecycle request directory is invalid.");
  }
  const requestPath = assertPathContained(
    resolve(requestDirectory, `${operationId}.json`),
    requestDirectory,
  );
  const request = {
    schemaVersion: 1,
    operationId,
    planPath: resolve(planPath),
  } satisfies MacosLifecycleRequest;
  if (await matchingQueuedRequest(requestPath, request, directory.uid)) return;
  const temporary = assertPathContained(
    resolve(requestDirectory, `.${operationId}.${randomUUID()}.tmp`),
    requestDirectory,
  );
  await writeFile(temporary, `${JSON.stringify(request, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  try {
    const temporaryMetadata = await lstat(temporary);
    if (temporaryMetadata.uid !== directory.uid) {
      if ((process.geteuid?.() ?? -1) !== 0) {
        throw new Error("The privileged lifecycle request owner is invalid.");
      }
      await chown(temporary, directory.uid, -1);
    }
    await lstat(requestPath).then(() => {
      throw new Error("A privileged lifecycle request is already queued.");
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rename(temporary, requestPath);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function matchingQueuedRequest(
  requestPath: string,
  expected: MacosLifecycleRequest,
  ownerUserId: number,
): Promise<boolean> {
  for (const candidate of [requestPath, `${requestPath}.running`]) {
    const metadata = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!metadata) continue;
    if (!metadata.isFile()
      || metadata.isSymbolicLink()
      || metadata.uid !== ownerUserId) {
      throw new Error("The queued privileged lifecycle request is invalid.");
    }
    const queued = validateRequest(
      JSON.parse(await readFile(candidate, "utf8")) as unknown,
    );
    if (queued.operationId !== expected.operationId
      || resolve(queued.planPath) !== expected.planPath) {
      throw new Error("A different privileged lifecycle request is already queued.");
    }
    return true;
  }
  return false;
}

export async function executeMacosLifecycleRequests(input: {
  requestDirectory: string;
  installationRecordPath: string;
  trust: LifecycleExecutionOptions["trust"];
  executePlan?: typeof executeLifecyclePlan;
  effectiveUserId?: number;
}): Promise<number> {
  if ((input.effectiveUserId ?? process.geteuid?.()) !== 0) {
    throw new Error("The macOS lifecycle helper must run as root.");
  }
  const recordPath = resolve(input.installationRecordPath);
  const record = await readInstallationRecord(recordPath);
  const requestDirectory = requiredRequestDirectory(record);
  if (resolve(input.requestDirectory) !== requestDirectory) {
    throw new Error("The lifecycle helper request directory does not match the installed Device.");
  }
  const machineRecordPath = resolve(record.paths.machine.config, "installation.json");
  if (recordPath !== machineRecordPath) {
    throw new Error("The lifecycle helper requires the machine installation record.");
  }
  const owner = await lstat(record.paths.user.root);
  if (!owner.isDirectory() || owner.isSymbolicLink() || owner.uid <= 0) {
    throw new Error("The installed macOS owning-user directory is invalid.");
  }
  const requestDirectoryMetadata = await lstat(requestDirectory);
  if (!requestDirectoryMetadata.isDirectory()
    || requestDirectoryMetadata.isSymbolicLink()
    || requestDirectoryMetadata.uid !== owner.uid) {
    throw new Error("The privileged lifecycle request directory is invalid.");
  }
  const canonicalRequestDirectory = await realpath(requestDirectory);
  const entries = (await readdir(requestDirectory))
    .filter((entry) =>
      /^upd_[A-Za-z0-9._-]{8,200}\.json(?:\.running)?$/.test(entry)
    )
    .sort((left, right) => {
      const operationOrder = left.replace(/\.running$/, "")
        .localeCompare(right.replace(/\.running$/, ""));
      if (operationOrder !== 0) return operationOrder;
      return left.endsWith(".running") ? -1 : 1;
    })
    .filter((entry, index, all) =>
      index === 0
      || entry.replace(/\.running$/, "")
        !== all[index - 1]!.replace(/\.running$/, "")
    )
    .sort()
    .slice(0, 16);
  let completed = 0;
  for (const entry of entries) {
    const requestPath = assertPathContained(
      resolve(requestDirectory, entry),
      requestDirectory,
    );
    const claimedPath = requestPath.endsWith(".running")
      ? requestPath
      : `${requestPath}.running`;
    if (claimedPath !== requestPath) await rename(requestPath, claimedPath);
    try {
      const requestMetadata = await lstat(claimedPath);
      if (!requestMetadata.isFile()
        || requestMetadata.isSymbolicLink()
        || requestMetadata.uid !== owner.uid
        || await realpath(claimedPath)
          !== resolve(canonicalRequestDirectory, basename(claimedPath))) {
        throw new Error("The privileged lifecycle request is invalid.");
      }
      const request = validateRequest(
        JSON.parse(await readFile(claimedPath, "utf8")) as unknown,
      );
      const requestedPlanPath = resolve(request.planPath);
      const operationRoot = resolve(dirname(record.statusPath), "updates", request.operationId);
      const pendingPlanPath = assertPathContained(
        resolve(operationRoot, "device-update.json"),
        operationRoot,
      );
      if (requestedPlanPath !== pendingPlanPath
        && requestedPlanPath !== `${pendingPlanPath}.running`) {
        throw new Error("The lifecycle request plan path is not the expected Device update path.");
      }
      const planPath = await existingPlanPath(requestedPlanPath);
      const planMetadata = await lstat(planPath);
      if (!planMetadata.isFile() || planMetadata.isSymbolicLink()) {
        throw new Error("The requested Device update plan is invalid.");
      }
      const plan = validateDeviceUpdatePlan(
        JSON.parse(await readFile(planPath, "utf8")) as unknown,
      );
      if (plan.operationId !== request.operationId
        || resolve(plan.installationRecordPath) !== machineRecordPath
        || resolve(plan.stagedRoot) !== resolve(operationRoot, "payload")
        || resolve(plan.statePath) !== resolve(`${record.statusPath}.release.json`)
        || plan.previousVersion !== record.releaseVersion) {
        throw new Error("The lifecycle request does not match the installed Device.");
      }
      await (input.executePlan ?? executeLifecyclePlan)(planPath, {
        trust: input.trust,
      });
      completed += 1;
    } finally {
      await unlink(claimedPath).catch(() => undefined);
    }
  }
  return completed;
}

async function existingPlanPath(requestedPath: string): Promise<string> {
  if (await lstat(requestedPath).then(() => true).catch(() => false)) {
    return requestedPath;
  }
  const running = requestedPath.endsWith(".running")
    ? requestedPath
    : `${requestedPath}.running`;
  if (await lstat(running).then(() => true).catch(() => false)) return running;
  throw new Error("The requested Device update plan is unavailable.");
}

function requiredRequestDirectory(record: DeviceInstallationRecord): string {
  if (record.paths.platform !== "macos"
    || !record.lifecycleRequestDirectory) {
    throw new Error("The installed Device has no privileged macOS lifecycle helper.");
  }
  const expected = resolve(record.paths.machine.data, "lifecycle-requests");
  if (resolve(record.lifecycleRequestDirectory) !== expected) {
    throw new Error("The installed lifecycle request directory is invalid.");
  }
  return expected;
}

function validateRequest(input: unknown): MacosLifecycleRequest {
  if (!input || typeof input !== "object") {
    throw new Error("The privileged lifecycle request is invalid.");
  }
  const request = input as Partial<MacosLifecycleRequest>;
  if (request.schemaVersion !== 1
    || typeof request.operationId !== "string"
    || !/^upd_[A-Za-z0-9._-]{8,200}$/.test(request.operationId)
    || typeof request.planPath !== "string") {
    throw new Error("The privileged lifecycle request is invalid.");
  }
  return request as MacosLifecycleRequest;
}
