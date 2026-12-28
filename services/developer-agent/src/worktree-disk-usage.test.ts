import { link, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { measureWorktreeDiskUsage } from "./worktree-disk-usage.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "faultline-disk-usage-"));
  roots.push(root);
  return root;
}

describe("worktree disk allocation", () => {
  it("counts allocated blocks once for hard links and excludes symlink targets", async () => {
    const root = await fixture();
    const workspace = join(root, "worktree");
    await mkdir(workspace);
    const file = join(workspace, "source.ts");
    await writeFile(file, "x".repeat(10_000));
    await link(file, join(workspace, "hardlink.ts"));
    await writeFile(join(root, "outside.bin"), "x".repeat(100_000));
    await symlink(join(root, "outside.bin"), join(workspace, "outside"));
    await symlink(root, join(workspace, "parent"));
    const expected = ((await lstat(workspace)).blocks + (await lstat(file)).blocks) * 512;
    expect(await measureWorktreeDiskUsage(workspace)).toEqual({
      diskUsageBytes: expected, diskUsageObservedAt: expect.any(String),
    });
    expect(await measureWorktreeDiskUsage(join(workspace, "parent"))).toEqual({});
  });

  it("handles a broad real directory tree without spawning processes and drops partial totals", async () => {
    const root = await fixture();
    for (let directory = 0; directory < 40; directory += 1) {
      const path = join(root, String(directory));
      await mkdir(path);
      await Promise.all(Array.from({ length: 50 }, (_, index) => writeFile(join(path, String(index)), "fixture")));
    }
    const measurement = await measureWorktreeDiskUsage(root, { maximumDurationMs: 10_000 });
    expect(measurement.diskUsageBytes).toBeGreaterThan(0);
    expect(await measureWorktreeDiskUsage(root, { maximumEntries: 20 })).toEqual({});
    expect(await measureWorktreeDiskUsage(root, { maximumDurationMs: 0 })).toEqual({});
    expect(await measureWorktreeDiskUsage(root, { signal: AbortSignal.abort() })).toEqual({});
    await rm(root, { recursive: true });
    expect(await measureWorktreeDiskUsage(root)).toEqual({});
  });
});
