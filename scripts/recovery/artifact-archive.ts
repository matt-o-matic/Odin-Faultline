import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import * as tar from "tar";
import { assertSafeOwnedDirectory } from "./configuration.js";

export async function archiveArtifactRoot(
  root: string,
  archive: string,
): Promise<void> {
  const resolvedRoot = resolve(root);
  assertSafeOwnedDirectory(resolvedRoot, "artifact root");
  if (await exists(resolvedRoot)) {
    const details = await stat(resolvedRoot);
    if (!details.isDirectory()) {
      throw new Error("Configured artifact root is not a directory.");
    }
    await tar.c({
      cwd: resolvedRoot,
      file: archive,
      gzip: true,
      portable: true,
      strict: true,
    }, ["."]);
    return;
  }
  const empty = await mkdtemp(join(dirname(archive), ".empty-artifacts-"));
  try {
    await tar.c({
      cwd: empty,
      file: archive,
      gzip: true,
      portable: true,
      strict: true,
    }, ["."]);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
}

export async function validateArtifactArchive(archive: string): Promise<void> {
  await tar.t({
    file: archive,
    strict: true,
    onentry: (entry) => {
      assertSafeArchiveEntry(entry.path, entry.type);
      entry.resume();
    },
  });
}

export async function replaceArtifactRoot(
  archive: string,
  target: string,
): Promise<{ commit(): Promise<void>; rollback(): Promise<void> }> {
  const resolvedTarget = resolve(target);
  assertSafeOwnedDirectory(resolvedTarget, "artifact root");
  await validateArtifactArchive(archive);
  await mkdir(dirname(resolvedTarget), { recursive: true });
  const suffix = randomUUID();
  const staging = join(
    dirname(resolvedTarget),
    `.${basename(resolvedTarget)}.restore-${suffix}`,
  );
  const prior = join(
    dirname(resolvedTarget),
    `.${basename(resolvedTarget)}.prior-${suffix}`,
  );
  await mkdir(staging, { recursive: false, mode: 0o700 });
  try {
    await tar.x({
      cwd: staging,
      file: archive,
      strict: true,
      preservePaths: false,
    });
    const hadPrior = await exists(resolvedTarget);
    if (hadPrior) await rename(resolvedTarget, prior);
    try {
      await rename(staging, resolvedTarget);
    } catch (error) {
      if (hadPrior) await rename(prior, resolvedTarget);
      throw error;
    }
    let settled = false;
    return {
      async commit() {
        if (settled) return;
        settled = true;
        await rm(prior, { recursive: true, force: true });
      },
      async rollback() {
        if (settled) return;
        settled = true;
        await rm(resolvedTarget, { recursive: true, force: true });
        if (hadPrior) await rename(prior, resolvedTarget);
      },
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

function assertSafeArchiveEntry(path: string, type: string): void {
  if (!path || path.includes("\0") || /^[\\/]/.test(path)
    || /^[a-z]:/i.test(path)) {
    throw new Error("Artifact archive contains an unsafe path.");
  }
  const segments = path.replace(/\\/g, "/").split("/");
  if (segments.includes("..")) {
    throw new Error("Artifact archive contains a traversal path.");
  }
  if (["SymbolicLink", "Link"].includes(type)) {
    throw new Error("Artifact archive cannot contain links.");
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}
