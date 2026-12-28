import { createPublicKey, verify } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  Arch,
  build,
  Platform,
  type Configuration,
  type WindowsConfiguration,
} from "electron-builder";
import { WindowsHelperCryptoBinding } from "@faultline/platform-crypto";
import { assertPortableExecutableArchitecture } from "./portable-executable.js";
import { windowsDeviceBuilderConfiguration } from "./windows-device-installer.js";
import { buildWindowsManagedRuntime } from "./windows-managed-runtime.js";
import { acquireWindowsNodeRuntime } from "./windows-node-runtime.js";

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Windows ARM64 cross-build verification requires a Windows x64 build station.");
}

const execute = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "faultline-windows-arm64-verify-"));
let conformanceKeyId: string | undefined;
let conformanceBinding: WindowsHelperCryptoBinding | undefined;

try {
  const arm64 = resolve(root, "arm64");
  const crypto = await buildWindowsManagedRuntime(
    "crypto",
    "arm64",
    resolve(arm64, "Faultline.WindowsCryptoHelper.exe"),
  );
  const service = await buildWindowsManagedRuntime(
    "service",
    "arm64",
    resolve(arm64, "FaultlineIntake.exe"),
  );
  const node = await acquireWindowsNodeRuntime(
    resolve(arm64, "node.exe"),
    "arm64",
  );
  const dpapi = resolve(
    "node_modules/@primno/dpapi/prebuilds/win32-arm64/@primno+dpapi.node",
  );
  await Promise.all([
    assertPortableExecutableArchitecture(crypto, "arm64"),
    assertPortableExecutableArchitecture(service, "arm64"),
    assertPortableExecutableArchitecture(node, "arm64"),
    assertPortableExecutableArchitecture(dpapi, "arm64"),
  ]);

  const x64Crypto = await buildWindowsManagedRuntime(
    "crypto",
    "x64",
    resolve(root, "x64", "Faultline.WindowsCryptoHelper.exe"),
  );
  conformanceBinding = new WindowsHelperCryptoBinding(x64Crypto);
  const capability = await conformanceBinding.probe(root);
  if (!capability.available || !capability.hardwareBacked) {
    throw new Error("The managed hardware-identity helper could not use this station's Windows TPM.");
  }
  const key = await conformanceBinding.createKey(
    root,
    "device",
    "ARM64 package build conformance",
  );
  conformanceKeyId = key.keyId;
  const signature = await conformanceBinding.sign(
    root,
    key.keyId,
    "faultline-windows-arm64-package-verification",
  );
  if (!verify(
    "sha256",
    Buffer.from("faultline-windows-arm64-package-verification"),
    createPublicKey({ key: key.publicJwk, format: "jwk" }),
    Buffer.from(signature.signature, "base64url"),
  )) {
    throw new Error("The managed Windows TPM helper produced an invalid signature.");
  }
  await conformanceBinding.deleteKey(root, key.keyId);
  conformanceKeyId = undefined;

  const electron = await verifyElectronArm64(root);
  process.stdout.write([
    "Windows ARM64 package cross-build verification passed:",
    `- managed TPM helper: ${basename(crypto)} (ARM64)`,
    `- managed Intake service host: ${basename(service)} (ARM64)`,
    `- checksum-bound Node runtime: ${basename(node)} (ARM64)`,
    "- packaged DPAPI native dependency: ARM64",
    `- unpacked Electron application: ${basename(electron)} (ARM64)`,
    "- x64 build-station TPM create/sign/verify/delete conformance passed",
    "",
  ].join("\n"));
} finally {
  if (conformanceKeyId && conformanceBinding) {
    await conformanceBinding.deleteKey(root, conformanceKeyId).catch(() => undefined);
  }
  await rm(root, { recursive: true, force: true });
}

async function verifyElectronArm64(temporaryRoot: string): Promise<string> {
  const projectDirectory = resolve("apps/desktop");
  const npmCli = process.env.npm_execpath?.trim();
  await execute(
    npmCli ? process.execPath : "npm.cmd",
    npmCli ? [npmCli, "run", "build"] : ["run", "build"],
    {
      cwd: projectDirectory,
      env: {
        ...process.env,
        FAULTLINE_DESKTOP_RELEASE_TRUST: "{}",
        FAULTLINE_DESKTOP_BROKER_ORIGIN: "https://faultline.invalid/",
      },
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const payload = resolve(temporaryRoot, "payload");
  await mkdir(payload, { recursive: true });
  await writeFile(resolve(payload, "arm64-verification.txt"), "arm64\n", "utf8");
  const output = resolve(temporaryRoot, "electron");
  const production = windowsDeviceBuilderConfiguration({
    version: "0.0.0-arm64-verification",
    architecture: "arm64",
    payloadRoot: payload,
    outputDirectory: output,
    releaseTrust: "{}",
    brokerOrigin: "https://faultline.invalid/",
  }, output);
  const win = production.win as WindowsConfiguration;
  const configuration: Configuration = {
    ...production,
    directories: { output },
    win: { ...win, target: ["dir"], forceCodeSigning: false },
  };
  const priorDiscovery = process.env.CSC_IDENTITY_AUTO_DISCOVERY;
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  try {
    await build({
      projectDir: projectDirectory,
      targets: Platform.WINDOWS.createTarget(["dir"], Arch.arm64),
      publish: "never",
      config: configuration,
    });
  } finally {
    if (priorDiscovery === undefined) delete process.env.CSC_IDENTITY_AUTO_DISCOVERY;
    else process.env.CSC_IDENTITY_AUTO_DISCOVERY = priorDiscovery;
  }
  const executable = await findNamedFile(output, "Faultline.exe");
  await assertPortableExecutableArchitecture(executable, "arm64");
  const root = resolve(executable, "..");
  await Promise.all([
    findNamedFile(root, "arm64-verification.txt"),
    findNamedFile(root, "@primno+dpapi.node"),
  ]);
  return executable;
}

async function findNamedFile(root: string, name: string): Promise<string> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = resolve(root, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    if (entry.isDirectory()) {
      const nested = await findNamedFile(path, name).catch(() => undefined);
      if (nested) return nested;
    }
  }
  throw new Error(`ARM64 package verification could not find ${name}.`);
}
