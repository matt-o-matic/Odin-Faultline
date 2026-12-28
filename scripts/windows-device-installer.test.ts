import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertWindowsSigningConfiguration,
  windowsBuilderArchitecture,
  windowsDeviceBuilderConfiguration,
} from "./windows-device-installer.js";
import { Arch } from "electron-builder";

const originalThumbprint = process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1;
const originalPublisher = process.env.FAULTLINE_WINDOWS_PUBLISHER_NAME;
const originalWinLink = process.env.WIN_CSC_LINK;
const originalLink = process.env.CSC_LINK;

afterEach(() => {
  restore("FAULTLINE_WINDOWS_CERTIFICATE_SHA1", originalThumbprint);
  restore("FAULTLINE_WINDOWS_PUBLISHER_NAME", originalPublisher);
  restore("WIN_CSC_LINK", originalWinLink);
  restore("CSC_LINK", originalLink);
});

describe("Windows Device installer configuration", () => {
  it("embeds the verified payload and makes signing and elevation explicit", () => {
    process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1 = "A".repeat(40);
    process.env.FAULTLINE_WINDOWS_PUBLISHER_NAME = "Faultline";
    const configuration = windowsDeviceBuilderConfiguration({
      version: "1.2.3",
      architecture: "x64",
      payloadRoot: "staging/payload",
      outputDirectory: "staging/output",
      releaseTrust: "{}",
      brokerOrigin: "https://faultline.example/",
    });

    expect(configuration.extraResources).toEqual([{
      from: resolve("staging/payload"),
      to: "device-payload",
      filter: ["**/*"],
    }]);
    expect(configuration.extraFiles).toEqual([{
      from: resolve("node_modules/@primno/dpapi/prebuilds/win32-x64"),
      to: "prebuilds/win32-x64",
      filter: ["@primno+dpapi.node"],
    }]);
    expect(configuration.win).toMatchObject({
      icon: resolve("apps/desktop/icon.ico"),
      forceCodeSigning: true,
      verifyUpdateCodeSignature: true,
      signtoolOptions: {
        certificateSha1: "A".repeat(40),
        publisherName: ["Faultline"],
        signingHashAlgorithms: ["sha256"],
      },
    });
    expect(configuration.nsis).toMatchObject({
      oneClick: false,
      perMachine: false,
      allowElevation: true,
      runAfterFinish: true,
    });
  });

  it("fails closed when the protected process has no Windows signing identity", () => {
    delete process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1;
    delete process.env.WIN_CSC_LINK;
    delete process.env.CSC_LINK;
    expect(() => assertWindowsSigningConfiguration()).toThrow(
      /unsigned publication is forbidden/i,
    );
  });

  it("selects the requested Electron architecture without x64 fallback", () => {
    expect(windowsBuilderArchitecture("x64")).toBe(Arch.x64);
    expect(windowsBuilderArchitecture("arm64")).toBe(Arch.arm64);
    const configuration = windowsDeviceBuilderConfiguration({
      version: "1.2.3",
      architecture: "arm64",
      payloadRoot: "staging/payload",
      outputDirectory: "staging/output",
      releaseTrust: "{}",
      brokerOrigin: "https://faultline.example/",
    });
    expect(configuration.extraFiles).toEqual([{
      from: resolve("node_modules/@primno/dpapi/prebuilds/win32-arm64"),
      to: "prebuilds/win32-arm64",
      filter: ["@primno+dpapi.node"],
    }]);
    expect(JSON.stringify(configuration)).not.toContain("win32-x64");
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
