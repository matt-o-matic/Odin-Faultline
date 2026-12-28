import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertPackageDirectoryMatches } from "./package-directory-verifier.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("packaged directory verification", () => {
  it("accepts an exact payload and rejects tampering or unexpected files", async () => {
    const root = await temporaryDirectory();
    const source = join(root, "source");
    const packaged = join(root, "packaged");
    await Promise.all([
      writeFixture(source, "manifest.json", "signed manifest"),
      writeFixture(packaged, "manifest.json", "signed manifest"),
    ]);
    await expect(assertPackageDirectoryMatches(source, packaged)).resolves.toBeUndefined();

    await writeFixture(packaged, "manifest.json", "tampered");
    await expect(assertPackageDirectoryMatches(source, packaged))
      .rejects.toThrow(/does not match/i);
    await writeFixture(packaged, "manifest.json", "signed manifest");
    await writeFixture(packaged, "unexpected.txt", "not signed");
    await expect(assertPackageDirectoryMatches(source, packaged))
      .rejects.toThrow(/file set/i);
  });

  it("rejects symbolic links inside a package payload", async () => {
    const root = await temporaryDirectory();
    const source = join(root, "source");
    const packaged = join(root, "packaged");
    await Promise.all([
      writeFixture(source, "native/provider.node", "native"),
      writeFixture(packaged, "outside/provider.node", "native"),
    ]);
    await symlink(join(packaged, "outside"), join(packaged, "native"), "junction");
    await expect(assertPackageDirectoryMatches(source, packaged))
      .rejects.toThrow(/symbolic link/i);
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-package-directory-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeFixture(root: string, path: string, value: string): Promise<void> {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, value, "utf8");
}
