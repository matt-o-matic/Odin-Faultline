import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as tar from "tar";

export async function createDeviceReleaseFixture(root: string): Promise<void> {
  const version = "0.1.0-ui-test";
  const filename = `faultline-linux-x64-${version}.run`;
  const content = Buffer.from("Faultline signed-installer UI fixture");
  const updateFilename = `faultline-update-linux-x64-${version}.tgz`;
  const release = join(
    root,
    "data",
    "device-releases",
    "linux",
    "x64",
    version,
  );
  await mkdir(release, { recursive: true });
  await writeFile(join(release, filename), content);
  const payload = join(release, "payload");
  const manifestContent = `${JSON.stringify({
    schemaVersion: 1,
    releaseId: "drel_0.1.0-ui-test",
    version,
    builtAt: "2026-07-23T12:00:00.000Z",
    platform: "linux",
    architecture: "x64",
    minimumBrokerContractVersion: 1,
    maximumBrokerContractVersion: 1,
    components: [{
      name: "developer-agent",
      version,
      relativePath: "bin/developer-agent.js",
      size: 1,
      sha256: "b".repeat(64),
      installScope: "user",
      roles: ["developer"],
      executable: true,
    }],
    lifecycleRunnerVersion: version,
    rollback: {
      compatibleFrom: [version],
      minimumRetainedVersion: version,
    },
    signingKeyId: "ui-fixture",
    signature: "s".repeat(64),
  }, null, 2)}\n`;
  await mkdir(payload);
  await writeFile(join(payload, "manifest.json"), manifestContent);
  const updatePath = join(release, updateFilename);
  await tar.c({
    cwd: payload,
    file: updatePath,
    gzip: true,
  }, ["manifest.json"]);
  const updateContent = await readFile(updatePath);
  await rm(payload, { recursive: true });
  await writeFile(join(release, "release.json"), `${JSON.stringify({
    schemaVersion: 1,
    releaseId: "drel_0.1.0-ui-test",
    version,
    platform: "linux",
    architecture: "x64",
    manifestSha256: createHash("sha256")
      .update(manifestContent)
      .digest("hex"),
    artifact: {
      filename,
      size: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
      signature: "s".repeat(64),
      signingKeyId: "ui-fixture",
    },
    updateArtifact: {
      filename: updateFilename,
      size: updateContent.byteLength,
      sha256: createHash("sha256").update(updateContent).digest("hex"),
      signature: "u".repeat(64),
      signingKeyId: "ui-fixture",
    },
    builtAt: "2026-07-23T12:00:00.000Z",
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}
