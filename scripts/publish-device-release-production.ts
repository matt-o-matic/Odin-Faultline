import { spawn } from "node:child_process";
import {
  createHash,
  createPublicKey,
  verify,
} from "node:crypto";
import {
  createReadStream,
} from "node:fs";
import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import * as tar from "tar";
import {
  DeviceReleaseCatalogRecordSchema,
  DeviceIdSchema,
  DeviceReleaseManifestSchema,
  deviceReleaseManifestPayload,
  safeErrorMessage,
} from "@faultline/contracts";
import { loadDeploymentProfile } from "./deployment/deployment-profile.js";

const maximumRemoteOutput = 64 * 1024;
const directory = resolve(requiredArgument(2, "release-directory"));
const candidateDevice = candidateDeviceArgument(process.argv.slice(3));
const publicKeyPath = absoluteEnvironment(
  "FAULTLINE_DEVICE_RELEASE_SIGNING_PUBLIC_KEY_FILE",
);
const profile = await loadDeploymentProfile("odin-production");
const temporaryRoot = await mkdtemp(join(tmpdir(), "faultline-release-publish-"));

try {
  const publication = await validateRelease(directory, publicKeyPath);
  if (!candidateDevice && isPrerelease(publication.version)) {
    throw new Error(
      "Prerelease Device installers must be published to one explicit candidate Device.",
    );
  }
  const archive = join(temporaryRoot, "release.tar");
  await tar.c({
    cwd: directory,
    file: archive,
    portable: true,
    noMtime: true,
  }, publication.files);
  await publish(profile.ssh.target, archive, publication, candidateDevice);
  process.stdout.write(
    `${candidateDevice ? `Staged private canary for ${candidateDevice}` : "Published"} `
      + `${publication.platform}/${publication.architecture}/${publication.version}.\n`,
  );
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Device release publication failed.")}\n`,
  );
  process.exitCode = 1;
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

interface Publication {
  platform: "windows" | "macos" | "linux";
  architecture: "x64" | "arm64";
  version: string;
  files: string[];
}

async function validateRelease(
  root: string,
  configuredPublicKeyPath: string,
): Promise<Publication> {
  const [rootMetadata, keyMetadata] = await Promise.all([
    lstat(root).catch(() => undefined),
    lstat(configuredPublicKeyPath).catch(() => undefined),
  ]);
  if (!rootMetadata?.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error("The release directory must be a regular directory.");
  }
  if (!keyMetadata?.isFile() || keyMetadata.isSymbolicLink()) {
    throw new Error("The release public key must be a regular file.");
  }
  const publicKey = createPublicKey(
    await readFile(configuredPublicKeyPath, "utf8"),
  );
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("The release public key must be Ed25519.");
  }
  const catalog = DeviceReleaseCatalogRecordSchema.parse(JSON.parse(
    await readFile(join(root, "release.json"), "utf8"),
  ));
  const files = [
    "release.json",
    catalog.artifact.filename,
    catalog.updateArtifact.filename,
  ];
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.length !== files.length
    || entries.some((entry) =>
      !entry.isFile()
      || entry.isSymbolicLink()
      || !files.includes(entry.name))) {
    throw new Error("The release directory contains unexpected or unsafe files.");
  }
  const artifact = await verifiedArtifact(
    root,
    catalog.artifact,
    publicKey,
  );
  const update = await verifiedArtifact(
    root,
    catalog.updateArtifact,
    publicKey,
  );
  const manifestRoot = join(root, ".manifest-validation");
  await lstat(manifestRoot).then(
    () => {
      throw new Error("The release directory contains a reserved validation path.");
    },
    () => undefined,
  );
  const extractionRoot = await mkdtemp(join(tmpdir(), "faultline-manifest-"));
  try {
    await tar.x({
      cwd: extractionRoot,
      file: update.path,
      strict: true,
      filter: (path) => path === "manifest.json",
    });
    const manifestBytes = await readFile(join(extractionRoot, "manifest.json"));
    if (digest(manifestBytes) !== catalog.manifestSha256) {
      throw new Error("The release manifest hash does not match the catalog.");
    }
    const manifest = DeviceReleaseManifestSchema.parse(
      JSON.parse(manifestBytes.toString("utf8")),
    );
    if (manifest.platform !== catalog.platform
      || manifest.architecture !== catalog.architecture
      || manifest.version !== catalog.version
      || manifest.signingKeyId !== catalog.artifact.signingKeyId
      || manifest.signingKeyId !== catalog.updateArtifact.signingKeyId
      || !verify(
        null,
        Buffer.from(deviceReleaseManifestPayload(manifest)),
        publicKey,
        Buffer.from(manifest.signature, "base64url"),
      )) {
      throw new Error("The release manifest signature or coordinates are invalid.");
    }
  } finally {
    await rm(extractionRoot, { recursive: true, force: true });
  }
  if (!artifact.path.endsWith(expectedInstallerSuffix(catalog.platform))) {
    throw new Error("The installer filename does not match its platform.");
  }
  return {
    platform: catalog.platform,
    architecture: catalog.architecture,
    version: catalog.version,
    files,
  };
}

async function verifiedArtifact(
  root: string,
  metadata: {
    filename: string;
    size: number;
    sha256: string;
    signature: string;
  },
  publicKey: ReturnType<typeof createPublicKey>,
): Promise<{ path: string }> {
  if (basename(metadata.filename) !== metadata.filename) {
    throw new Error("A release filename is unsafe.");
  }
  const path = join(root, metadata.filename);
  const fileMetadata = await lstat(path).catch(() => undefined);
  if (!fileMetadata?.isFile()
    || fileMetadata.isSymbolicLink()
    || fileMetadata.size !== metadata.size) {
    throw new Error("A release artifact is missing or has the wrong size.");
  }
  const bytes = await readFile(path);
  if (digest(bytes) !== metadata.sha256
    || !verify(null, bytes, publicKey, Buffer.from(metadata.signature, "base64"))) {
    throw new Error("A release artifact hash or signature is invalid.");
  }
  return { path };
}

function publish(
  target: string,
  archive: string,
  publication: Publication,
  candidateDevice?: string,
): Promise<void> {
  const arguments_ = [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "--",
    target,
    "sudo",
    "--non-interactive",
    ...(candidateDevice
      ? ["bash", "/opt/faultline/current/deploy/ubuntu/publish-device-release.sh"]
      : ["/opt/faultline/bin/publish-device-release.sh"]),
    "--profile", "odin-production",
    "--platform", publication.platform,
    "--architecture", publication.architecture,
    "--version", publication.version,
    "--release-root", `${profile.paths.dataRoot}/device-releases`,
    ...(candidateDevice ? ["--candidate-device", candidateDevice] : []),
  ];
  return new Promise((resolvePublish, rejectPublish) => {
    const child = spawn("ssh", arguments_, {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    let outputSize = 0;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) rejectPublish(error);
      else resolvePublish();
    };
    const capture = (chunk: Buffer): void => {
      outputSize += chunk.length;
      if (outputSize > maximumRemoteOutput) {
        child.kill();
        finish(new Error("The remote publisher exceeded its output limit."));
      } else {
        output.push(chunk);
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      const message = Buffer.concat(output).toString("utf8").trim();
      if (code !== 0) {
        finish(new Error(
          message.startsWith("Faultline Device release publication refused:")
            ? message
            : `The remote Device publisher exited with ${code}.`,
        ));
      } else if (!message.includes("Faultline Device release")) {
        finish(new Error("The remote Device publisher returned incomplete output."));
      } else {
        finish();
      }
    });
    const timeout = setTimeout(() => {
      child.kill();
      finish(new Error("The remote Device publisher timed out."));
    }, 10 * 60_000);
    const source = createReadStream(archive);
    source.once("error", (error) => {
      child.kill();
      finish(error);
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") finish(error);
    });
    source.pipe(child.stdin);
  });
}

function candidateDeviceArgument(values: readonly string[]): string | undefined {
  if (!values.length) return undefined;
  if (values.length !== 2 || values[0] !== "--candidate-device"
    || !DeviceIdSchema.safeParse(values[1]).success) {
    throw new Error("Use --candidate-device with one valid Device ID.");
  }
  return values[1];
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isPrerelease(version: string): boolean {
  return version.trim().replace(/^v/i, "").split("+", 1)[0]!.includes("-");
}

function expectedInstallerSuffix(platform: Publication["platform"]): string {
  return platform === "windows" ? ".exe" : platform === "macos" ? ".pkg" : ".run";
}

function requiredArgument(index: number, label: string): string {
  const value = process.argv[index]?.trim();
  if (!value) {
    throw new Error(
      `Usage: tsx scripts/publish-device-release-production.ts <${label}>`,
    );
  }
  return value;
}

function absoluteEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || !isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path.`);
  }
  return resolve(value);
}
