import { afterEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { assertHardwareMachinePath, readBoundedHardwareJson, writeHardwareJson } from "./device-hardware-upgrade-state.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture(): Promise<string> {
  const root = await mkdtemp(resolve(await realpath(homedir()), ".faultline-hardware-state-test-"));
  roots.push(root);
  return root;
}

describe.skipIf(process.platform !== "darwin")("hardware upgrade journal ownership and path safety", () => {
  it("stores private atomic state and rejects permissive files and symlinks", async () => {
    const root = await fixture();
    const path = resolve(root, "journal.json");
    await writeHardwareJson(path, { phase: "prepared" });
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readBoundedHardwareJson(path, process.geteuid!(), false, true)).toEqual({ phase: "prepared" });
    await chmod(path, 0o644);
    await expect(readBoundedHardwareJson(path, process.geteuid!(), false, true)).rejects.toThrow("permissions");
    const link = resolve(root, "link.json");
    await symlink(path, link);
    await expect(readBoundedHardwareJson(link)).rejects.toThrow("permissions");
  });

  it("rejects privileged paths through mutable ancestors or redirected directories", async () => {
    const root = await fixture();
    const directory = resolve(root, "machine");
    await mkdir(directory);
    const path = resolve(directory, "record.json");
    await writeFile(path, "{}", { mode: 0o600 });
    await expect(assertHardwareMachinePath(path, process.geteuid!())).resolves.toBeUndefined();
    await expect(assertHardwareMachinePath(path)).rejects.toThrow("administrator ownership");
    await chmod(directory, 0o777);
    await expect(assertHardwareMachinePath(path, process.geteuid!())).rejects.toThrow("administrator ownership");
    await chmod(directory, 0o700);
    const link = resolve(root, "redirect");
    await symlink(directory, link);
    await expect(assertHardwareMachinePath(resolve(link, "record.json"), process.geteuid!())).rejects.toThrow("symbolic links");
  });
});
