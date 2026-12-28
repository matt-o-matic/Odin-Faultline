import { describe, expect, it } from "vitest";
import {
  assertDurablePersistenceConfigured,
  assertProductionIdentityConfigured,
  compatibilityModeEnabled,
} from "./deployment-mode.js";

describe("broker deployment mode", () => {
  it("resolves compatibility mode from setting, persistence, and environment", () => {
    for (const [setting, hasDatabase, nodeEnvironment, expected] of [
      // Explicit fabric mode isolates development and test brokers.
      ["false", false, "development", false],
      [" FALSE ", false, undefined, false],
      // The zero-configuration local prototype stays compatible by default.
      [undefined, false, "development", true],
      [undefined, false, undefined, true],
      // Durable or production deployments default to fabric-only behavior.
      [undefined, true, "development", false],
      [undefined, false, "production", false],
    ] as const) {
      expect(
        compatibilityModeEnabled(setting, hasDatabase, nodeEnvironment),
        `${String(setting)} ${hasDatabase} ${String(nodeEnvironment)}`,
      ).toBe(expected);
    }
    expect(() => compatibilityModeEnabled("true", true, "production"))
      .toThrow(/cannot be enabled in production/i);
  });

  it("refuses a file-backed production broker", () => {
    expect(() => assertDurablePersistenceConfigured("production", false)).toThrow(
      /DATABASE_URL or DATABASE_URL_FILE is required in production/,
    );
    expect(() => assertDurablePersistenceConfigured("production", true)).not.toThrow();
    expect(() => assertDurablePersistenceConfigured("development", false)).not.toThrow();
  });

  it("requires a durable same-origin HTTPS OIDC boundary in production", () => {
    const valid = {
      nodeEnvironment: "production",
      compatibilityMode: false,
      hasDatabase: true,
      oidcIssuer:
        "https://identity.example.test/realms/faultline",
      oidcClientId: "faultline-portal",
      oidcRedirectUri:
        "https://faultline.example.test/api/auth/oidc/callback",
      sessionSecret: "s".repeat(32),
      publicUrl: "https://faultline.example.test",
    };
    expect(() => assertProductionIdentityConfigured(valid))
      .not.toThrow();
    for (const [field, value] of [
      ["compatibilityMode", true],
      ["hasDatabase", false],
      ["oidcIssuer", undefined],
      ["oidcClientId", ""],
      ["oidcRedirectUri", undefined],
      ["sessionSecret", "too-short"],
      ["publicUrl", undefined],
      ["oidcIssuer", "http://identity.example.test"],
      ["oidcRedirectUri", "http://faultline.example.test/api/auth/oidc/callback"],
      ["publicUrl", "http://faultline.example.test"],
      ["publicUrl", "https://faultline.example.test/portal"],
      ["oidcRedirectUri", "https://other.example.test/api/auth/oidc/callback"],
      ["oidcRedirectUri", "https://faultline.example.test/wrong"],
      ["oidcIssuer", "https://user:password@identity.example.test"],
    ] as const) {
      expect(
        () => assertProductionIdentityConfigured({
          ...valid,
          [field]: value,
        }),
        `${field}=${String(value)}`,
      ).toThrow();
    }
  });
});
