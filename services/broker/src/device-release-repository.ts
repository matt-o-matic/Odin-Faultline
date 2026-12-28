import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  readFile,
  readdir,
  realpath,
} from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  DeviceInstallerArtifactSchema,
  DeviceReleaseCatalogRecordSchema,
  DeviceReleaseManifestSchema,
  type DeviceInstallerArtifact,
  type DeviceReleaseCatalogRecord,
} from "@faultline/contracts";
import { Parser } from "tar";

const platforms = ["windows", "macos", "linux"] as const;
const architectures = ["x64", "arm64"] as const;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export interface ResolvedDeviceReleaseArtifact {
  path: string;
  release: DeviceInstallerArtifact;
  stream(): ReturnType<typeof createReadStream>;
}

export interface ResolvedDeviceUpdateArtifact {
  path: string;
  release: DeviceInstallerArtifact;
  stream(): ReturnType<typeof createReadStream>;
}

interface CachedRelease {
  fingerprint: string;
  value?: ResolvedDeviceReleaseArtifact;
}

export class DeviceReleaseRepository {
  private readonly cache = new Map<string, CachedRelease>();

  constructor(private readonly root: string) {}

  async list(): Promise<DeviceInstallerArtifact[]> {
    const releases: DeviceInstallerArtifact[] = [];
    for (const platform of platforms) {
      for (const architecture of architectures) {
        for (const version of await this.versions(platform, architecture)) {
          const release = await this.resolve(platform, architecture, version);
          if (release) releases.push(release.release);
        }
      }
    }
    return releases.sort((left, right) =>
      Date.parse(right.builtAt) - Date.parse(left.builtAt)
      || right.version.localeCompare(left.version));
  }

  async artifact(
    platform: string,
    architecture: string,
    version: string,
    filename: string,
  ): Promise<ResolvedDeviceReleaseArtifact | undefined> {
    if (!validCoordinates(platform, architecture, version)) return undefined;
    const release = await this.resolve(platform, architecture, version);
    return release?.release.filename === filename ? release : undefined;
  }

  async updateArtifact(
    platform: string,
    architecture: string,
    version: string,
    filename: string,
  ): Promise<ResolvedDeviceUpdateArtifact | undefined> {
    if (!validCoordinates(platform, architecture, version)) return undefined;
    const release = await this.resolve(platform, architecture, version);
    if (!release || release.release.updateFilename !== filename) return undefined;
    const directory = resolve(this.root, platform, architecture, version);
    const path = resolve(directory, filename);
    const canonical = await realpath(path).catch(() => undefined);
    const canonicalDirectory = await realpath(directory).catch(() => undefined);
    if (!canonical || !canonicalDirectory
      || !contained(canonicalDirectory, canonical)) {
      return undefined;
    }
    return {
      path: canonical,
      release: release.release,
      stream: () => createReadStream(canonical),
    };
  }

  private async versions(platform: string, architecture: string): Promise<string[]> {
    const directory = resolve(this.root, platform, architecture);
    if (!contained(this.root, directory)) return [];
    return readdir(directory, { withFileTypes: true })
      .then((entries) => entries
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && versionPattern.test(entry.name))
        .map((entry) => entry.name))
      .catch(() => []);
  }

  private async resolve(
    platform: string,
    architecture: string,
    version: string,
  ): Promise<ResolvedDeviceReleaseArtifact | undefined> {
    if (!validCoordinates(platform, architecture, version)) return undefined;
    const directory = resolve(this.root, platform, architecture, version);
    const catalogPath = resolve(directory, "release.json");
    if (!contained(this.root, catalogPath)) return undefined;
    const catalogStat = await regularFile(catalogPath);
    if (!catalogStat || catalogStat.size > 128 * 1024) return undefined;
    const parsed = await readFile(catalogPath, "utf8")
      .then((content) => DeviceReleaseCatalogRecordSchema.safeParse(JSON.parse(content)))
      .catch(() => undefined);
    if (!parsed?.success || !matchesCoordinates(parsed.data, platform, architecture, version)) {
      return undefined;
    }
    const artifactPath = resolve(directory, parsed.data.artifact.filename);
    const updateArtifactPath = resolve(directory, parsed.data.updateArtifact.filename);
    if (!contained(directory, artifactPath)
      || !contained(directory, updateArtifactPath)
      || !expectedExtension(parsed.data)
      || !parsed.data.updateArtifact.filename.endsWith(".tgz")) return undefined;
    const artifactStat = await regularFile(artifactPath);
    const updateArtifactStat = await regularFile(updateArtifactPath);
    if (!artifactStat || artifactStat.size !== parsed.data.artifact.size
      || !updateArtifactStat
      || updateArtifactStat.size !== parsed.data.updateArtifact.size) return undefined;
    const fingerprint = [
      catalogStat.size,
      catalogStat.mtimeMs,
      artifactStat.size,
      artifactStat.mtimeMs,
      updateArtifactStat.size,
      updateArtifactStat.mtimeMs,
    ].join(":");
    const cached = this.cache.get(catalogPath);
    if (cached?.fingerprint === fingerprint) return cached.value;
    const canonical = await realpath(artifactPath).catch(() => undefined);
    const canonicalUpdate = await realpath(updateArtifactPath).catch(() => undefined);
    const canonicalDirectory = await realpath(directory).catch(() => undefined);
    if (!canonical || !canonicalUpdate || !canonicalDirectory
      || !contained(canonicalDirectory, canonical)
      || !contained(canonicalDirectory, canonicalUpdate)) {
      return undefined;
    }
    if (await sha256(canonical) !== parsed.data.artifact.sha256
      || await sha256(canonicalUpdate) !== parsed.data.updateArtifact.sha256) {
      this.cache.set(catalogPath, { fingerprint });
      return undefined;
    }
    const manifest = await releaseManifest(canonicalUpdate);
    if (!manifest
      || sha256Content(manifest.content) !== parsed.data.manifestSha256
      || manifest.value.releaseId !== parsed.data.releaseId
      || manifest.value.version !== version
      || manifest.value.platform !== platform
      || manifest.value.architecture !== architecture) {
      this.cache.set(catalogPath, { fingerprint });
      return undefined;
    }
    const release = DeviceInstallerArtifactSchema.parse({
      schemaVersion: parsed.data.schemaVersion,
      releaseId: parsed.data.releaseId,
      version: parsed.data.version,
      platform: parsed.data.platform,
      architecture: parsed.data.architecture,
      manifestSha256: parsed.data.manifestSha256,
      compatibleFrom: manifest.value.rollback.compatibleFrom,
      filename: parsed.data.artifact.filename,
      size: parsed.data.artifact.size,
      sha256: parsed.data.artifact.sha256,
      signingKeyId: parsed.data.artifact.signingKeyId,
      builtAt: parsed.data.builtAt,
      downloadPath: [
        "/releases/device",
        encodeURIComponent(platform),
        encodeURIComponent(architecture),
        encodeURIComponent(version),
        encodeURIComponent(parsed.data.artifact.filename),
      ].join("/"),
      updateFilename: parsed.data.updateArtifact.filename,
      updateSize: parsed.data.updateArtifact.size,
      updateSha256: parsed.data.updateArtifact.sha256,
      updateSigningKeyId: parsed.data.updateArtifact.signingKeyId,
      updateDownloadPath: [
        "/releases/device-update",
        encodeURIComponent(platform),
        encodeURIComponent(architecture),
        encodeURIComponent(version),
        encodeURIComponent(parsed.data.updateArtifact.filename),
      ].join("/"),
    });
    const value = {
      path: canonical,
      release,
      stream: () => createReadStream(canonical),
    };
    this.cache.set(catalogPath, { fingerprint, value });
    return value;
  }
}

function validCoordinates(platform: string, architecture: string, version: string): boolean {
  return platforms.includes(platform as (typeof platforms)[number])
    && architectures.includes(architecture as (typeof architectures)[number])
    && versionPattern.test(version);
}

function matchesCoordinates(
  record: DeviceReleaseCatalogRecord,
  platform: string,
  architecture: string,
  version: string,
): boolean {
  return record.platform === platform
    && record.architecture === architecture
    && record.version === version;
}

function expectedExtension(record: DeviceReleaseCatalogRecord): boolean {
  const extension = record.platform === "windows" ? ".exe"
    : record.platform === "macos" ? ".pkg"
      : ".run";
  return record.artifact.filename.endsWith(extension);
}

async function regularFile(path: string) {
  const value = await lstat(path).catch(() => undefined);
  return value?.isFile() && !value.isSymbolicLink() ? value : undefined;
}

function contained(root: string, candidate: string): boolean {
  const fromRoot = relative(resolve(root), resolve(candidate));
  return Boolean(fromRoot)
    && fromRoot !== ".."
    && !fromRoot.startsWith(`..${sep}`)
    && !isAbsolute(fromRoot);
}

async function sha256(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

function sha256Content(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

async function releaseManifest(path: string): Promise<{
  content: Buffer;
  value: ReturnType<typeof DeviceReleaseManifestSchema.parse>;
} | undefined> {
  try {
    const content = await firstTarEntry(path);
    if (!content) return undefined;
    return {
      content,
      value: DeviceReleaseManifestSchema.parse(JSON.parse(content.toString("utf8"))),
    };
  } catch {
    return undefined;
  }
}

function firstTarEntry(path: string): Promise<Buffer | undefined> {
  return new Promise((resolvePromise) => {
    const source = createReadStream(path);
    const parser = new Parser({ file: path, strict: true });
    let settled = false;
    const finish = (value?: Buffer) => {
      if (settled) return;
      settled = true;
      source.destroy();
      parser.abort(new Error("Device release manifest read complete."));
      resolvePromise(value);
    };
    const failed = () => finish();
    source.once("error", failed);
    parser.once("error", failed);
    parser.once("end", failed);
    parser.once("entry", (entry) => {
      const normalized = entry.path.replace(/\\/g, "/").replace(/^\.\//, "");
      if (normalized !== "manifest.json"
        || (entry.type !== "File" && entry.type !== "OldFile")
        || entry.size > 256 * 1024) {
        finish();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      entry.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 256 * 1024) {
          finish();
          return;
        }
        chunks.push(chunk);
      });
      entry.once("error", failed);
      entry.once("end", () => finish(Buffer.concat(chunks, total)));
    });
    source.pipe(parser);
  });
}
