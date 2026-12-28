import { execFile } from "node:child_process";
import {
  copyFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  Arch,
  build,
  Platform,
  type Configuration,
} from "electron-builder";
import {
  assertMachOArchitecture,
  type MacosArchitecture,
} from "./mach-o.js";
import { assertPackageDirectoryMatches } from "./package-directory-verifier.js";

export interface MacosDeviceInstallerOptions {
  version: string;
  architecture: MacosArchitecture;
  payloadRoot: string;
  outputDirectory: string;
  releaseTrust: string;
  brokerOrigin: string;
}

export interface MacosPackageIdentity {
  teamId: string;
  application: "Developer ID Application";
  installer: "Developer ID Installer";
  notarized: true;
  stapled: true;
}

export interface MacosDeviceInstallerResult {
  artifact: string;
  signer: MacosPackageIdentity;
}

export type MacosPackageTrust = Omit<MacosPackageIdentity, "application">;

export type MacosCommandRunner = (
  command: string,
  arguments_: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

export async function buildMacosDeviceInstaller(
  options: MacosDeviceInstallerOptions,
): Promise<MacosDeviceInstallerResult> {
  if (process.platform !== "darwin") {
    throw new Error("The macOS Device installer must be built, signed, and notarized on macOS.");
  }
  const signing = assertMacosSigningConfiguration();
  const projectDirectory = resolve("apps/desktop");
  const builderOutput = resolve(options.outputDirectory, ".electron-builder");
  assertContained(options.outputDirectory, builderOutput);
  try {
    await buildDesktop(options, projectDirectory);
    const packageScripts = await prepareMacosPackageScripts(builderOutput);
    const artifacts = await build({
      projectDir: projectDirectory,
      targets: Platform.MAC.createTarget(
        ["pkg"],
        macosBuilderArchitecture(options.architecture),
      ),
      publish: "never",
      config: macosDeviceBuilderConfiguration(
        options,
        builderOutput,
        process.env,
        packageScripts,
      ),
    });
    const built = artifacts.filter((path) =>
      path.endsWith(".pkg")
      && basename(path).startsWith("Faultline-Device-"));
    if (built.length !== 1 || !built[0]) {
      throw new Error(
        `Expected one signed and notarized macOS Device package, received ${built.length}.`,
      );
    }
    const source = await boundedRegularFile(built[0]);
    const destination = resolve(options.outputDirectory, basename(source));
    await mkdir(options.outputDirectory, { recursive: true });
    await copyFile(source, destination);
    const signer = await verifyMacosDevicePackage(destination, {
      architecture: options.architecture,
      payloadRoot: options.payloadRoot,
      teamId: signing.teamId,
    });
    return { artifact: destination, signer };
  } finally {
    await rm(builderOutput, { recursive: true, force: true });
  }
}

export function macosBuilderArchitecture(
  architecture: MacosArchitecture,
): Arch {
  return architecture === "arm64" ? Arch.arm64 : Arch.x64;
}

export function macosDeviceBuilderConfiguration(
  options: MacosDeviceInstallerOptions,
  builderOutput = resolve(options.outputDirectory, ".electron-builder"),
  environment: NodeJS.ProcessEnv = process.env,
  packageScripts = resolve(builderOutput, "pkg-scripts"),
): Configuration {
  const applicationIdentity =
    environment.FAULTLINE_MACOS_APPLICATION_IDENTITY?.trim()
    || environment.CSC_NAME?.trim();
  const installerIdentity =
    environment.FAULTLINE_MACOS_INSTALLER_IDENTITY?.trim();
  return {
    appId: "app.faultline.desktop",
    productName: "Faultline",
    extraMetadata: { version: options.version },
    artifactName: "Faultline-Device-${version}-macos-${arch}.${ext}",
    directories: {
      output: builderOutput,
      buildResources: resolve("apps/desktop/build"),
    },
    forceCodeSigning: true,
    extraResources: [{
      from: resolve(options.payloadRoot),
      to: "device-payload",
      filter: ["**/*"],
    }],
    mac: {
      target: ["pkg"],
      icon: resolve("apps/desktop/icon.png"),
      category: "public.app-category.developer-tools",
      type: "distribution",
      hardenedRuntime: true,
      gatekeeperAssess: false,
      strictVerify: true,
      notarize: true,
      minimumSystemVersion: "14.0",
      entitlements: resolve("apps/desktop/build/entitlements.mac.plist"),
      entitlementsInherit: resolve(
        "apps/desktop/build/entitlements.mac.inherit.plist",
      ),
      signIgnore:
        "^.*Contents/Resources/device-payload/(native|runtime)/.*$",
      ...(applicationIdentity
        ? {
            identity: applicationIdentity.replace(
              /^Developer ID Application:\s*/,
              "",
            ),
          }
        : {}),
    },
    pkg: {
      installLocation: "/Applications",
      allowAnywhere: false,
      allowCurrentUserHome: false,
      allowRootDirectory: true,
      isRelocatable: false,
      isVersionChecked: true,
      hasStrictIdentifier: true,
      overwriteAction: "upgrade",
      scripts: packageScripts,
      ...(installerIdentity
        ? {
            identity: installerIdentity.replace(
              /^Developer ID Installer:\s*/,
              "",
            ),
          }
        : {}),
    },
  };
}

async function prepareMacosPackageScripts(
  builderOutput: string,
): Promise<string> {
  const scripts = resolve(builderOutput, "pkg-scripts");
  assertContained(builderOutput, scripts);
  await mkdir(scripts, { recursive: true });
  const postinstall = resolve(scripts, "postinstall");
  await writeFile(postinstall, [
    "#!/bin/sh",
    "set -eu",
    "record='/Library/Application Support/Faultline/config/installation.json'",
    "payload='/Applications/Faultline.app/Contents/Resources/device-payload'",
    "runtime=\"$payload/runtime/machine/node\"",
    "updater=\"$payload/bin/machine/macos-package-upgrade.js\"",
    "if [ ! -f \"$record\" ]; then exit 0; fi",
    "if [ ! -x \"$runtime\" ] || [ ! -f \"$updater\" ]; then",
    "  echo 'Faultline package upgrade payload is incomplete.' >&2",
    "  exit 1",
    "fi",
    "\"$runtime\" \"$updater\"",
    "exit $?",
    "",
  ].join("\n"), {
    encoding: "utf8",
    mode: 0o755,
  });
  await chmod(postinstall, 0o755);
  return scripts;
}

export function assertMacosSigningConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): { teamId: string; applicationIdentity: string; installerIdentity: string } {
  const teamId = environment.FAULTLINE_MACOS_TEAM_ID?.trim() ?? "";
  if (!/^[A-Z0-9]{10}$/.test(teamId)) {
    throw new Error(
      "Protected macOS release build requires a 10-character FAULTLINE_MACOS_TEAM_ID.",
    );
  }
  const applicationIdentity =
    environment.FAULTLINE_MACOS_APPLICATION_IDENTITY?.trim()
    || environment.CSC_NAME?.trim()
    || "";
  const installerIdentity =
    environment.FAULTLINE_MACOS_INSTALLER_IDENTITY?.trim()
    || "";
  if (!applicationIdentity || !installerIdentity) {
    throw new Error(
      "Protected macOS release build requires explicit keychain-resident Developer ID Application and Developer ID Installer identities.",
    );
  }

  const notaryGroups = [
    ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"],
    ["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"],
    ["APPLE_KEYCHAIN_PROFILE"],
  ] as const;
  if (nonempty(environment.APPLE_KEYCHAIN)
    && !nonempty(environment.APPLE_KEYCHAIN_PROFILE)) {
    throw new Error(
      "Protected macOS notarization configuration has an incomplete APPLE_KEYCHAIN credential set.",
    );
  }
  let completeGroups = 0;
  for (const fields of notaryGroups) {
    const present = fields.filter((field) => nonempty(environment[field])).length;
    if (present > 0 && present < fields.length) {
      throw new Error(
        `Protected macOS notarization configuration has an incomplete ${fields[0]} credential set.`,
      );
    }
    if (present === fields.length) completeGroups += 1;
  }
  if (completeGroups !== 1) {
    throw new Error(
      "Protected macOS release build requires exactly one complete Apple notarization credential set.",
    );
  }
  const notarizationTeam = environment.APPLE_TEAM_ID?.trim();
  if (notarizationTeam && notarizationTeam !== teamId) {
    throw new Error(
      "APPLE_TEAM_ID must match FAULTLINE_MACOS_TEAM_ID for protected publication.",
    );
  }
  return { teamId, applicationIdentity, installerIdentity };
}

export async function signMacosPayloadBinaries(
  binaries: readonly {
    path: string;
    runtimeEntitlements: boolean;
  }[],
  architecture: MacosArchitecture,
  signing: {
    teamId: string;
    applicationIdentity: string;
  },
  runner: MacosCommandRunner = runCommand,
): Promise<void> {
  const unique = new Map<string, boolean>();
  for (const binary of binaries) {
    const path = resolve(binary.path);
    unique.set(path, (unique.get(path) ?? false) || binary.runtimeEntitlements);
  }
  if (!unique.size) {
    throw new Error("The macOS Device payload has no native binaries to sign.");
  }
  for (const [path, runtimeEntitlements] of unique) {
    await boundedRegularFile(path);
    await assertMachOArchitecture(path, architecture);
    const arguments_ = [
      "--force",
      "--sign", signing.applicationIdentity,
      "--timestamp",
      "--options", "runtime",
      ...(runtimeEntitlements
        ? [
            "--entitlements",
            resolve("apps/desktop/build/entitlements.mac.inherit.plist"),
          ]
        : []),
      path,
    ];
    await runner("/usr/bin/codesign", arguments_);
    await runner(
      "/usr/bin/codesign",
      ["--verify", "--strict", "--verbose=4", path],
    );
    const identity = combined(await runner(
      "/usr/bin/codesign",
      ["--display", "--verbose=4", path],
    ));
    if (!identity.includes("Authority=Developer ID Application:")
      || !identity.includes(`TeamIdentifier=${signing.teamId}`)) {
      throw new Error(
        "A macOS payload binary is not signed by the expected Developer ID Application.",
      );
    }
    await assertMachOArchitecture(path, architecture);
  }
}

export async function verifyMacosPackageTrust(
  packagePath: string,
  teamId: string,
  runner: MacosCommandRunner = runCommand,
): Promise<MacosPackageTrust> {
  if (!/^[A-Z0-9]{10}$/.test(teamId)) {
    throw new Error("The expected macOS signing team identifier is invalid.");
  }
  const artifact = resolve(packagePath);
  const pkgSignature = combined(await runner(
    "/usr/sbin/pkgutil",
    ["--check-signature", artifact],
  ));
  if (!pkgSignature.includes("Developer ID Installer:")
    || !pkgSignature.includes(`(${teamId})`)) {
    throw new Error("macOS package is not signed by the expected Developer ID Installer.");
  }
  await runner(
    "/usr/sbin/spctl",
    ["--assess", "--type", "install", "--verbose=4", artifact],
  );
  await runner("/usr/bin/xcrun", ["stapler", "validate", artifact]);
  return {
    teamId,
    installer: "Developer ID Installer",
    notarized: true,
    stapled: true,
  };
}

async function verifyMacosDevicePackage(
  packagePath: string,
  options: {
    architecture: MacosArchitecture;
    payloadRoot: string;
    teamId: string;
  },
): Promise<MacosPackageIdentity> {
  const signer = await verifyMacosPackageTrust(packagePath, options.teamId);
  const scratch = await mkdtemp(resolve(tmpdir(), "faultline-macos-package-"));
  const expanded = resolve(scratch, "expanded");
  try {
    await runCommand(
      "/usr/sbin/pkgutil",
      ["--expand-full", resolve(packagePath), expanded],
    );
    const app = await findNamedDirectory(expanded, "Faultline.app");
    const executable = resolve(app, "Contents", "MacOS", "Faultline");
    await assertMachOArchitecture(executable, options.architecture);
    const signature = combined(await runCommand(
      "/usr/bin/codesign",
      ["--display", "--verbose=4", app],
    ));
    if (!signature.includes("Authority=Developer ID Application:")
      || !signature.includes(`TeamIdentifier=${options.teamId}`)) {
      throw new Error("macOS application is not signed by the expected Developer ID Application.");
    }
    await runCommand(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", "--verbose=4", app],
    );
    await runCommand(
      "/usr/sbin/spctl",
      ["--assess", "--type", "execute", "--verbose=4", app],
    );
    await assertPackageDirectoryMatches(
      options.payloadRoot,
      resolve(app, "Contents", "Resources", "device-payload"),
    );
    return {
      ...signer,
      application: "Developer ID Application",
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function findNamedDirectory(
  root: string,
  name: string,
  budget = { entries: 50_000 },
): Promise<string> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    budget.entries -= 1;
    if (budget.entries < 0) {
      throw new Error("Expanded macOS package exceeded its inspection entry limit.");
    }
    const path = resolve(root, entry.name);
    if (entry.isDirectory() && entry.name === name) {
      return containedRealPath(path, root);
    }
    if (entry.isDirectory()) {
      const nested = await findNamedDirectory(path, name, budget).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (nested) return nested;
    }
  }
  const error = new Error(`Expanded macOS package does not contain ${name}.`);
  (error as NodeJS.ErrnoException).code = "ENOENT";
  throw error;
}

async function containedRealPath(path: string, root: string): Promise<string> {
  const [candidate, parent] = await Promise.all([realpath(path), realpath(root)]);
  const child = relative(parent, candidate);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error("Expanded macOS package path escaped its inspection root.");
  }
  return candidate;
}

async function boundedRegularFile(path: string): Promise<string> {
  const absolute = resolve(path);
  const info = await lstat(absolute);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1_024) {
    throw new Error("macOS package builder did not produce a regular package.");
  }
  return realpath(absolute);
}

async function buildDesktop(
  options: MacosDeviceInstallerOptions,
  projectDirectory: string,
): Promise<void> {
  const npmCli = process.env.npm_execpath?.trim();
  await runCommand(
    npmCli ? process.execPath : "npm",
    npmCli ? [npmCli, "run", "build"] : ["run", "build"],
    {
      cwd: projectDirectory,
      environment: {
        ...process.env,
        FAULTLINE_DESKTOP_RELEASE_TRUST: options.releaseTrust,
        FAULTLINE_DESKTOP_BROKER_ORIGIN: options.brokerOrigin,
      },
      timeout: 120_000,
    },
  );
}

async function runCommand(
  command: string,
  arguments_: readonly string[],
  options: {
    cwd?: string;
    environment?: NodeJS.ProcessEnv;
    timeout?: number;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      command,
      [...arguments_],
      {
        cwd: options.cwd,
        env: options.environment,
        timeout: options.timeout ?? 120_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectRun(new Error(
            `macOS package command failed (${basename(command)}).`,
          ));
          return;
        }
        resolveRun({ stdout, stderr });
      },
    );
  });
}

function combined(output: { stdout: string; stderr: string }): string {
  return `${output.stdout}\n${output.stderr}`;
}

function nonempty(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

function assertContained(root: string, candidate: string): void {
  const child = relative(resolve(root), resolve(candidate));
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error("macOS builder scratch directory escaped its release output root.");
  }
}
