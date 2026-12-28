import { describe, expect, it } from "vitest";
import {
  assertProductionReadinessEnvironment,
  productionReadinessFindings,
} from "./production-readiness.js";

const validEnvironment = {
  NODE_ENV: "production",
  DATABASE_URL_FILE: "/run/secrets/faultline-database-url",
  FAULTLINE_COMPATIBILITY_MODE: "false",
  FAULTLINE_PUBLIC_URL: "https://faultline.example.test",
  FAULTLINE_OIDC_ISSUER:
    "https://identity.example.test/realms/faultline",
  FAULTLINE_OIDC_CLIENT_ID: "faultline-portal",
  FAULTLINE_OIDC_REDIRECT_URI:
    "https://faultline.example.test/api/auth/oidc/callback",
  FAULTLINE_SESSION_SECRET_FILE: "/run/secrets/faultline-session",
  FAULTLINE_PAIRING_DISPLAY_SECRET_FILE:
    "/run/secrets/faultline-pairing-display",
  FAULTLINE_PUBLIC_PROTOCOL: "https",
} as const;

describe("production readiness environment", () => {
  it("accepts the durable, same-origin, strict-TLS baseline", () => {
    expect(productionReadinessFindings(validEnvironment)).toEqual([]);
    expect(() => assertProductionReadinessEnvironment(validEnvironment))
      .not.toThrow();
  });

  it.each([
    ["runtime mode", { NODE_ENV: "development" }, "runtime.mode"],
    ["missing PostgreSQL", {
      DATABASE_URL_FILE: undefined,
    }, "persistence.postgresql"],
    ["ambiguous PostgreSQL", {
      DATABASE_URL: "postgresql://faultline.invalid/faultline",
    }, "persistence.ambiguous"],
    ["compatibility state file", {
      FAULTLINE_DATA_FILE: "/opt/faultline/data/faultline.json",
    }, "persistence.compatibility-file"],
    ["compatibility mode", {
      FAULTLINE_COMPATIBILITY_MODE: "true",
    }, "compatibility.enabled"],
    ["local identity", {
      FAULTLINE_OIDC_ISSUER: undefined,
    }, "identity.issuer"],
    ["cross-origin callback", {
      FAULTLINE_OIDC_REDIRECT_URI:
        "https://other.example.test/api/auth/oidc/callback",
    }, "identity.same-origin"],
    ["disabled TLS validation", {
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    }, "tls.validation-disabled"],
    ["broker signing key", {
      FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY: "must-not-be-here",
    }, "release.signing-key-on-broker"],
    ["insecure push provider", {
      FAULTLINE_EXPO_PUSH_ENDPOINT: "http://push.example.test",
    }, "notifications.insecure-provider"],
    ["future fake toggle", {
      FAULTLINE_FAKE_PROVIDER: "true",
    }, "unsafe-toggle.faultline_fake_provider"],
  ])("rejects %s", (_label, override, expectedId) => {
    const findings = productionReadinessFindings({
      ...validEnvironment,
      ...override,
    });
    expect(findings.map((finding) => finding.id)).toContain(expectedId);
    expect(() => assertProductionReadinessEnvironment({
      ...validEnvironment,
      ...override,
    })).toThrow(/Production readiness failed/);
  });

  it("reports configuration names without returning secret values", () => {
    const secret = "production-secret-that-must-never-be-reported";
    const message = (() => {
      try {
        assertProductionReadinessEnvironment({
          ...validEnvironment,
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
          FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY: secret,
        });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return "";
    })();
    expect(message).not.toContain(secret);
    expect(message).toContain("FAULTLINE_RELEASE_SIGNING_PRIVATE_KEY");
  });
});
