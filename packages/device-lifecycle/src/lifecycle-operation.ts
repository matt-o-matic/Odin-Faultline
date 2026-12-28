import { execFile } from "node:child_process";
import {
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { assertPathContained } from "@faultline/platform-paths";
import {
  removeFaultlineOwnedRoot,
  verifyFaultlineOwnedRoot,
} from "./owned-paths.js";

const executeFile = promisify(execFile);

export async function validateOwnedLifecycleOperation(input: {
  claimedPath: string;
  operationId: string;
  stagedRoot: string;
  statePath: string;
  stateRoot?: string;
  operationLabel: string;
}): Promise<void> {
  const root = resolve(dirname(input.claimedPath));
  const parent = resolve(root, "..");
  assertPathContained(input.claimedPath, root);
  if (!await verifyFaultlineOwnedRoot(
    root,
    parent,
    "lifecycle-state",
    input.operationId,
  )) {
    throw new Error(
      `${input.operationLabel} plan is outside its exact Faultline-owned operation root.`,
    );
  }
  assertPathContained(input.stagedRoot, root);
  assertPathContained(input.statePath, input.stateRoot ?? root);
}

export async function claimLifecycleExecutionLock(
  claimedPath: string,
): Promise<string | undefined> {
  const lock = `${resolve(claimedPath)}.lock`;
  try {
    await createLock(lock);
    return lock;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owner = resolve(lock, "owner");
    const metadata = await stat(owner).catch(() => undefined);
    const pid = Number(await readFile(owner, "utf8").catch(() => "0"));
    if (
      metadata
      && Date.now() - metadata.mtimeMs <= 30 * 60_000
      && pid > 0
      && processAlive(pid)
    ) {
      return undefined;
    }
    await rm(lock, { recursive: true, force: true });
    await createLock(lock);
    return lock;
  }
}

export async function releaseLifecycleExecutionLock(
  lock: string,
): Promise<void> {
  await rm(resolve(lock), { recursive: true, force: true });
}

export async function removeOwnedLifecycleOperation(
  operationRoot: string,
  operationId: string,
): Promise<boolean> {
  const root = resolve(operationRoot);
  return removeFaultlineOwnedRoot(
    root,
    resolve(root, ".."),
    "lifecycle-state",
    operationId,
  );
}

export async function runManagerSelfCheck(
  nodePath: string,
  managerPath: string,
): Promise<void> {
  await executeFile(nodePath, [managerPath, "--self-check"], {
    windowsHide: true,
  });
}

async function createLock(lock: string): Promise<void> {
  await mkdir(lock);
  await writeFile(resolve(lock, "owner"), `${process.pid}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
