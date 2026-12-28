import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { InstallerJournal } from "@faultline/installer-core";
import { faultlinePlatformPaths, type FaultlinePlatformPaths } from "@faultline/platform-paths";
import {
  createInstallationRecord,
  installationRecordPath,
  mergeInstallationRecords,
  readableInstallationRecordScopes,
  readInstallationRecord,
  validateInstallationRecord,
  writeInstallationRecords,
} from "./installation-record.js";

describe("Device installation record", () => {
  it("keeps Linux user and elevated machine installation records privilege-local", () => {
    const linux = isolatedPaths("/faultline-test");
    expect(readableInstallationRecordScopes(linux)).toEqual(["user"]);
    expect(readableInstallationRecordScopes(linux, true)).toEqual(["machine"]);

    const windows = {
      ...linux,
      platform: "windows" as const,
    };
    expect(readableInstallationRecordScopes(windows)).toEqual([
      "user",
      "machine",
    ]);
  });

  it("persists the same non-secret finalized record in user and machine scopes", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-install-record-"));
    const paths = isolatedPaths(root);

    const journal = finalizedJournal();
    const record = createInstallationRecord({
      journal,
      paths,
      releaseVersion: "1.2.3",
      lifecycleExecutable: join(paths.machine.install, "releases", "1.2.3", "bin", "lifecycle.js"),
      deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
      statusPath: join(paths.user.data, "status.json"),
      endpointDetails: (role) => ({
        identityPath: join(role === "developer" ? paths.user.data : paths.machine.data, role, "identity.json"),
        platformCryptoRoot: join(role === "developer" ? paths.user.data : paths.machine.data, role, "platform-crypto"),
        serviceStatePath: join(role === "developer" ? paths.user.data : paths.machine.data, role, "service-state.json"),
        installRoot: role === "developer" ? paths.user.developerInstall : paths.machine.install,
      }),
    });
    await writeInstallationRecords(paths, record, true);

    const user = await readInstallationRecord(installationRecordPath(paths, "user"));
    const machine = await readInstallationRecord(installationRecordPath(paths, "machine"));
    expect(user).toEqual(machine);
    expect(user.endpoints.map((endpoint) => endpoint.role)).toEqual(["developer", "intake"]);
    expect(user).toMatchObject({
      installationOwnershipId: "install_test",
      bindingKeyId: "device-binding",
      machineCommitment: "c".repeat(64),
      assuranceEvidence: {
        provider: "linux_tpm",
        hardwareBacked: true,
      },
    });
    expect(await readFile(installationRecordPath(paths, "user"), "utf8")).not.toMatch(
      /pairingKey|setupToken|accessToken|privateKey|credential|password/,
    );
  });

  it("keeps the macOS machine record root-controlled but readable by Intake", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-macos-install-record-"));
    const paths = {
      ...isolatedPaths(root),
      platform: "macos" as const,
    };
    const record = createInstallationRecord({
      journal: finalizedJournal(),
      paths,
      releaseVersion: "1.2.3",
      lifecycleExecutable: join(
        paths.machine.install,
        "releases",
        "1.2.3",
        "bin",
        "lifecycle.js",
      ),
      deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
      statusPath: join(paths.user.data, "status.json"),
      endpointDetails: (role) => ({
        identityPath: join(
          role === "developer" ? paths.user.data : paths.machine.data,
          role,
          "identity.json",
        ),
        platformCryptoRoot: join(
          role === "developer" ? paths.user.data : paths.machine.data,
          role,
          "platform-crypto",
        ),
        serviceStatePath: join(
          role === "developer" ? paths.user.data : paths.machine.data,
          role,
          "service-state.json",
        ),
        installRoot: role === "developer"
          ? paths.user.developerInstall
          : paths.machine.install,
      }),
    });

    await writeInstallationRecords(paths, record, true);

    expect(record.lifecycleRequestDirectory).toBe(
      join(paths.machine.data, "lifecycle-requests"),
    );
    expect(
      (await stat(installationRecordPath(paths, "user"))).mode & 0o777,
    ).toBe(0o600);
    expect(
      (await stat(installationRecordPath(paths, "machine"))).mode & 0o777,
    ).toBe(0o644);
    expect(() => validateInstallationRecord({
      ...record,
      lifecycleRequestDirectory: join(paths.user.data, "requests"),
    })).toThrow(/lifecycle request directory/i);
  });

  it("preserves target-platform absolute paths when another path API also accepts them", () => {
    const paths = faultlinePlatformPaths({
      platform: "linux",
      home: "/home/owner",
      xdgDataHome: "/home/owner/.local/share",
      xdgConfigHome: "/home/owner/.config",
      xdgStateHome: "/home/owner/.local/state",
      xdgRuntimeDir: "/run/user/1001",
    });
    const record = createInstallationRecord({
      journal: finalizedJournal(),
      paths,
      releaseVersion: "1.2.3",
      lifecycleExecutable:
        "/opt/faultline/releases/1.2.3/bin/machine/lifecycle-runner.js",
      deviceCryptoRoot:
        "/home/owner/.local/share/faultline/data/device/platform-crypto",
      statusPath: "/home/owner/.local/share/faultline/data/status.json",
      endpointDetails: (role) => ({
        identityPath: role === "developer"
          ? "/home/owner/.local/share/faultline/data/developer/identity.json"
          : "/var/lib/faultline/intake/identity.json",
        platformCryptoRoot: role === "developer"
          ? "/home/owner/.local/share/faultline/data/developer/platform-crypto"
          : "/var/lib/faultline/intake/platform-crypto",
        serviceStatePath: role === "developer"
          ? "/home/owner/.local/share/faultline/data/developer/service-state.json"
          : "/var/lib/faultline/intake/service-state.json",
        installRoot: role === "developer"
          ? "/home/owner/.local/share/faultline/app/releases/1.2.3"
          : "/opt/faultline/releases/1.2.3",
      }),
    });

    expect(record.lifecycleExecutable).toBe(
      "/opt/faultline/releases/1.2.3/bin/machine/lifecycle-runner.js",
    );
    expect(record.deviceCryptoRoot).toBe(
      "/home/owner/.local/share/faultline/data/device/platform-crypto",
    );
  });

  it("rejects non-HTTPS remote brokers, duplicate roles, and worktrees outside the owned root", () => {
    const paths = faultlinePlatformPaths({ platform: "windows", home: "C:\\Users\\Owner" });
    const base = createInstallationRecord({
      journal: finalizedJournal(),
      paths,
      releaseVersion: "1.2.3",
      lifecycleExecutable: "C:\\Program Files\\Faultline\\lifecycle.exe",
      deviceCryptoRoot: "C:\\Users\\Owner\\Faultline\\device-crypto",
      statusPath: "C:\\Users\\Owner\\Faultline\\status.json",
      endpointDetails: (role) => ({
        identityPath: `C:\\Faultline\\${role}\\identity.json`,
        platformCryptoRoot: `C:\\Faultline\\${role}\\crypto`,
        serviceStatePath: `C:\\Faultline\\${role}\\service.json`,
        installRoot: "C:\\Program Files\\Faultline",
      }),
    });
    expect(() => validateInstallationRecord({ ...base, brokerOrigin: "http://broker.example.test" })).toThrow(/HTTPS/);
    expect(() => validateInstallationRecord({ ...base, endpoints: [base.endpoints[0], base.endpoints[0]] })).toThrow(/endpoint/i);
    expect(() => validateInstallationRecord({
      ...base,
      worktrees: [{ path: "C:\\src\\unrelated-project", ownerId: "run_1" }],
    })).toThrow(/outside/i);
  });

  it("merges a newly added role while preserving each scope's lifecycle executable", () => {
    const paths = faultlinePlatformPaths({
      platform: "windows",
      home: "C:\\Users\\Owner",
      localAppData: "C:\\faultline-test\\user",
      programFiles: "C:\\faultline-test\\machine",
      programData: "C:\\faultline-test\\machine-data",
    });
    const combined = createInstallationRecord({
      journal: finalizedJournal(),
      paths,
      releaseVersion: "1.2.3",
      lifecycleExecutable: "C:\\faultline-test\\machine\\lifecycle.js",
      deviceCryptoRoot: "C:\\faultline-test\\user\\device-crypto",
      statusPath: "C:\\faultline-test\\user\\status.json",
      endpointDetails: (role) => ({
        identityPath: `C:\\faultline-test\\${role}\\identity.json`,
        platformCryptoRoot: `C:\\faultline-test\\${role}\\crypto`,
        serviceStatePath: `C:\\faultline-test\\${role}\\service.json`,
        installRoot: `C:\\faultline-test\\${role}`,
      }),
    });
    const intake = {
      ...combined,
      endpoints: combined.endpoints.filter((endpoint) => endpoint.role === "intake"),
    };
    const developer = {
      ...combined,
      lifecycleExecutable: "C:\\faultline-test\\user\\lifecycle.js",
      endpoints: combined.endpoints.filter((endpoint) => endpoint.role === "developer"),
    };

    const machine = mergeInstallationRecords(intake, developer);
    const user = mergeInstallationRecords(developer, intake);

    expect(machine.endpoints.map((endpoint) => endpoint.role)).toEqual(["intake", "developer"]);
    expect(machine.lifecycleExecutable).toBe("C:\\faultline-test\\machine\\lifecycle.js");
    expect(user.endpoints.map((endpoint) => endpoint.role)).toEqual(["developer", "intake"]);
    expect(user.lifecycleExecutable).toBe("C:\\faultline-test\\user\\lifecycle.js");
  });
});

function finalizedJournal(): InstallerJournal {
  const now = new Date().toISOString();
  const endpoint = (role: "developer" | "intake", id: string) => ({
    keyId: `key_${role}`,
    publicJwk: { kty: "EC" as const, crv: "P-256" as const, x: "a".repeat(43), y: "b".repeat(43) },
    assuranceLevel: "hardware_bound" as const,
    assuranceEvidence: { provider: "linux_tpm" as const, hardwareBacked: true },
    keyCreatedAt: now,
    capabilities: [],
    installedVersion: "1.2.3",
    healthy: true,
    agent: {
      id,
      deviceId: "dvc_test",
      organizationId: "org_test",
      type: role === "developer" ? "developer" as const : "monitor" as const,
      role,
      displayName: role,
      platform: { os: "linux" as const, architecture: "x64", version: "test" },
      capabilities: [],
      supportedContractVersions: [1],
      negotiatedContractVersion: 1,
      status: "active" as const,
      lifecycleState: "active" as const,
      healthState: "healthy" as const,
      readinessState: "ready" as const,
      installedVersion: "1.2.3",
      enrolledAt: now,
    },
  });
  return {
    schemaVersion: 1,
    operationId: "install_test",
    phase: "activating",
    brokerUrl: "https://faultline.example.test",
    installerVersion: "1.2.3",
    platform: { os: "linux", architecture: "x64", version: "test" },
    hostname: "station",
    friendlyName: "Station",
    bindingKeyId: "device-binding",
    bindingPublicJwk: {
      kty: "EC",
      crv: "P-256",
      x: "a".repeat(43),
      y: "b".repeat(43),
    },
    machineCommitment: "c".repeat(64),
    assuranceLevel: "hardware_bound",
    assuranceProvider: "linux_tpm",
    assuranceEvidence: {
      provider: "linux_tpm",
      hardwareBacked: true,
    },
    reducedAssuranceAcknowledged: false,
    authorizedRoles: ["developer", "intake"],
    endpoints: {
      developer: endpoint("developer", "dev_test"),
      intake: endpoint("intake", "mon_test"),
    },
    steps: {},
    deviceId: "dvc_test",
    endpointIds: ["dev_test", "mon_test"],
    createdAt: now,
    updatedAt: now,
  };
}

function isolatedPaths(root: string): FaultlinePlatformPaths {
  const user = join(root, "user");
  const machine = join(root, "machine");
  return {
    platform: "linux",
    supervision: {
      developerRegistrationRoot: join(user, "services"),
      intakeRegistrationRoot: join(machine, "services"),
    },
    user: {
      root: user,
      config: join(user, "config"),
      data: join(user, "data"),
      logs: join(user, "logs"),
      runtime: join(user, "runtime"),
      developerInstall: join(user, "app"),
      worktrees: join(user, "worktrees"),
    },
    machine: {
      install: join(machine, "install"),
      config: join(machine, "config"),
      data: join(machine, "data"),
      logs: join(machine, "logs"),
      runtime: join(machine, "runtime"),
    },
  };
}
