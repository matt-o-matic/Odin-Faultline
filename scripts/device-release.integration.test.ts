import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as tar from "tar";
import { DeviceReleaseManifestSchema } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { DeviceReleaseRepository } from "../services/broker/src/device-release-repository.js";

const execute = promisify(execFile);

describe.runIf(process.platform === "linux")("signed Linux Device release", () => {
  it("builds a self-verifying whole-Device installer and rejects archive tampering", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-device-release-test-"));
    try {
      const { privateKey } = generateKeyPairSync("ed25519");
      const version = "9.8.7-test";
      const signingKeyPath = join(root, "release-private.pem");
      await writeFile(signingKeyPath, privateKey.export({
        type: "pkcs8",
        format: "pem",
      }), { mode: 0o600 });
      await execute(
        process.execPath,
        [resolveTsx(), "scripts/build-device-release.ts", version],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            FAULTLINE_BROKER_ORIGIN: "http://localhost:9680",
            FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID: "test-release-key",
            FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE: signingKeyPath,
            FAULTLINE_DEVICE_RELEASE_OUTPUT: root,
            FAULTLINE_COMPATIBLE_FROM: version,
            FAULTLINE_MINIMUM_RETAINED_VERSION: version,
            FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION: "1",
          },
          timeout: 120_000,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      const directory = join(root, "linux", process.arch, version);
      const installer = join(directory, `faultline-linux-${process.arch}-${version}.run`);
      const verified = await execute(installer, ["--verify-only"], {
        cwd: root,
        timeout: 120_000,
      });
      const catalog = JSON.parse(await readFile(join(directory, "release.json"), "utf8")) as {
        artifact: { sha256: string; signingKeyId: string };
        updateArtifact: { filename: string; sha256: string; signingKeyId: string };
      };
      const manifestRoot = join(root, "manifest");
      await mkdir(manifestRoot);
      await tar.x({
        cwd: manifestRoot,
        file: join(directory, catalog.updateArtifact.filename),
        filter: (path) => path === "manifest.json",
      });
      const manifest = DeviceReleaseManifestSchema.parse(JSON.parse(
        await readFile(join(manifestRoot, "manifest.json"), "utf8"),
      ));
      expect(verified.stdout).toContain(
        `Verified Faultline Device release ${version} for ${manifest.platform}/${manifest.architecture} (${manifest.components.length} components)`,
      );
      expect(catalog.artifact.signingKeyId).toBe("test-release-key");
      expect(catalog.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(catalog.updateArtifact).toMatchObject({
        filename: `faultline-update-linux-${process.arch}-${version}.tgz`,
        signingKeyId: "test-release-key",
      });
      expect(catalog.updateArtifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.rollback).toEqual({
        compatibleFrom: [version],
        minimumRetainedVersion: version,
      });
      expect(manifest.minimumBrokerContractVersion).toBe(1);
      expect(manifest.maximumBrokerContractVersion).toBeGreaterThanOrEqual(1);
      const published = await new DeviceReleaseRepository(root).list();
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({
        platform: "linux",
        architecture: process.arch,
        version,
        filename: `faultline-linux-${process.arch}-${version}.run`,
        updateFilename: `faultline-update-linux-${process.arch}-${version}.tgz`,
      });

      const tampered = join(root, "tampered.run");
      await copyFile(installer, tampered);
      await appendFile(tampered, "tampered");
      await expect(execute(tampered, ["--verify-only"], {
        cwd: root,
        timeout: 120_000,
      })).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});

function resolveTsx(): string {
  return new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url).pathname;
}
