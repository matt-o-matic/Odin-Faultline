import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { deviceReleaseCompatibility } from "./device-release-compatibility.js";

const version = requiredArgument(2, "version");
const brokerOrigin = secureOrigin(requiredEnvironment("FAULTLINE_BROKER_ORIGIN"));
const keyId = safeLabel(
  requiredEnvironment("FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID"),
  "signing key ID",
);
const configuredKeyPath = requiredEnvironment(
  "FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE",
);
if (!isAbsolute(configuredKeyPath)) {
  throw new Error("The release signing private-key file must be absolute.");
}
const keyPath = resolve(configuredKeyPath);
const keyMetadata = await lstat(keyPath).catch(() => undefined);
if (!keyMetadata?.isFile() || keyMetadata.isSymbolicLink()) {
  throw new Error("The release signing private-key path must be a regular file.");
}
const compatibility = deviceReleaseCompatibility(process.env, version);
const minimumBrokerContractVersion = process.env
  .FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION?.trim();
const outputRoot = resolve(
  process.env.FAULTLINE_DEVICE_RELEASE_OUTPUT ?? "data/device-releases",
);
await mkdir(outputRoot, { recursive: true });
const destination = resolve(outputRoot, "linux", "x64", version);
if (await exists(destination)) {
  throw new Error(`Refusing to overwrite existing Device release ${destination}.`);
}

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const image = `faultline-linux-release-build:${suffix}`;
const container = `faultline-linux-release-build-${suffix}`;
const dockerfile = "deploy/docker/Dockerfile.device-release-linux";

try {
  await run("docker", [
    "build",
    "--platform", "linux/amd64",
    "--file", dockerfile,
    "--tag", image,
    ".",
  ], 20 * 60_000);
  await run("docker", [
    "run",
    "--name", container,
    "--platform", "linux/amd64",
    "--network", "none",
    "--mount", `type=bind,source=${keyPath},target=/run/host-release-key,readonly`,
    "--env", `FAULTLINE_BROKER_ORIGIN=${brokerOrigin}`,
    "--env", `FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID=${keyId}`,
    "--env", "FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE=/tmp/release-key.pem",
    "--env", "FAULTLINE_DEVICE_RELEASE_OUTPUT=/release",
    "--env", `FAULTLINE_COMPATIBLE_FROM=${compatibility.compatibleFrom.join(",")}`,
    "--env", `FAULTLINE_MINIMUM_RETAINED_VERSION=${compatibility.minimumRetainedVersion}`,
    ...(minimumBrokerContractVersion
      ? ["--env", `FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION=${minimumBrokerContractVersion}`]
      : []),
    image,
    "sh",
    "-ec",
    [
      "umask 077",
      "cp /run/host-release-key /tmp/release-key.pem",
      "trap 'rm -f /tmp/release-key.pem' EXIT HUP INT TERM",
      `npx tsx scripts/build-device-release.ts ${version}`,
      `/release/linux/x64/${version}/faultline-linux-x64-${version}.run --verify-only`,
    ].join("\n"),
  ], 15 * 60_000);
  await run("docker", ["cp", `${container}:/release/.`, outputRoot], 5 * 60_000);
  if (!await exists(destination)) {
    throw new Error("The Linux Device release did not reach the configured output.");
  }
  process.stdout.write(`${destination}\n`);
} finally {
  await run("docker", ["rm", "--force", container], 60_000, true);
  await run("docker", ["image", "rm", "--force", image], 60_000, true);
}

function run(
  command: string,
  arguments_: string[],
  timeoutMs: number,
  ignoreFailure = false,
): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, arguments_, {
      cwd: process.cwd(),
      stdio: ignoreFailure ? "ignore" : "inherit",
      windowsHide: true,
    });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(new Error(`${command} exceeded its release-build time limit.`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      if (ignoreFailure) resolveRun();
      else rejectRun(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0 || ignoreFailure) resolveRun();
      else rejectRun(new Error(`${command} ${arguments_[0] ?? ""} exited with ${code}.`));
    });
  });
}

function requiredArgument(index: number, label: string): string {
  const value = process.argv[index]?.trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u.test(value)) {
    throw new Error(`Usage: tsx scripts/build-linux-device-release-docker.ts <${label}>`);
  }
  return value;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function safeLabel(value: string, label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u.test(value)) {
    throw new Error(`The ${label} is invalid.`);
  }
  return value;
}

function secureOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") {
    throw new Error("Production Device releases require an HTTPS broker origin.");
  }
  return url.origin;
}

function exists(path: string): Promise<boolean> {
  return access(path).then(() => true).catch(() => false);
}
