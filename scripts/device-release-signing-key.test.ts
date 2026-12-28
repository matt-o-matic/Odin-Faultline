import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadReleaseSigningKey } from "./device-release-signing-key.js";

describe("Device release signing key", () => {
  it("loads a protected Ed25519 key from an absolute regular file", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-release-key-"));
    try {
      const path = join(root, "release-private.pem");
      await writeFile(path, privatePem(), { mode: 0o600 });
      await chmod(path, 0o600);
      const key = await loadReleaseSigningKey({
        FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE: path,
      });
      expect(key.asymmetricKeyType).toBe("ed25519");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous, relative, symbolic, and non-Ed25519 inputs", async () => {
    await expect(loadReleaseSigningKey({
      FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY: privatePem(),
      FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE: "release.pem",
    })).rejects.toThrow("only one");
    await expect(loadReleaseSigningKey({
      FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE: "release.pem",
    })).rejects.toThrow("must be absolute");
    await expect(loadReleaseSigningKey({
      FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY: generateKeyPairSync(
        "rsa",
        { modulusLength: 2048 },
      ).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    })).rejects.toThrow("must be Ed25519");

    if (process.platform !== "win32") {
      const root = await mkdtemp(join(tmpdir(), "faultline-release-link-"));
      try {
        const target = join(root, "target.pem");
        const link = join(root, "link.pem");
        await writeFile(target, privatePem(), { mode: 0o600 });
        await symlink(target, link);
        await expect(loadReleaseSigningKey({
          FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE: link,
        })).rejects.toThrow("regular, non-symbolic");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});

function privatePem(): string {
  return generateKeyPairSync("ed25519").privateKey.export({
    type: "pkcs8",
    format: "pem",
  }).toString();
}
