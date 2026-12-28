import {
  createHash,
  createPublicKey,
  KeyObject,
  verify,
} from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  CONTRACT_VERSION,
  DeviceReleaseManifestSchema,
  deviceReleaseManifestPayload,
  type DeviceReleaseComponent,
  type DeviceReleaseManifest,
} from "@faultline/contracts";
import { assertPathContained, type FaultlinePlatform } from "@faultline/platform-paths";

export type ReleaseTrustValue = string | Buffer | JsonWebKey | KeyObject;

export interface ReleaseVerificationTarget {
  platform: FaultlinePlatform;
  architecture: "x64" | "arm64";
}

export interface VerifiedDeviceRelease {
  root: string;
  manifestPath: string;
  manifest: DeviceReleaseManifest;
  componentPaths: ReadonlyMap<string, string>;
}

export class DeviceReleaseVerifier {
  constructor(
    private readonly trust: Readonly<Record<string, ReleaseTrustValue>>,
    private readonly target: ReleaseVerificationTarget,
  ) {}

  async verify(manifestPath: string, payloadRoot: string): Promise<VerifiedDeviceRelease> {
    const configuredRoot = resolve(payloadRoot);
    const configuredManifest = assertPathContained(resolve(manifestPath), configuredRoot);
    const manifestStat = await lstat(configuredManifest);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
      throw new Error("Device release manifest must be a regular file.");
    }
    const root = await realpath(configuredRoot);
    const absoluteManifest = assertPathContained(await realpath(configuredManifest), root);
    const manifest = this.verifyManifest(DeviceReleaseManifestSchema.parse(
      JSON.parse(await readFile(absoluteManifest, "utf8")),
    ));
    const componentPaths = new Map<string, string>();
    for (const component of manifest.components) {
      const path = await this.verifyComponent(root, component);
      componentPaths.set(component.name, path);
    }
    return {
      root,
      manifestPath: absoluteManifest,
      manifest,
      componentPaths,
    };
  }

  verifyManifest(input: unknown): DeviceReleaseManifest {
    const manifest = DeviceReleaseManifestSchema.parse(input);
    this.verifyTarget(manifest);
    this.verifySignature(manifest);
    return manifest;
  }

  private verifyTarget(manifest: DeviceReleaseManifest): void {
    if (manifest.platform !== this.target.platform
      || manifest.architecture !== this.target.architecture) {
      throw new Error("Device release targets a different platform or architecture.");
    }
    if (CONTRACT_VERSION < manifest.minimumBrokerContractVersion
      || CONTRACT_VERSION > manifest.maximumBrokerContractVersion) {
      throw new Error("Device release is incompatible with this protocol version.");
    }
  }

  private verifySignature(manifest: DeviceReleaseManifest): void {
    const trusted = this.trust[manifest.signingKeyId];
    if (!trusted) throw new Error(`Device release signing key ${manifest.signingKeyId} is not trusted.`);
    const publicKey = trusted instanceof KeyObject
      ? trusted
      : createPublicKey(typeof trusted === "object" && !Buffer.isBuffer(trusted)
        ? { key: trusted, format: "jwk" }
        : trusted);
    if (!verify(
      null,
      Buffer.from(deviceReleaseManifestPayload(manifest)),
      publicKey,
      Buffer.from(manifest.signature, "base64url"),
    )) {
      throw new Error("Device release manifest signature verification failed.");
    }
  }

  private async verifyComponent(root: string, component: DeviceReleaseComponent): Promise<string> {
    const configured = assertPathContained(resolve(root, component.relativePath), root);
    const stat = await lstat(configured);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Release component ${component.name} must be a regular file.`);
    }
    const actual = await realpath(configured);
    assertPathContained(actual, root);
    if (stat.size !== component.size) {
      throw new Error(`Release component ${component.name} size does not match its manifest.`);
    }
    if (await sha256File(actual) !== component.sha256) {
      throw new Error(`Release component ${component.name} hash does not match its manifest.`);
    }
    return actual;
  }
}

export async function sha256File(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return digest.digest("hex");
}
