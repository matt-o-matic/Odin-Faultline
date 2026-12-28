import { lstat } from "node:fs/promises";
import { basename, resolve } from "node:path";

export interface DeviceLifecycleTestConfiguration {
  architecture: "x64" | "arm64";
  platform: "linux/amd64" | "linux/arm64";
  externalUpgradeInstaller?: string;
  externalUpgradeArchitecture?: "x64" | "arm64";
  initialVersion: string;
  targetVersion: string;
}

export async function deviceLifecycleTestConfiguration(
  suffix: string,
): Promise<DeviceLifecycleTestConfiguration> {
  const architecture = configuredArchitecture();
  const externalUpgradeInstaller = await configuredUpgradeInstaller();
  return {
    architecture,
    platform: architecture === "x64" ? "linux/amd64" : "linux/arm64",
    externalUpgradeInstaller,
    externalUpgradeArchitecture: externalUpgradeInstaller
      ? installerArchitecture(externalUpgradeInstaller)
      : undefined,
    initialVersion: externalUpgradeInstaller
      ? requiredTestVersion("FAULTLINE_DEVICE_TEST_INITIAL_VERSION")
      : `0.1.0-e2e-${suffix}`,
    targetVersion: externalUpgradeInstaller
      ? requiredTestVersion("FAULTLINE_DEVICE_TEST_TARGET_VERSION")
      : `0.1.1-e2e-${suffix}`,
  };
}

function installerArchitecture(path: string): "x64" | "arm64" {
  const match = /^faultline-linux-(x64|arm64)-.+\.run$/u.exec(
    basename(path),
  );
  if (!match) {
    throw new Error("The configured upgrade installer filename is invalid.");
  }
  return match[1] as "x64" | "arm64";
}

function configuredArchitecture(): "x64" | "arm64" {
  const value = process.env.FAULTLINE_DEVICE_TEST_ARCHITECTURE?.trim()
    || process.arch;
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Unsupported Linux test architecture ${value}.`);
  }
  return value;
}

async function configuredUpgradeInstaller(): Promise<string | undefined> {
  const configured =
    process.env.FAULTLINE_DEVICE_TEST_UPGRADE_INSTALLER?.trim();
  if (!configured) return undefined;
  const path = resolve(configured);
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("The configured upgrade installer is invalid.");
  }
  return path;
}

function requiredTestVersion(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u.test(value)) {
    throw new Error(`${name} is required with an external upgrade installer.`);
  }
  return value;
}
