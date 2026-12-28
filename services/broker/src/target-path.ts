import { posix, win32 } from "node:path";
import type { AgentPlatform } from "@faultline/contracts";

type TargetOs = AgentPlatform["os"];

export function targetPathEquals(
  os: TargetOs,
  left: string,
  right: string,
): boolean {
  const path = implementation(os);
  const normalizedLeft = normalized(path, left);
  const normalizedRight = normalized(path, right);
  if (!normalizedLeft || !normalizedRight) return false;
  return os === "windows"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export function targetPathIsSafeAbsolute(
  os: TargetOs,
  value: string,
): boolean {
  return Boolean(normalized(implementation(os), value));
}

export function targetPathWithin(
  os: TargetOs,
  root: string,
  target: string,
): boolean {
  const path = implementation(os);
  const normalizedRoot = normalized(path, root);
  const normalizedTarget = normalized(path, target);
  if (!normalizedRoot || !normalizedTarget) return false;
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return relative === ""
    || (
      relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
    );
}

export function targetChildPath(
  os: TargetOs,
  root: string,
  child: string,
): string {
  const path = implementation(os);
  if (!safeAbsolute(path, root)) {
    throw new Error("The target source folder is not a normalized absolute path.");
  }
  if (!child || child === "." || child === ".."
    || child.includes("/") || child.includes("\\") || child.includes("\0")) {
    throw new Error("The target repository folder name is invalid.");
  }
  const normalizedRoot = normalized(path, root);
  if (!normalizedRoot) {
    throw new Error("The target source folder is not a normalized absolute path.");
  }
  const target = path.join(normalizedRoot, child);
  if (path.dirname(target) !== normalizedRoot) {
    throw new Error("The target repository path escapes its source folder.");
  }
  return target;
}

function implementation(os: TargetOs): typeof posix | typeof win32 {
  return os === "windows" ? win32 : posix;
}

function normalized(
  path: typeof posix | typeof win32,
  value: string,
): string | undefined {
  if (!safeAbsolute(path, value)) return undefined;
  const normalizedValue = path.normalize(value);
  const parsed = path.parse(normalizedValue);
  return normalizedValue === parsed.root
    ? normalizedValue
    : normalizedValue.replace(/[\\/]+$/, "");
}

function safeAbsolute(
  path: typeof posix | typeof win32,
  value: string,
): boolean {
  if (!value || value.includes("\0") || !path.isAbsolute(value)) return false;
  const parts = value.replace(/\\/g, "/").split("/");
  return !parts.includes("..");
}
