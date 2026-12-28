import { createHash, createPublicKey, sign } from "node:crypto";
import {
  access,
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { arch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import * as tar from "tar";
import {
  CONTRACT_VERSION,
  DEVICE_STATE_SCHEMA_VERSION,
  DeviceReleaseCatalogRecordSchema,
  DeviceReleaseManifestSchema,
  deviceReleaseManifestPayload,
  type DeviceReleaseComponent,
} from "@faultline/contracts";
import { resolveLinuxTssRuntimeLibraries } from "./linux-tss-runtime.js";
import {
  assertWindowsSigningConfiguration,
  buildWindowsDeviceInstaller,
} from "./windows-device-installer.js";
import { buildWindowsManagedRuntime } from "./windows-managed-runtime.js";
import { acquireWindowsNodeRuntime } from "./windows-node-runtime.js";
import {
  assertPortableExecutableArchitecture,
  type WindowsArchitecture,
} from "./portable-executable.js";
import {
  assertMacosSigningConfiguration,
  buildMacosDeviceInstaller,
  signMacosPayloadBinaries,
} from "./macos-device-installer.js";
import {
  assertMachOArchitecture,
  type MacosArchitecture,
} from "./mach-o.js";
import { acquireWindowsServiceWrapper } from "./windows-service-wrapper.js";
import { loadReleaseSigningKey } from "./device-release-signing-key.js";
import { deviceReleaseCompatibility } from "./device-release-compatibility.js";

const version = requiredArgument(2, "version");
const brokerOrigin = secureOrigin(requiredEnvironment("FAULTLINE_BROKER_ORIGIN"));
const rollback = deviceReleaseCompatibility(process.env, version);
const minimumBrokerContractVersion = releaseMinimumBrokerContractVersion();
const targetPlatform = currentPlatform();
const architecture = releaseArchitecture(targetPlatform);
if (targetPlatform === "windows") assertWindowsSigningConfiguration();
const macosSigning = targetPlatform === "macos"
  ? assertMacosSigningConfiguration()
  : undefined;
const signingKeyId = requiredEnvironment("FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID");
const signingKey = await loadReleaseSigningKey(process.env);
const signingPublicKey = createPublicKey({
  key: signingKey.export({ type: "pkcs8", format: "pem" }),
  format: "pem",
});
const releaseRoot = resolve(process.env.FAULTLINE_DEVICE_RELEASE_OUTPUT ?? "data/device-releases");
const destination = resolve(releaseRoot, targetPlatform, architecture, version);
assertContained(releaseRoot, destination);
if (await exists(destination)) {
  throw new Error(`Refusing to overwrite existing Device release ${destination}.`);
}

await mkdir(releaseRoot, { recursive: true });
const staging = await mkdtemp(join(releaseRoot, `.build-${version}-`));
const payload = resolve(staging, "payload");
const output = resolve(staging, "output");

try {
  await mkdir(payload, { recursive: true });
  await mkdir(output, { recursive: true });
  const trust = JSON.stringify({
    [signingKeyId]: signingPublicKey.export({ format: "jwk" }),
  });
  const windowsInputs = targetPlatform === "windows"
    ? await prepareWindowsInputs(staging, architecture)
    : undefined;
  if (targetPlatform === "macos") {
    await assertMacosReleaseInputs(architecture);
  }
  const definitions: ComponentDefinition[] = [];
  definitions.push(await bundleComponent({
    name: "local-manager",
    source: "apps/agent-cli/src/index.ts",
    relativePath: "bin/faultline-manager.js",
    installScope: "user",
    roles: [],
    defines: {
      __FAULTLINE_DEVICE_RELEASE_TRUST__: JSON.stringify(trust),
      __FAULTLINE_BROKER_ORIGIN__: JSON.stringify(brokerOrigin),
    },
  }));
  if (targetPlatform === "linux") {
    definitions.push(await copyComponent({
      name: "linux-cli-launcher",
      source: "apps/agent-cli/assets/faultline",
      relativePath: "bin/faultline",
      installScope: "user",
      roles: [],
      executable: true,
    }));
  }
  const lifecycleBuild = await bundleSource(
    "services/lifecycle-runner/src/index.ts",
    resolve(staging, "lifecycle-runner.js"),
    { __FAULTLINE_DEVICE_RELEASE_TRUST__: JSON.stringify(trust) },
  );
  definitions.push(
    await copyComponent({
      name: "lifecycle-runner-user",
      source: lifecycleBuild,
      relativePath: "bin/user/lifecycle-runner.js",
      installScope: "user",
      roles: [],
    }),
    await copyComponent({
      name: "lifecycle-runner-machine",
      source: lifecycleBuild,
      relativePath: "bin/machine/lifecycle-runner.js",
      installScope: "machine",
      roles: [],
    }),
  );
  definitions.push(
    await bundleComponent({
      name: "developer-agent",
      source: "services/developer-agent/src/index.ts",
      relativePath: "bin/developer-agent.js",
      installScope: "user",
      roles: ["developer"],
      defines: {
        __FAULTLINE_DEVICE_RELEASE_TRUST__: JSON.stringify(trust),
      },
    }),
    await bundleComponent({
      name: "developer-supervisor",
      source: "services/agent-host/src/index.ts",
      relativePath: "bin/developer-supervisor.js",
      installScope: "user",
      roles: ["developer"],
    }),
    await bundleComponent({
      name: "intake-agent",
      source: "services/monitor-agent/src/index.ts",
      relativePath: "bin/intake-agent.js",
      installScope: "machine",
      roles: ["intake"],
      defines: {
        __FAULTLINE_DEVICE_RELEASE_TRUST__: JSON.stringify(trust),
      },
    }),
    await bundleComponent({
      name: "intake-supervisor",
      source: "services/agent-host/src/index.ts",
      relativePath: "bin/intake-supervisor.js",
      installScope: "machine",
      roles: ["intake"],
    }),
  );
  if (targetPlatform === "macos") {
    definitions.push(await bundleComponent({
      name: "macos-package-upgrade",
      source: "apps/desktop/src/macos-package-upgrade.ts",
      relativePath: "bin/machine/macos-package-upgrade.js",
      installScope: "machine",
      roles: [],
      defines: {
        __FAULTLINE_DEVICE_RELEASE_TRUST__: JSON.stringify(trust),
      },
    }));
  }
  definitions.push(
    await copyComponent({
      name: "native-platform-crypto-user",
      source: windowsInputs?.crypto ?? nativePlatformCryptoSource(),
      relativePath: `native/${nativePlatformCryptoFilename()}`,
      installScope: "user",
      roles: [],
    }),
    await copyComponent({
      name: "native-platform-crypto-machine",
      source: windowsInputs?.crypto ?? nativePlatformCryptoSource(),
      relativePath: `native/${nativePlatformCryptoFilename()}`,
      installScope: "machine",
      roles: [],
    }),
    await copyComponent({
      name: "node-runtime-user",
      source: windowsInputs?.node ?? process.execPath,
      relativePath: `runtime/user/${nodeFilename()}`,
      installScope: "user",
      roles: [],
    }),
    await copyComponent({
      name: "node-runtime-machine",
      source: windowsInputs?.node ?? process.execPath,
      relativePath: `runtime/machine/${nodeFilename()}`,
      installScope: "machine",
      roles: [],
    }),
  );
  if (targetPlatform === "windows") {
    definitions.push(await copyComponent({
      name: "intake-service-wrapper",
      source: windowsInputs!.service,
      relativePath: "bin/machine/FaultlineIntake.exe",
      installScope: "machine",
      roles: ["intake"],
    }));
    for (const dependency of windowsDpapiComponents(architecture)) {
      definitions.push(await copyComponent(dependency));
    }
  } else if (targetPlatform === "linux") {
    const tssRuntime = await resolveLinuxTssRuntimeLibraries(architecture);
    for (const scope of ["user", "machine"] as const) {
      for (const library of tssRuntime) {
        definitions.push(await copyComponent({
          name: `linux-tss-${scope}-${library.soname}`,
          source: library.source,
          relativePath: `native/${library.soname}`,
          installScope: scope,
          roles: [],
          executable: false,
        }));
      }
    }
  }
  if (macosSigning) {
    await signMacosPayloadBinaries(
      definitions
        .filter((definition) =>
          definition.name.startsWith("native-platform-crypto-")
          || definition.name.startsWith("node-runtime-")
          )
        .map((definition) => ({
          path: definition.source,
          runtimeEntitlements: definition.name.startsWith("node-runtime-"),
        })),
      macosArchitecture(architecture),
      macosSigning,
    );
  }
  const components = await Promise.all(definitions.map(componentRecord));
  const unsigned = DeviceReleaseManifestSchema.parse({
    schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
    releaseId: `drel_${version.replace(/[^A-Za-z0-9._-]/g, "-")}`,
    version,
    builtAt: new Date().toISOString(),
    platform: targetPlatform,
    architecture,
    minimumBrokerContractVersion,
    maximumBrokerContractVersion: CONTRACT_VERSION,
    components,
    lifecycleRunnerVersion: version,
    rollback,
    signingKeyId,
    signature: "unsigned-placeholder-value-with-sufficient-length",
  });
  const manifest = DeviceReleaseManifestSchema.parse({
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(deviceReleaseManifestPayload(unsigned)),
      signingKey,
    ).toString("base64url"),
  });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(
    resolve(payload, "manifest.json"),
    manifestBytes,
    { encoding: "utf8", mode: 0o644 },
  );
  const updateArtifact = resolve(
    output,
    `faultline-update-${targetPlatform}-${architecture}-${version}.tgz`,
  );
  await tar.c({
    cwd: payload,
    file: updateArtifact,
    gzip: true,
    portable: true,
    noMtime: true,
  }, devicePayloadEntries());
  const updateArtifactBytes = await readFile(updateArtifact);

  const installer = targetPlatform === "windows"
    ? (await buildWindowsDeviceInstaller({
        version,
        architecture: windowsArchitecture(architecture),
        payloadRoot: payload,
        outputDirectory: output,
        releaseTrust: trust,
        brokerOrigin,
      })).artifact
    : targetPlatform === "macos"
      ? (await buildMacosDeviceInstaller({
          version,
          architecture: macosArchitecture(architecture),
          payloadRoot: payload,
          outputDirectory: output,
          releaseTrust: trust,
          brokerOrigin,
        })).artifact
      : await buildLinuxReleaseInstaller();
  const installerBytes = await readFile(installer);
  const artifactSignature = sign(null, installerBytes, signingKey).toString("base64");
  const catalog = DeviceReleaseCatalogRecordSchema.parse({
    schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
    releaseId: manifest.releaseId,
    version,
    platform: targetPlatform,
    architecture,
    manifestSha256: sha256(manifestBytes),
    artifact: {
      filename: installer.slice(installer.lastIndexOf("\\") + 1).split("/").at(-1),
      size: (await stat(installer)).size,
      sha256: sha256(installerBytes),
      signature: artifactSignature,
      signingKeyId,
    },
    updateArtifact: {
      filename: updateArtifact.slice(updateArtifact.lastIndexOf("\\") + 1).split("/").at(-1),
      size: (await stat(updateArtifact)).size,
      sha256: sha256(updateArtifactBytes),
      signature: sign(null, updateArtifactBytes, signingKey).toString("base64"),
      signingKeyId,
    },
    builtAt: manifest.builtAt,
  });
  await writeFile(
    resolve(output, "release.json"),
    `${JSON.stringify(catalog, null, 2)}\n`,
    { encoding: "utf8", mode: 0o644 },
  );
  await mkdir(dirname(destination), { recursive: true });
  await rename(output, destination);
  process.stdout.write(`${destination}\n`);

  async function buildLinuxReleaseInstaller(): Promise<string> {
    const archive = resolve(output, `faultline-linux-${architecture}-${version}.tgz`);
    await tar.c({
      cwd: payload,
      file: archive,
      gzip: true,
      portable: true,
      noMtime: true,
    }, devicePayloadEntries());
    const archiveBytes = await readFile(archive);
    const archiveSignature = sign(null, archiveBytes, signingKey).toString("base64");
    const releasePublicKey = signingPublicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const result = await buildLinuxInstaller(
      archive,
      archiveSignature,
      releasePublicKey,
    );
    await rm(archive, { force: true });
    return result;
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}

interface ComponentDefinition {
  name: string;
  source: string;
  relativePath: string;
  installScope: "user" | "machine";
  roles: Array<"developer" | "intake">;
  executable?: boolean;
}

async function bundleComponent(input: Omit<ComponentDefinition, "source"> & {
  source: string;
  defines?: Record<string, string>;
}): Promise<ComponentDefinition> {
  const target = resolve(payload, input.relativePath);
  await bundleSource(input.source, target, input.defines);
  return { ...input, source: target };
}

async function bundleSource(
  source: string,
  target: string,
  defines: Record<string, string> = {},
): Promise<string> {
  await mkdir(dirname(target), { recursive: true });
  await build({
    entryPoints: [resolve(source)],
    outfile: target,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: "import { createRequire as __faultlineCreateRequire } from \"node:module\"; const require = __faultlineCreateRequire(import.meta.url);",
    },
    sourcemap: false,
    define: {
      ...defines,
      "process.env.FAULTLINE_AGENT_VERSION": JSON.stringify(version),
      "process.env.npm_package_version": JSON.stringify(version),
    },
    external: ["@primno/dpapi"],
    logLevel: "warning",
  });
  return target;
}

async function copyComponent(input: ComponentDefinition): Promise<ComponentDefinition> {
  const target = resolve(payload, input.relativePath);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(resolve(input.source), target);
  return { ...input, source: target };
}

async function componentRecord(
  definition: ComponentDefinition,
): Promise<DeviceReleaseComponent> {
  const content = await readFile(definition.source);
  return {
    name: definition.name,
    version,
    relativePath: definition.relativePath.replace(/\\/g, "/"),
    size: content.byteLength,
    sha256: sha256(content),
    installScope: definition.installScope,
    roles: definition.roles,
    executable: definition.executable ?? true,
  };
}

async function buildLinuxInstaller(
  archive: string,
  archiveSignature: string,
  releasePublicKey: string,
): Promise<string> {
  const target = resolve(output, `faultline-linux-${architecture}-${version}.run`);
  const header = [
    "#!/bin/sh",
    "set -eu",
    "payload_line=$(awk '/^__FAULTLINE_PAYLOAD_BELOW__$/ { print NR + 1; exit }' \"$0\")",
    "if [ -z \"$payload_line\" ]; then echo 'Faultline payload marker is missing.' >&2; exit 1; fi",
    "work=$(mktemp -d \"${TMPDIR:-/tmp}/faultline-install.XXXXXX\")",
    "cleanup() { rm -rf \"$work\"; }",
    "trap cleanup EXIT HUP INT TERM",
    "tail -n \"+$payload_line\" \"$0\" > \"$work/payload.tgz\"",
    `printf '%s' ${shellQuote(archiveSignature)} | base64 -d > \"$work/payload.signature\"`,
    "cat > \"$work/release-public.pem\" <<'__FAULTLINE_RELEASE_PUBLIC_KEY__'",
    releasePublicKey.trimEnd(),
    "__FAULTLINE_RELEASE_PUBLIC_KEY__",
    "if ! command -v openssl >/dev/null 2>&1; then",
    "  echo 'OpenSSL is required to verify the Faultline installer.' >&2",
    "  exit 1",
    "fi",
    "if ! openssl pkeyutl -verify -pubin -inkey \"$work/release-public.pem\" -rawin -in \"$work/payload.tgz\" -sigfile \"$work/payload.signature\" >/dev/null 2>&1; then",
    "  echo 'Faultline installer signature verification failed.' >&2",
    "  exit 1",
    "fi",
    "tar -xzf \"$work/payload.tgz\" -C \"$work\"",
    "if [ \"${1:-}\" = \"--verify-only\" ]; then",
    `  \"$work/runtime/user/${nodeFilename()}\" \"$work/bin/faultline-manager.js\" verify --payload-root \"$work\"`,
    "elif [ \"${1:-}\" = \"--repair\" ]; then",
    "  shift",
    `  \"$work/runtime/user/${nodeFilename()}\" \"$work/bin/faultline-manager.js\" repair --payload-root \"$work\" \"$@\"`,
    "elif [ \"${1:-}\" = \"--upgrade\" ]; then",
    "  shift",
    `  \"$work/runtime/user/${nodeFilename()}\" \"$work/bin/faultline-manager.js\" package-upgrade --payload-root \"$work\" \"$@\"`,
    "else",
    `  \"$work/runtime/user/${nodeFilename()}\" \"$work/bin/faultline-manager.js\" install --payload-root \"$work\"`,
    "fi",
    "exit $?",
    "__FAULTLINE_PAYLOAD_BELOW__",
    "",
  ].join("\n");
  await writeFile(target, header, { encoding: "utf8", mode: 0o755 });
  await appendFile(target, await readFile(archive));
  await chmod(target, 0o755);
  return target;
}

function currentPlatform(): "windows" | "macos" | "linux" {
  if (platform() === "win32") return "windows";
  if (platform() === "darwin") return "macos";
  return "linux";
}

function releaseArchitecture(
  target: "windows" | "macos" | "linux",
): "x64" | "arm64" {
  const configured = process.env.FAULTLINE_DEVICE_RELEASE_TARGET_ARCHITECTURE?.trim();
  const value = configured || arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Unsupported release architecture ${value}.`);
  }
  if (configured && target !== "windows" && value !== arch()) {
    throw new Error("Cross-architecture Device packaging is supported only for Windows.");
  }
  return value;
}

function windowsArchitecture(value: "x64" | "arm64"): "x64" | "arm64" {
  return value;
}

function macosArchitecture(value: "x64" | "arm64"): MacosArchitecture {
  return value;
}

function nodeFilename(): string {
  return targetPlatform === "windows" ? "node.exe" : "node";
}

function devicePayloadEntries(): string[] {
  return [
    "manifest.json",
    "bin",
    "native",
    ...(targetPlatform === "windows" ? ["node_modules"] : []),
    "runtime",
  ];
}

function nativePlatformCryptoFilename(): string {
  if (targetPlatform === "windows" && architecture === "arm64") {
    return "faultline-platform-crypto.win32-arm64.exe";
  }
  const runtimePlatform = targetPlatform === "windows"
    ? "win32"
    : targetPlatform === "macos" ? "darwin" : "linux";
  return `faultline-platform-crypto.${runtimePlatform}-${architecture}.node`;
}

async function prepareWindowsInputs(
  buildRoot: string,
  targetArchitecture: WindowsArchitecture,
): Promise<{ node: string; crypto: string; service: string }> {
  const configuredNode = process.env.FAULTLINE_WINDOWS_NODE_RUNTIME_PATH?.trim();
  const node = (configuredNode || process.arch !== targetArchitecture)
    ? await acquireWindowsNodeRuntime(
        resolve(buildRoot, `node-${targetArchitecture}.exe`),
        targetArchitecture,
        {
          configuredPath: configuredNode,
          configuredSha256: process.env.FAULTLINE_WINDOWS_NODE_RUNTIME_SHA256,
        },
      )
    : process.execPath;
  await assertPortableExecutableArchitecture(node, targetArchitecture);
  await assertPortableExecutableArchitecture(
    resolve(`node_modules/@primno/dpapi/prebuilds/win32-${targetArchitecture}/@primno+dpapi.node`),
    targetArchitecture,
  );

  if (targetArchitecture === "x64") {
    const crypto = nativePlatformCryptoSource();
    await assertPortableExecutableArchitecture(crypto, targetArchitecture);
    const service = await acquireWindowsServiceWrapper(
      resolve(buildRoot, "FaultlineIntake.exe"),
    );
    await assertPortableExecutableArchitecture(service, targetArchitecture);
    return {
      node,
      crypto,
      service,
    };
  }
  return {
    node,
    crypto: await buildWindowsManagedRuntime(
      "crypto",
      targetArchitecture,
      resolve(buildRoot, "Faultline.WindowsCryptoHelper.exe"),
    ),
    service: await buildWindowsManagedRuntime(
      "service",
      targetArchitecture,
      resolve(buildRoot, "FaultlineIntake.exe"),
    ),
  };
}

async function assertMacosReleaseInputs(
  targetArchitecture: MacosArchitecture,
): Promise<void> {
  await Promise.all([
    assertMachOArchitecture(process.execPath, targetArchitecture),
    assertMachOArchitecture(nativePlatformCryptoSource(), targetArchitecture),
  ]);
}

function windowsDpapiComponents(
  targetArchitecture: WindowsArchitecture,
): ComponentDefinition[] {
  const files = [
    {
      key: "dpapi-package",
      source: "node_modules/@primno/dpapi/package.json",
      relativePath: "node_modules/@primno/dpapi/package.json",
    },
    {
      key: "dpapi-index",
      source: "node_modules/@primno/dpapi/dist/index.js",
      relativePath: "node_modules/@primno/dpapi/dist/index.js",
    },
    {
      key: "dpapi-native",
      source: `node_modules/@primno/dpapi/prebuilds/win32-${targetArchitecture}/@primno+dpapi.node`,
      relativePath: `node_modules/@primno/dpapi/prebuilds/win32-${targetArchitecture}/@primno+dpapi.node`,
    },
    {
      key: "node-gyp-build-package",
      source: "node_modules/node-gyp-build/package.json",
      relativePath: "node_modules/node-gyp-build/package.json",
    },
    {
      key: "node-gyp-build-index",
      source: "node_modules/node-gyp-build/index.js",
      relativePath: "node_modules/node-gyp-build/index.js",
    },
    {
      key: "node-gyp-build-loader",
      source: "node_modules/node-gyp-build/node-gyp-build.js",
      relativePath: "node_modules/node-gyp-build/node-gyp-build.js",
    },
  ];
  return (["user", "machine"] as const).flatMap((scope) =>
    files.map((file) => ({
      name: `windows-${file.key}-${scope}`,
      source: file.source,
      relativePath: file.relativePath,
      installScope: scope,
      roles: [],
      executable: false,
    })));
}

function nativePlatformCryptoSource(): string {
  return resolve(
    "packages/platform-crypto-native/build/Release/faultline_platform_crypto.node",
  );
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function secureOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("FAULTLINE_BROKER_ORIGIN must use HTTPS outside localhost.");
  }
  return url.toString();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function requiredArgument(index: number, label: string): string {
  const value = process.argv[index]?.trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value)) {
    throw new Error(`Usage: tsx scripts/build-device-release.ts <${label}>`);
  }
  return value;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required in the protected release build environment.`);
  return value;
}

function releaseMinimumBrokerContractVersion(): number {
  const configured = process.env.FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION?.trim();
  if (!configured) return CONTRACT_VERSION;
  if (!/^[1-9]\d*$/.test(configured)) {
    throw new Error("FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION must be a positive integer.");
  }
  const value = Number(configured);
  if (!Number.isSafeInteger(value) || value > CONTRACT_VERSION) {
    throw new Error(
      `FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION must not exceed ${CONTRACT_VERSION}.`,
    );
  }
  return value;
}

function assertContained(root: string, target: string): void {
  const prefix = `${resolve(root)}${process.platform === "win32" ? "\\" : "/"}`;
  if (!resolve(target).startsWith(prefix)) throw new Error("Release output escaped its configured root.");
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true).catch(() => false);
}
