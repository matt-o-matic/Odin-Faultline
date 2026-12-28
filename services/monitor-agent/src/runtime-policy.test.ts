import { describe, expect, it } from "vitest";
import {
  monitorSourcesMayRun,
  resolveMonitorRuntimePolicy,
} from "./runtime-policy.js";

describe("monitor runtime policy", () => {
  it("fails closed onto the authenticated fabric by default", () => {
    const policy = resolveMonitorRuntimePolicy({}, false);
    expect(policy).toMatchObject({
      setupOnly: false,
      compatibilityMode: false,
      fabricRequired: true,
      legacyBrokerAllowed: false,
      legacyConfigurationAllowed: false,
      legacyEnrollmentAllowed: false,
    });
  });

  it("permits prototype control only through explicit non-production compatibility mode", () => {
    const policy = resolveMonitorRuntimePolicy({
      NODE_ENV: "development",
      FAULTLINE_COMPATIBILITY_MODE: "true",
    }, false);
    expect(policy).toMatchObject({
      compatibilityMode: true,
      fabricRequired: false,
      legacyBrokerAllowed: true,
      legacyConfigurationAllowed: true,
      legacyEnrollmentAllowed: true,
    });
  });

  it("rejects compatibility mode in production", () => {
    expect(() => resolveMonitorRuntimePolicy({
      NODE_ENV: "production",
      FAULTLINE_COMPATIBILITY_MODE: "true",
      FAULTLINE_ENROLLMENT_TOKEN: "legacy-token",
    }, false)).toThrow(/cannot be enabled in production/i);
    const policy = resolveMonitorRuntimePolicy({
      NODE_ENV: "production",
    }, false);
    expect(policy).toMatchObject({
      production: true,
      compatibilityMode: false,
      fabricRequired: true,
      legacyBrokerAllowed: false,
      legacyEnrollmentAllowed: false,
    });
  });

  it("rejects legacy enrollment outside compatibility mode", () => {
    expect(() => resolveMonitorRuntimePolicy({
      NODE_ENV: "test",
      FAULTLINE_ENROLLMENT_TOKEN: "legacy-token",
    }, false)).toThrow(/explicit non-production compatibility mode/i);
  });

  it("keeps setup-only endpoints operationally disconnected", () => {
    const policy = resolveMonitorRuntimePolicy({
      NODE_ENV: "production",
      FAULTLINE_SETUP_ONLY: "true",
      FAULTLINE_AGENT_TRANSPORT: "fabric",
    }, true);
    expect(policy.fabricRequired).toBe(false);
    expect(monitorSourcesMayRun({
      policy,
      endpointReady: true,
      desiredStateApplied: true,
      lifecycleReady: true,
      acceptingNewWork: true,
    })).toBe(false);
  });

  it("starts fabric sources only after identity, desired state, and lifecycle readiness", () => {
    const policy = resolveMonitorRuntimePolicy({}, true);
    const baseline = {
      policy,
      endpointReady: true,
      desiredStateApplied: true,
      lifecycleReady: true,
      acceptingNewWork: true,
    };
    expect(monitorSourcesMayRun(baseline)).toBe(true);
    expect(monitorSourcesMayRun({ ...baseline, endpointReady: false })).toBe(false);
    expect(monitorSourcesMayRun({ ...baseline, desiredStateApplied: false })).toBe(false);
    expect(monitorSourcesMayRun({ ...baseline, lifecycleReady: false })).toBe(false);
    expect(monitorSourcesMayRun({ ...baseline, acceptingNewWork: false })).toBe(false);
  });
});
