import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

interface FileRecord {
  size: number;
  sha256: string;
}

export async function assertPackageDirectoryMatches(
  expectedRoot: string,
  packagedRoot: string,
): Promise<void> {
  const expected = await snapshot(expectedRoot);
  const packaged = await snapshot(packagedRoot);
  if (expected.size !== packaged.size) {
    const missing = [...expected.keys()].find((path) => !packaged.has(path));
    const unexpected = [...packaged.keys()].find((path) => !expected.has(path));
    const detail = missing
      ? `missing ${missing}`
      : unexpected ? `unexpected ${unexpected}` : "different file count";
    throw new Error(
      `Packaged Device payload file set does not match its signed source (${detail}).`,
    );
  }
  for (const [path, source] of expected) {
    const candidate = packaged.get(path);
    if (!candidate
      || candidate.size !== source.size
      || candidate.sha256 !== source.sha256) {
      throw new Error(`Packaged Device payload does not match signed source file ${path}.`);
    }
  }
}

async function snapshot(root: string): Promise<Map<string, FileRecord>> {
  const absolute = resolve(root);
  const rootInfo = await lstat(absolute);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("Packaged Device payload root must be a real directory.");
  }
  const canonicalRoot = await realpath(absolute);
  const files = new Map<string, FileRecord>();
  await visit(canonicalRoot, canonicalRoot, files);
  return files;
}

async function visit(
  root: string,
  directory: string,
  files: Map<string, FileRecord>,
): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    const key = portableRelative(root, path);
    if (entry.isSymbolicLink()) {
      throw new Error(`Packaged Device payload contains a symbolic link at ${key}.`);
    }
    if (entry.isDirectory()) {
      await visit(root, path, files);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`Packaged Device payload contains a non-file entry at ${key}.`);
    }
    const info = await lstat(path);
    const content = await readFile(path);
    files.set(key, {
      size: info.size,
      sha256: createHash("sha256").update(content).digest("hex"),
    });
  }
}

function portableRelative(root: string, path: string): string {
  const child = relative(root, path);
  if (!child || child === ".." || child.startsWith(`..${sep}`)) {
    throw new Error("Packaged Device payload traversal escaped its root.");
  }
  return child.replaceAll("\\", "/");
}
