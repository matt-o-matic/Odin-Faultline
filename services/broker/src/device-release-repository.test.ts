import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceReleaseRepository } from "./device-release-repository.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Device release repository", () => {
  it("publishes only an intact native installer at its immutable download path", async () => {
    const root = await fixture();
    const repository = new DeviceReleaseRepository(root);
    const releases = await repository.list();

    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({
      platform: "linux",
      architecture: "x64",
      version: "1.2.3",
      filename: "faultline-linux-x64-1.2.3.run",
      downloadPath: "/releases/device/linux/x64/1.2.3/faultline-linux-x64-1.2.3.run",
      updateFilename: "faultline-update-linux-x64-1.2.3.tgz",
      updateDownloadPath: "/releases/device-update/linux/x64/1.2.3/faultline-update-linux-x64-1.2.3.tgz",
      compatibleFrom: ["1.0.0", "1.2.3"],
    });
    const artifact = await repository.artifact(
      "linux",
      "x64",
      "1.2.3",
      "faultline-linux-x64-1.2.3.run",
    );
    expect(artifact?.release.sha256).toBe(digest("signed installer"));
    const update = await repository.updateArtifact(
      "linux",
      "x64",
      "1.2.3",
      "faultline-update-linux-x64-1.2.3.tgz",
    );
    expect(update?.release.updateSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("omits tampered, mismatched, traversing, and non-native release records", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "linux", "x64", "1.2.3", "faultline-linux-x64-1.2.3.run"),
      "tampered release",
    );
    const repository = new DeviceReleaseRepository(root);
    expect(await repository.list()).toEqual([]);
    expect(await repository.artifact("linux", "x64", "..", "release.json")).toBeUndefined();

    const windows = join(root, "windows", "x64", "1.2.3");
    await mkdir(windows, { recursive: true });
    await writeFile(join(windows, "archive.tgz"), "not a native installer");
    await writeCatalog(windows, {
      platform: "windows",
      filename: "archive.tgz",
      content: "not a native installer",
    });
    expect(await repository.list()).toEqual([]);
  });

  it("rejects a symlinked installer even when its bytes match the catalog", async () => {
    const root = await fixture();
    const release = join(root, "linux", "x64", "1.2.3");
    const outside = join(root, "outside.run");
    await writeFile(outside, "signed installer");
    await rm(join(release, "faultline-linux-x64-1.2.3.run"));
    await symlink(outside, join(release, "faultline-linux-x64-1.2.3.run"));
    expect(await new DeviceReleaseRepository(root).list()).toEqual([]);
  });

  it("accepts an intact release beneath a configured root with a canonical path alias", async () => {
    const root = await fixture();
    const alias = `${root}-alias`;
    try {
      await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    temporaryDirectories.push(alias);

    const releases = await new DeviceReleaseRepository(alias).list();

    expect(releases).toHaveLength(1);
    expect(releases[0]?.platform).toBe("linux");
  });

  it("does not inflate update payload entries while locating the manifest", async () => {
    const root = await fixture(["payload.bin", "manifest.json"]);

    expect(await new DeviceReleaseRepository(root).list()).toEqual([]);
  });
});

async function fixture(updateEntries: string[] = ["manifest.json"]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-device-releases-"));
  temporaryDirectories.push(root);
  const release = join(root, "linux", "x64", "1.2.3");
  await mkdir(release, { recursive: true });
  await writeFile(join(release, "faultline-linux-x64-1.2.3.run"), "signed installer");
  const payload = join(release, "payload");
  const manifestContent = `${JSON.stringify({
    schemaVersion: 1,
    releaseId: "drel_1.2.3",
    version: "1.2.3",
    builtAt: "2026-07-23T12:00:00.000Z",
    platform: "linux",
    architecture: "x64",
    minimumBrokerContractVersion: 1,
    maximumBrokerContractVersion: 1,
    components: [{
      name: "developer-agent",
      version: "1.2.3",
      relativePath: "bin/developer-agent.js",
      size: 1,
      sha256: "b".repeat(64),
      installScope: "user",
      roles: ["developer"],
      executable: true,
    }],
    lifecycleRunnerVersion: "1.2.3",
    rollback: {
      compatibleFrom: ["1.0.0", "1.2.3"],
      minimumRetainedVersion: "1.2.3",
    },
    signingKeyId: "release-test",
    signature: "s".repeat(64),
  }, null, 2)}\n`;
  await mkdir(payload);
  await writeFile(join(payload, "manifest.json"), manifestContent);
  await writeFile(join(payload, "payload.bin"), "payload");
  const updatePath = join(release, "faultline-update-linux-x64-1.2.3.tgz");
  await tar.c({ cwd: payload, file: updatePath, gzip: true }, updateEntries);
  const updateContent = await readFile(updatePath);
  await rm(payload, { recursive: true });
  await writeCatalog(release, {
    platform: "linux",
    filename: "faultline-linux-x64-1.2.3.run",
    content: "signed installer",
    updateContent,
    manifestContent,
  });
  return root;
}

async function writeCatalog(
  release: string,
  input: {
    platform: "windows" | "macos" | "linux";
    filename: string;
    content: string;
    updateContent?: Uint8Array | string;
    manifestContent?: string;
  },
): Promise<void> {
  await writeFile(join(release, "release.json"), `${JSON.stringify({
    schemaVersion: 1,
    releaseId: "drel_1.2.3",
    version: "1.2.3",
    platform: input.platform,
    architecture: "x64",
    manifestSha256: input.manifestContent
      ? digest(input.manifestContent)
      : "a".repeat(64),
    artifact: {
      filename: input.filename,
      size: Buffer.byteLength(input.content),
      sha256: digest(input.content),
      signature: "s".repeat(64),
      signingKeyId: "release-test",
    },
    updateArtifact: {
      filename: `faultline-update-${input.platform}-x64-1.2.3.tgz`,
      size: Buffer.byteLength(input.updateContent ?? "signed update"),
      sha256: digest(input.updateContent ?? "signed update"),
      signature: "u".repeat(64),
      signingKeyId: "release-test",
    },
    builtAt: "2026-07-23T12:00:00.000Z",
  }, null, 2)}\n`);
}

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
