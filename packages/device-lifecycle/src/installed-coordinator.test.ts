import { describe, expect, it } from "vitest";
import type { DeviceInstallationRecord } from "./installation-record.js";
import { buildCleanupPlan } from "./installed-coordinator.js";

describe("installed decommission plan", () => {
  it("maps whole-Device authorization to every locally installed role", () => {
    const plan = buildCleanupPlan(record(), {
      decommissionRequestId: "dcm_test",
      authorized: true,
      removeWorktrees: false,
      removeMetadata: true,
      revokedEndpointIds: ["dev_test", "mon_test"],
    }, {
      decommissionRequestId: "dcm_test",
      mode: "drain",
      removeWorktrees: false,
      removeMetadata: true,
    }, "/etc/faultline/installation.json");
    expect(plan).toMatchObject({
      deviceId: "dvc_test",
      installationRecordPath: "/etc/faultline/installation.json",
      roles: ["developer", "intake"],
      wholeDevice: true,
      bindingKeyId: "binding_test",
    });
  });

  it("refuses endpoint mismatches and option substitution", () => {
    const authorization = {
      decommissionRequestId: "dcm_test",
      authorized: true as const,
      removeWorktrees: false,
      removeMetadata: true,
      revokedEndpointIds: ["dev_test"],
    };
    expect(() => buildCleanupPlan(record(), authorization, {
      decommissionRequestId: "dcm_test",
      endpointId: "mon_test",
      mode: "force",
      removeWorktrees: false,
      removeMetadata: true,
    }, "/etc/faultline/installation.json")).toThrow(/installed endpoints/i);
    expect(() => buildCleanupPlan(record(), authorization, {
      decommissionRequestId: "dcm_test",
      endpointId: "dev_test",
      mode: "force",
      removeWorktrees: true,
      removeMetadata: true,
    }, "/etc/faultline/installation.json")).toThrow(/does not match/i);
  });
});

function record(): DeviceInstallationRecord {
  return {
    schemaVersion: 1,
    deviceId: "dvc_test",
    releaseVersion: "1.2.3",
    brokerOrigin: "https://faultline.test",
    bindingKeyId: "binding_test",
    deviceCryptoRoot: "/var/lib/faultline/device-crypto",
    statusPath: "/var/lib/faultline/status.json",
    paths: {
      platform: "linux",
      supervision: {
        developerRegistrationRoot: "/home/test/.config/systemd/user",
        intakeRegistrationRoot: "/etc/systemd/system",
      },
      user: {
        root: "/home/test/.local/share/faultline",
        config: "/home/test/.config/faultline",
        data: "/home/test/.local/share/faultline/data",
        logs: "/home/test/.local/state/faultline/logs",
        runtime: "/run/user/1000/faultline",
        developerInstall: "/home/test/.local/share/faultline/app",
        worktrees: "/home/test/.local/share/faultline/worktrees",
      },
      machine: {
        install: "/opt/faultline",
        config: "/etc/faultline",
        data: "/var/lib/faultline",
        logs: "/var/log/faultline",
        runtime: "/run/faultline",
      },
    },
    lifecycleExecutable: "/opt/faultline/releases/1.2.3/lifecycle",
    endpoints: [
      {
        endpointId: "dev_test",
        role: "developer",
        identityPath: "/home/test/.local/share/faultline/data/developer/identity.json",
        platformCryptoRoot: "/home/test/.local/share/faultline/data/developer/platform-crypto",
        serviceStatePath: "/home/test/.local/share/faultline/data/developer/service-state.json",
        installRoot: "/home/test/.local/share/faultline/app/releases/1.2.3",
      },
      {
        endpointId: "mon_test",
        role: "intake",
        identityPath: "/var/lib/faultline/intake/identity.json",
        platformCryptoRoot: "/var/lib/faultline/intake/platform-crypto",
        serviceStatePath: "/var/lib/faultline/intake/service-state.json",
        installRoot: "/opt/faultline/releases/1.2.3",
      },
    ],
    worktrees: [],
    updatedAt: "2026-07-23T17:00:00.000Z",
  };
}
