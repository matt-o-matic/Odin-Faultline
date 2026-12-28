import {
  access,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureFaultlineOwnedRoot,
  removeFaultlineOwnedRoot,
  verifyFaultlineOwnedRoot,
} from "./owned-paths.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Faultline-owned destructive path guards", () => {
  it("removes only an exact marked child and never its containing project root", async () => {
    const parent = await temporaryRoot();
    const owned = join(parent, "faultline-release");
    const unrelated = join(parent, "other-project");
    await mkdir(unrelated);
    await writeFile(join(unrelated, "keep.txt"), "keep", "utf8");
    await ensureFaultlineOwnedRoot(owned, parent, "release", "dvc_test");
    await writeFile(join(owned, "agent.js"), "owned", "utf8");

    expect(await verifyFaultlineOwnedRoot(owned, parent, "release", "dvc_test")).toBe(true);
    expect(await removeFaultlineOwnedRoot(owned, parent, "release", "dvc_test")).toBe(true);
    await expect(access(owned)).rejects.toThrow();
    await expect(access(join(unrelated, "keep.txt"))).resolves.toBeUndefined();
  });

  it("refuses unmarked, non-empty, mismatched, broad, and escaping targets", async () => {
    const parent = await temporaryRoot();
    const unmarked = join(parent, "existing-project");
    await mkdir(unmarked);
    await writeFile(join(unmarked, "source.ts"), "do not remove", "utf8");

    await expect(ensureFaultlineOwnedRoot(unmarked, parent, "release", "dvc_test"))
      .rejects.toThrow(/non-empty unmarked/i);
    await expect(removeFaultlineOwnedRoot(unmarked, parent, "release"))
      .rejects.toThrow(/unmarked/i);
    await expect(removeFaultlineOwnedRoot(parent, parent, "release"))
      .rejects.toThrow(/outside/i);
    await expect(removeFaultlineOwnedRoot(join(parent, ".."), parent, "release"))
      .rejects.toThrow(/outside/i);
    await expect(access(join(unmarked, "source.ts"))).resolves.toBeUndefined();
  });

  it("refuses a symlinked cleanup root even when its destination is marked", async () => {
    const parent = await temporaryRoot();
    const target = join(parent, "target");
    const link = join(parent, "link");
    await ensureFaultlineOwnedRoot(target, parent, "worktree", "run_test");
    try {
      await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    await expect(removeFaultlineOwnedRoot(link, parent, "worktree"))
      .rejects.toThrow(/real directory/i);
    expect(await verifyFaultlineOwnedRoot(target, parent, "worktree")).toBe(true);
  });

  it("canonicalizes an allowed-parent alias before recording and validating ownership", async () => {
    const directory = await temporaryRoot();
    const parent = join(directory, "actual-parent");
    const alias = join(directory, "parent-alias");
    await mkdir(parent);
    try {
      await symlink(parent, alias, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    const owned = join(alias, "release");
    const canonical = await ensureFaultlineOwnedRoot(owned, alias, "release", "dvc_alias");

    expect(canonical).not.toBe(owned);
    expect(await verifyFaultlineOwnedRoot(owned, alias, "release", "dvc_alias")).toBe(true);
    expect(await removeFaultlineOwnedRoot(owned, alias, "release", "dvc_alias")).toBe(true);
    await expect(access(join(parent, "release"))).rejects.toThrow();
  });
});

async function temporaryRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-owned-path-"));
  directories.push(directory);
  return directory;
}
