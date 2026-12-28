import { copyFile, mkdir, rm } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { Arch, build, Platform, type Configuration } from "electron-builder";
import { verifyAuthenticode, type AuthenticodeIdentity } from "./windows-authenticode.js";

export interface WindowsDeviceInstallerOptions {
  version: string;
  architecture: "x64" | "arm64";
  payloadRoot: string;
  outputDirectory: string;
  releaseTrust: string;
  brokerOrigin: string;
}

export interface WindowsDeviceInstallerResult {
  artifact: string;
  signer: AuthenticodeIdentity;
}

export async function buildWindowsDeviceInstaller(
  options: WindowsDeviceInstallerOptions,
): Promise<WindowsDeviceInstallerResult> {
  if (process.platform !== "win32") {
    throw new Error("The Windows Device installer must be built and signed on Windows.");
  }
  assertWindowsSigningConfiguration();
  const projectDirectory = resolve("apps/desktop");
  const builderOutput = resolve(options.outputDirectory, ".electron-builder");
  assertContained(options.outputDirectory, builderOutput);
  try {
    await buildDesktop(options, projectDirectory);
    const artifacts = await build({
      projectDir: projectDirectory,
      targets: Platform.WINDOWS.createTarget(
        ["nsis"],
        windowsBuilderArchitecture(options.architecture),
      ),
      publish: "never",
      config: windowsDeviceBuilderConfiguration(options, builderOutput),
    });
    const built = artifacts.filter((path) =>
      path.toLowerCase().endsWith(".exe")
      && basename(path).startsWith("Faultline-Device-"));
    if (built.length !== 1 || !built[0]) {
      throw new Error(
        `Expected one signed Windows Device installer, received ${built.length}.`,
      );
    }
    const signer = await verifyAuthenticode(built[0]);
    const destination = resolve(options.outputDirectory, basename(built[0]));
    await mkdir(options.outputDirectory, { recursive: true });
    await copyFile(built[0], destination);
    await verifyAuthenticode(destination);
    return { artifact: destination, signer };
  } finally {
    await rm(builderOutput, { recursive: true, force: true });
  }
}

export function windowsBuilderArchitecture(
  architecture: "x64" | "arm64",
): Arch {
  return architecture === "arm64" ? Arch.arm64 : Arch.x64;
}

export function windowsDeviceBuilderConfiguration(
  options: WindowsDeviceInstallerOptions,
  builderOutput = resolve(options.outputDirectory, ".electron-builder"),
): Configuration {
  const certificateSha1 =
    process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1?.trim();
  const publisherName =
    process.env.FAULTLINE_WINDOWS_PUBLISHER_NAME?.trim();
  return {
    extraMetadata: { version: options.version },
    artifactName: "Faultline-Device-${version}-windows-${arch}-setup.${ext}",
    directories: {
      output: builderOutput,
      buildResources: resolve("apps/desktop/build"),
    },
    extraResources: [{
      from: resolve(options.payloadRoot),
      to: "device-payload",
      filter: ["**/*"],
    }],
    extraFiles: [{
      from: resolve(
        `node_modules/@primno/dpapi/prebuilds/win32-${options.architecture}`,
      ),
      to: `prebuilds/win32-${options.architecture}`,
      filter: ["@primno+dpapi.node"],
    }],
    win: {
      target: ["nsis"],
      icon: resolve("apps/desktop/icon.ico"),
      forceCodeSigning: true,
      verifyUpdateCodeSignature: true,
      signtoolOptions: {
        signingHashAlgorithms: ["sha256"],
        // DigiCert publishes its RFC 3161 responder on HTTP and signtool
        // rejects the HTTPS host; the timestamp token itself is TSA-signed.
        rfc3161TimeStampServer: "http://timestamp.digicert.com",
        ...(publisherName ? { publisherName: [publisherName] } : {}),
        ...(certificateSha1 ? { certificateSha1 } : {}),
      },
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowElevation: true,
      allowToChangeInstallationDirectory: true,
      runAfterFinish: true,
      createDesktopShortcut: false,
      createStartMenuShortcut: true,
      deleteAppDataOnUninstall: false,
    },
  };
}

export function assertWindowsSigningConfiguration(): void {
  const link = process.env.WIN_CSC_LINK?.trim() || process.env.CSC_LINK?.trim();
  const thumbprint = process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1?.trim();
  if (thumbprint && !/^[A-Fa-f0-9]{40}$/.test(thumbprint)) {
    throw new Error("FAULTLINE_WINDOWS_CERTIFICATE_SHA1 must be a 40-character SHA-1 thumbprint.");
  }
  if (!link && !thumbprint) {
    throw new Error(
      "Protected Windows release build requires WIN_CSC_LINK/CSC_LINK or FAULTLINE_WINDOWS_CERTIFICATE_SHA1; unsigned publication is forbidden.",
    );
  }
}

function assertContained(root: string, candidate: string): void {
  const child = relative(resolve(root), resolve(candidate));
  if (!child || child === ".." || child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    || isAbsolute(child)) {
    throw new Error("Windows builder scratch directory escaped its release output root.");
  }
}

async function buildDesktop(
  options: WindowsDeviceInstallerOptions,
  projectDirectory: string,
): Promise<void> {
  const npmCli = process.env.npm_execpath?.trim();
  const command = npmCli ? process.execPath : "npm.cmd";
  const npmArguments = npmCli ? [npmCli, "run", "build"] : ["run", "build"];
  const { execFile } = await import("node:child_process");
  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      command,
      npmArguments,
      {
        cwd: projectDirectory,
        env: {
          ...process.env,
          FAULTLINE_DESKTOP_RELEASE_TRUST: options.releaseTrust,
          FAULTLINE_DESKTOP_BROKER_ORIGIN: options.brokerOrigin,
        },
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error) => error ? reject(error) : resolvePromise(),
    );
  });
}
