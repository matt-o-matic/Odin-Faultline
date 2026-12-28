import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertPathContained } from "@faultline/platform-paths";

export type OwnedRootKind =
  | "release"
  | "developer-data"
  | "intake-data"
  | "device-data"
  | "installer-data"
  | "installer-ownership"
  | "platform-crypto"
  | "worktree"
  | "lifecycle-state";

interface OwnedRootMarker {
  schemaVersion: 1;
  product: "faultline";
  kind: OwnedRootKind;
  root: string;
  ownerId: string;
  createdAt: string;
}

const markerName = ".faultline-owned-root.json";

export async function ensureFaultlineOwnedRoot(
  root: string,
  allowedParent: string,
  kind: OwnedRootKind,
  ownerId: string,
): Promise<string> {
  const configuredParent = resolve(allowedParent);
  const configuredTarget = assertPathContained(resolve(root), configuredParent);
  const targetStat = await lstat(configuredTarget).catch(() => undefined);
  if (targetStat?.isSymbolicLink()) throw new Error("Faultline-owned root cannot be a symbolic link or reparse point.");
  if (!targetStat) await mkdir(configuredTarget, { recursive: true });
  const actualParent = await realpath(configuredParent);
  const target = await realpath(configuredTarget);
  assertPathContained(target, actualParent);
  const markerPath = resolve(target, markerName);
  const existing = await readMarker(markerPath);
  if (existing) {
    validateMarker(existing, target, kind, ownerId);
    return target;
  }
  const entries = await readdir(target);
  if (entries.length) {
    throw new Error(`Refusing to claim non-empty unmarked directory as Faultline-owned: ${target}`);
  }
  const marker: OwnedRootMarker = {
    schemaVersion: 1,
    product: "faultline",
    kind,
    root: target,
    ownerId,
    createdAt: new Date().toISOString(),
  };
  await atomicWrite(markerPath, marker);
  return target;
}

export async function removeFaultlineOwnedRoot(
  root: string,
  allowedParent: string,
  kind: OwnedRootKind,
  ownerId?: string,
): Promise<boolean> {
  const target = assertPathContained(resolve(root), resolve(allowedParent));
  const targetStat = await lstat(target).catch(() => undefined);
  if (!targetStat) return false;
  if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) {
    throw new Error("Refusing to remove a Faultline root that is not a real directory.");
  }
  const actualParent = await realpath(resolve(allowedParent));
  const actualTarget = await realpath(target);
  assertPathContained(actualTarget, actualParent);
  const marker = await readMarker(resolve(actualTarget, markerName));
  if (!marker) throw new Error("Refusing to remove an unmarked directory.");
  validateMarker(marker, actualTarget, kind, ownerId);
  await rm(actualTarget, { recursive: true, force: false });
  return true;
}

export async function verifyFaultlineOwnedRoot(
  root: string,
  allowedParent: string,
  kind: OwnedRootKind,
  ownerId?: string,
): Promise<boolean> {
  try {
    const target = assertPathContained(resolve(root), resolve(allowedParent));
    const actualParent = await realpath(resolve(allowedParent));
    const actualTarget = await realpath(target);
    assertPathContained(actualTarget, actualParent);
    const marker = await readMarker(resolve(actualTarget, markerName));
    if (!marker) return false;
    validateMarker(marker, actualTarget, kind, ownerId);
    return true;
  } catch {
    return false;
  }
}

async function readMarker(path: string): Promise<OwnedRootMarker | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as OwnedRootMarker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function validateMarker(
  marker: OwnedRootMarker,
  root: string,
  kind: OwnedRootKind,
  ownerId?: string,
): void {
  if (marker.schemaVersion !== 1 || marker.product !== "faultline"
    || marker.kind !== kind || resolve(marker.root) !== resolve(root)
    || !marker.ownerId || (ownerId && marker.ownerId !== ownerId)) {
    throw new Error("Faultline-owned root marker does not match the requested cleanup target.");
  }
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}
