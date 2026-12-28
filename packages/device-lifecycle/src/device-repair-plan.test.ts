import { describe, expect, it } from "vitest";
import { validateDeviceRepairPlan } from "./device-repair-plan.js";

function plan(bindingKeyId: string, keyId: string) {
  return {
    schemaVersion: 1,
    kind: "device-repair",
    operationId: "rep_fixture1234",
    installationRecordPath: "/disposable/installation.json",
    stagedRoot: "/disposable/payload",
    statePath: "/disposable/state.json",
    roles: ["developer"],
    manifestSha256: "a".repeat(64),
    createdAt: "2026-09-06T20:00:00.000Z",
    userIdentityAttestation: {
      schemaVersion: 1,
      bindingKeyId,
      algorithm: "ES256",
      signature: "fixture-signature",
      endpointProofs: [{
        role: "developer", endpointId: "dev_fixture",
        identityBindingSha256: "b".repeat(64), keyId, signature: "fixture-signature",
      }],
    },
  };
}

describe("repair identity handles", () => {
  it.each([
    ["pkey_binding-test", "pkey_developer-test"],
    [`faultline-device-${"1".repeat(32)}`, `faultline-developer-${"2".repeat(32)}`],
    [`faultline-se-device-${"a".repeat(32)}`, `faultline-se-developer-${"b".repeat(32)}`],
  ])("accepts preserved software and hardware handles: %s", (binding, endpoint) => {
    const value = plan(binding, endpoint);
    expect(validateDeviceRepairPlan(value)).toBe(value);
  });

  it.each([
    "foreign-handle", "../pkey_binding-test", "pkey_short",
    `faultline-se-device-${"a".repeat(31)}`,
    `faultline-se-device-${"A".repeat(32)}`,
    `faultline-se-unknown-${"a".repeat(32)}`,
    `faultline-device-${"a".repeat(32)}/other`,
  ])("rejects an unknown or malformed handle: %s", (handle) => {
    expect(() => validateDeviceRepairPlan(plan(handle, "pkey_developer-test"))).toThrow("invalid");
    expect(() => validateDeviceRepairPlan(plan("pkey_binding-test", handle))).toThrow("invalid");
  });
});
