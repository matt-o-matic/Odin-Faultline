import { describe, expect, it } from "vitest";
import { resolveDeveloperRuntimePolicy } from "./runtime-policy.js";

describe("developer runtime policy", () => {
  it("requires an authenticated fabric identity outside compatibility mode", () => {
    expect(resolveDeveloperRuntimePolicy({}, false)).toMatchObject({
      compatibilityMode: false,
      fabricRequired: true,
      legacyBrokerAllowed: false,
      legacyEnrollmentAllowed: false,
    });
    expect(resolveDeveloperRuntimePolicy({
      NODE_ENV: "production",
      FAULTLINE_AGENT_TRANSPORT: "fabric",
    }, true)).toMatchObject({
      production: true,
      fabricRequired: true,
      legacyBrokerAllowed: false,
    });
  });

  it("allows the loopback broker only in explicit non-production compatibility mode", () => {
    expect(resolveDeveloperRuntimePolicy({
      NODE_ENV: "development",
      FAULTLINE_COMPATIBILITY_MODE: "true",
    }, false)).toMatchObject({
      compatibilityMode: true,
      fabricRequired: false,
      legacyBrokerAllowed: true,
    });
  });

  it("uses compatibility enrollment only when that mode is explicit", () => {
    expect(resolveDeveloperRuntimePolicy({
      NODE_ENV: "test",
      FAULTLINE_COMPATIBILITY_MODE: "true",
      FAULTLINE_ENROLLMENT_TOKEN: "temporary-token",
    }, false)).toMatchObject({
      fabricRequired: true,
      legacyBrokerAllowed: false,
      legacyEnrollmentAllowed: true,
    });
    expect(() => resolveDeveloperRuntimePolicy({
      NODE_ENV: "test",
      FAULTLINE_ENROLLMENT_TOKEN: "temporary-token",
    }, false)).toThrow(/explicit non-production compatibility mode/i);
  });

  it("rejects compatibility mode in production", () => {
    expect(() => resolveDeveloperRuntimePolicy({
      NODE_ENV: "production",
      FAULTLINE_COMPATIBILITY_MODE: "true",
    }, false)).toThrow(/cannot be enabled in production/i);
  });

  it("keeps setup-only processes operationally blocked", () => {
    expect(resolveDeveloperRuntimePolicy({
      FAULTLINE_SETUP_ONLY: "true",
    }, false)).toMatchObject({
      setupOnly: true,
      fabricRequired: false,
      legacyBrokerAllowed: false,
    });
  });
});
