import { createRequire } from "node:module";
import Ajv, { type ValidateFunction } from "ajv";
import { describe, expect, it } from "vitest";
import { macosDeviceBuilderConfiguration } from "./macos-device-installer.js";
import { windowsDeviceBuilderConfiguration } from "./windows-device-installer.js";

const require = createRequire(import.meta.url);
const schema = require("app-builder-lib/scheme.json") as object;
const validate: ValidateFunction = new Ajv({
  strict: false,
  allErrors: true,
  validateFormats: false,
}).compile(schema);

const options = {
  version: "1.2.3",
  payloadRoot: "staging/payload",
  outputDirectory: "staging/output",
  releaseTrust: "{}",
  brokerOrigin: "https://hub.example.com/",
};

describe("packaged Device configuration", () => {
  it("matches the pinned electron-builder schema for a signed Windows release", () => {
    const thumbprint = process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1;
    const publisher = process.env.FAULTLINE_WINDOWS_PUBLISHER_NAME;
    process.env.FAULTLINE_WINDOWS_CERTIFICATE_SHA1 = "A".repeat(40);
    process.env.FAULTLINE_WINDOWS_PUBLISHER_NAME = "Faultline";
    try {
      const configuration = windowsDeviceBuilderConfiguration({
        ...options,
        architecture: "x64",
      });

      expect(errorsFor(configuration)).toEqual([]);
    } finally {
      restore("FAULTLINE_WINDOWS_CERTIFICATE_SHA1", thumbprint);
      restore("FAULTLINE_WINDOWS_PUBLISHER_NAME", publisher);
    }
  });

  it("matches the pinned electron-builder schema for a signed macOS release", () => {
    const configuration = macosDeviceBuilderConfiguration(
      { ...options, architecture: "arm64" },
      undefined,
      {
        FAULTLINE_MACOS_APPLICATION_IDENTITY: "Developer ID Application: Faultline (AB1234CDEF)",
        FAULTLINE_MACOS_INSTALLER_IDENTITY: "Developer ID Installer: Faultline (AB1234CDEF)",
      },
    );

    expect(errorsFor(configuration)).toEqual([]);
  });

  it("rejects a signing option placed outside its platform section", () => {
    expect(errorsFor({ win: { publisherName: ["Faultline"] } })).not.toEqual([]);
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function errorsFor(configuration: object): string[] {
  return validate(configuration)
    ? []
    : (validate.errors ?? []).map((error) =>
        `${error.instancePath || "/"} ${error.message ?? "is invalid"}`);
}
