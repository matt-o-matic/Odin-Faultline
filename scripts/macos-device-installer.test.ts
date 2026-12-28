import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arch } from "electron-builder";
import { afterEach, describe, expect, it, vi } from "vitest";
import { machOCpuType } from "./mach-o.js";
import {
  assertMacosSigningConfiguration,
  macosBuilderArchitecture,
  macosDeviceBuilderConfiguration,
  signMacosPayloadBinaries,
  verifyMacosPackageTrust,
} from "./macos-device-installer.js";

const originalEnvironment = { ...process.env };
const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name];
  }
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("macOS Device installer configuration", () => {
  it("defines an architecture-specific hardened, notarized root-domain pkg", () => {
    const configuration = macosDeviceBuilderConfiguration({
      version: "1.2.3",
      architecture: "arm64",
      payloadRoot: "staging/payload",
      outputDirectory: "staging/output",
      releaseTrust: "{}",
      brokerOrigin: "https://faultline.example/",
    }, undefined, {
      FAULTLINE_MACOS_APPLICATION_IDENTITY: "Developer ID Application: Faultline (ABCDEFGHIJ)",
      FAULTLINE_MACOS_INSTALLER_IDENTITY: "Developer ID Installer: Faultline (ABCDEFGHIJ)",
    });
    expect(configuration.forceCodeSigning).toBe(true);
    expect(configuration.extraResources).toEqual([{
      from: resolve("staging/payload"),
      to: "device-payload",
      filter: ["**/*"],
    }]);
    expect(configuration.mac).toMatchObject({
      target: ["pkg"],
      icon: resolve("apps/desktop/icon.png"),
      type: "distribution",
      hardenedRuntime: true,
      strictVerify: true,
      notarize: true,
      minimumSystemVersion: "14.0",
      signIgnore:
        "^.*Contents/Resources/device-payload/(native|runtime)/.*$",
      identity: "Faultline (ABCDEFGHIJ)",
    });
    expect(configuration.pkg).toMatchObject({
      installLocation: "/Applications",
      allowAnywhere: false,
      allowCurrentUserHome: false,
      allowRootDirectory: true,
      isRelocatable: false,
      scripts: resolve("staging/output", ".electron-builder", "pkg-scripts"),
      identity: "Faultline (ABCDEFGHIJ)",
    });
    expect(macosBuilderArchitecture("x64")).toBe(Arch.x64);
    expect(macosBuilderArchitecture("arm64")).toBe(Arch.arm64);
  });

  it("accepts login Keychain signing while requiring both signing classes and one notary credential set", () => {
    const valid = {
      FAULTLINE_MACOS_TEAM_ID: "ABCDEFGHIJ",
      FAULTLINE_MACOS_APPLICATION_IDENTITY: "Developer ID Application: Faultline (ABCDEFGHIJ)",
      FAULTLINE_MACOS_INSTALLER_IDENTITY: "Developer ID Installer: Faultline (ABCDEFGHIJ)",
      APPLE_KEYCHAIN: "build.keychain",
      APPLE_KEYCHAIN_PROFILE: "faultline-notary",
    };
    expect(assertMacosSigningConfiguration(valid)).toEqual({
      teamId: "ABCDEFGHIJ",
      applicationIdentity: valid.FAULTLINE_MACOS_APPLICATION_IDENTITY,
      installerIdentity: valid.FAULTLINE_MACOS_INSTALLER_IDENTITY,
    });
    expect(assertMacosSigningConfiguration({
      ...valid,
      APPLE_KEYCHAIN: undefined,
    })).toEqual({
      teamId: "ABCDEFGHIJ",
      applicationIdentity: valid.FAULTLINE_MACOS_APPLICATION_IDENTITY,
      installerIdentity: valid.FAULTLINE_MACOS_INSTALLER_IDENTITY,
    });
    expect(assertMacosSigningConfiguration({
      ...valid,
      CSC_KEYCHAIN: "/Users/operator/Library/Keychains/login.keychain-db",
    })).toEqual({
      teamId: "ABCDEFGHIJ",
      applicationIdentity: valid.FAULTLINE_MACOS_APPLICATION_IDENTITY,
      installerIdentity: valid.FAULTLINE_MACOS_INSTALLER_IDENTITY,
    });
    expect(() => assertMacosSigningConfiguration({
      ...valid,
      APPLE_KEYCHAIN_PROFILE: undefined,
    })).toThrow(/incomplete APPLE_KEYCHAIN/i);
    expect(() => assertMacosSigningConfiguration({
      ...valid,
      APPLE_API_KEY: "AuthKey.p8",
      APPLE_API_KEY_ID: "KEY123",
      APPLE_API_ISSUER: "issuer",
    })).toThrow(/exactly one/i);
    expect(() => assertMacosSigningConfiguration({
      ...valid,
      FAULTLINE_MACOS_INSTALLER_IDENTITY: undefined,
    })).toThrow(/keychain-resident Developer ID/i);
    expect(() => assertMacosSigningConfiguration({
      ...valid,
      APPLE_KEYCHAIN: undefined,
      APPLE_KEYCHAIN_PROFILE: undefined,
      APPLE_ID: "publisher@example.test",
      APPLE_APP_SPECIFIC_PASSWORD: "not-logged",
      APPLE_TEAM_ID: "ZZZZZZZZZZ",
    })).toThrow(/must match/i);
  });

  it("accepts only the expected installer team and a successful stapled assessment", async () => {
    const runner = vi.fn(async (command: string) => ({
      stdout: command.endsWith("pkgutil")
        ? "1. Developer ID Installer: Faultline (ABCDEFGHIJ)"
        : "accepted",
      stderr: "",
    }));
    await expect(verifyMacosPackageTrust(
      "Faultline.pkg",
      "ABCDEFGHIJ",
      runner,
    )).resolves.toMatchObject({
      teamId: "ABCDEFGHIJ",
      notarized: true,
      stapled: true,
    });
    expect(runner.mock.calls).toEqual([
      ["/usr/sbin/pkgutil", ["--check-signature", resolve("Faultline.pkg")]],
      ["/usr/sbin/spctl", [
        "--assess", "--type", "install", "--verbose=4", resolve("Faultline.pkg"),
      ]],
      ["/usr/bin/xcrun", [
        "stapler", "validate", resolve("Faultline.pkg"),
      ]],
    ]);

    const foreign = vi.fn(async () => ({
      stdout: "1. Developer ID Installer: Other (ZZZZZZZZZZ)",
      stderr: "",
    }));
    await expect(verifyMacosPackageTrust(
      "Faultline.pkg",
      "ABCDEFGHIJ",
      foreign,
    )).rejects.toThrow(/expected Developer ID Installer/i);
  });

  it("signs each architecture-checked payload binary with the application identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-macos-signing-"));
    temporaryDirectories.push(root);
    const binary = join(root, "node");
    const content = Buffer.alloc(2_048);
    content.writeUInt32LE(0xfeedfacf, 0);
    content.writeUInt32LE(machOCpuType("arm64"), 4);
    await writeFile(binary, content);
    const runner = vi.fn(async (_command: string, arguments_: readonly string[]) => ({
      stdout: arguments_.includes("--display")
        ? "Authority=Developer ID Application: Faultline (ABCDEFGHIJ)\nTeamIdentifier=ABCDEFGHIJ"
        : "",
      stderr: "",
    }));
    await expect(signMacosPayloadBinaries(
      [{ path: binary, runtimeEntitlements: true }],
      "arm64",
      {
        teamId: "ABCDEFGHIJ",
        applicationIdentity: "Developer ID Application: Faultline (ABCDEFGHIJ)",
      },
      runner,
    )).resolves.toBeUndefined();
    expect(runner).toHaveBeenCalledTimes(3);
    expect(runner.mock.calls[0]).toEqual([
      "/usr/bin/codesign",
      [
        "--force",
        "--sign", "Developer ID Application: Faultline (ABCDEFGHIJ)",
        "--timestamp",
        "--options", "runtime",
        "--entitlements",
        resolve("apps/desktop/build/entitlements.mac.inherit.plist"),
        resolve(binary),
      ],
    ]);
  });
});
