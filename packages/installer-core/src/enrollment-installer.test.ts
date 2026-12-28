import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type DeviceRole,
  type EnrollmentStepName,
} from "@faultline/contracts";
import { SoftwarePlatformCryptoProvider } from "@faultline/platform-crypto";
import { BrokerStore } from "../../../services/broker/src/store.js";
import { EnrollmentInstaller } from "./enrollment-installer.js";
import { InstallerJournalStore, type InstallerJournal } from "./journal.js";
import { InstallerSecretVault } from "./secret-vault.js";
import type { InstallerComponents } from "./types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("EnrollmentInstaller", () => {
  it("installs broker-authorized roles atomically without persisting the pairing or setup secrets", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    const result = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });

    expect(result.phase).toBe("active");
    expect(result.authorizedRoles).toEqual(["developer", "intake"]);
    expect(fixture.components.activated).toEqual(new Set(["developer", "intake"]));
    const [device] = await fixture.store.listDevices(DEFAULT_ORGANIZATION_ID);
    expect(device).toBeDefined();
    expect(device!.endpoints.every((endpoint) =>
      endpoint.credential.publicJwk.kid?.startsWith("pkey_"))).toBe(true);
    const persisted = await readFile(fixture.journal.path, "utf8");
    expect(persisted).not.toContain(fixture.pairingSecret);
    expect(persisted).not.toContain("setup_");
    const developerKeys = JSON.parse(await readFile(
      join(fixture.directory, "platform-crypto", "developer", "platform-keys.json"),
      "utf8",
    )) as { keys: Array<{ descriptor: { scope: string } }> };
    const intakeKeys = JSON.parse(await readFile(
      join(fixture.directory, "platform-crypto", "intake", "platform-keys.json"),
      "utf8",
    )) as { keys: Array<{ descriptor: { scope: string } }> };
    expect(developerKeys.keys.map((key) => key.descriptor.scope)).toEqual(["developer"]);
    expect(intakeKeys.keys.map((key) => key.descriptor.scope)).toEqual(["intake"]);
  });

  it("resumes completed steps after a role failure and consumes the pairing key only after final health", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    fixture.components.failRole = "intake";
    await expect(fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    })).rejects.toThrow("simulated intake install failure");
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status).toBe("reserved");

    fixture.components.failRole = undefined;
    const resumed = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      reducedAssuranceAcknowledged: true,
    });

    expect(resumed.phase).toBe("active");
    expect(fixture.components.managerInstallCount).toBe(2);
    expect(fixture.components.roleInstallCount.developer).toBe(1);
    expect(fixture.components.roleInstallCount.intake).toBe(2);
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status).toBe("consumed");
  });

  it("can reserve setup without installing roles so a privileged continuation needs no pairing key", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    const reserved = await fixture.installer.reserve({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });

    expect(reserved.phase).toBe("installing");
    expect(reserved.authorizedRoles).toEqual(["developer", "intake"]);
    expect(fixture.components.managerInstallCount).toBe(0);
    expect(fixture.components.roleInstallCount).toEqual({ developer: 0, intake: 0 });
    const persisted = await readFile(fixture.journal.path, "utf8");
    expect(persisted).not.toContain(fixture.pairingSecret);

    const resumed = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      reducedAssuranceAcknowledged: true,
    });
    expect(resumed.phase).toBe("active");
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status).toBe("consumed");
  });

  it("keeps user and machine work independently resumable around broker finalization", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    await fixture.installer.reserve({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });

    await fixture.installer.installUserScope();
    expect(fixture.components.managerReady).toEqual(new Set(["user"]));
    expect(fixture.components.installed).toEqual(new Set(["developer"]));
    expect(fixture.components.supervisionReady).toEqual(new Set(["developer"]));
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status)
      .toBe("reserved");

    await fixture.createInstaller().installMachineScope();
    expect(fixture.components.managerReady).toEqual(new Set(["user", "machine"]));
    expect(fixture.components.installed).toEqual(new Set(["developer", "intake"]));
    expect(fixture.components.supervisionReady).toEqual(
      new Set(["developer", "intake"]),
    );

    const finalized = await fixture.createInstaller().finalizeEnrollment();
    expect(finalized.phase).toBe("activating");
    expect(fixture.components.activated).toEqual(new Set());
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status)
      .toBe("consumed");

    await expect(fixture.createInstaller().installUserScope()).resolves.toMatchObject({
      phase: "activating",
    });
    await expect(fixture.createInstaller().installMachineScope()).resolves.toMatchObject({
      phase: "activating",
    });
    await fixture.createInstaller().activateUserScope();
    expect(fixture.components.activated).toEqual(new Set(["developer"]));
    await fixture.createInstaller().activateMachineScope();
    expect(fixture.components.activated).toEqual(
      new Set(["developer", "intake"]),
    );
    await expect(fixture.createInstaller().complete()).resolves.toMatchObject({
      phase: "active",
      authorizedRoles: ["developer", "intake"],
    });
  });

  it("uses a bounded non-secret owning-user authorization for macOS-style elevation", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    await fixture.installer.reserve({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    await fixture.installer.installUserScope();

    const authorized = await fixture.installer.authorizeMachineScope();
    expect(authorized.machineScopeAuthorization).toMatchObject({
      operationId: authorized.operationId,
      enrollmentTransactionId: authorized.enrollmentTransactionId,
    });
    expect(
      Date.parse(authorized.machineScopeAuthorization!.expiresAt)
      - Date.parse(authorized.machineScopeAuthorization!.authorizedAt),
    ).toBe(5 * 60_000);
    const persisted = await readFile(fixture.journal.path, "utf8");
    expect(persisted).not.toContain(fixture.pairingSecret);
    expect(persisted).not.toContain("setup_");

    const installed = await fixture.createInstaller()
      .installPreauthorizedMachineScope();
    expect(installed.machineScopeAuthorization).toBeUndefined();
    expect(fixture.components.installed).toEqual(
      new Set(["developer", "intake"]),
    );
    await expect(fixture.createInstaller().installPreauthorizedMachineScope())
      .rejects.toThrow(/missing or expired/i);
  });

  it("rejects an expired or transaction-mismatched machine authorization", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    await fixture.installer.reserve({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    await fixture.installer.authorizeMachineScope();
    await fixture.journal.update((journal) => {
      if (!journal.machineScopeAuthorization) {
        throw new Error("Expected machine authorization.");
      }
      journal.machineScopeAuthorization.expiresAt =
        new Date(Date.now() - 1_000).toISOString();
    });

    await expect(fixture.createInstaller().installPreauthorizedMachineScope())
      .rejects.toThrow(/missing or expired/i);
    expect(fixture.components.installed.has("intake")).toBe(false);

    await fixture.installer.authorizeMachineScope();
    await fixture.journal.update((journal) => {
      if (!journal.machineScopeAuthorization) {
        throw new Error("Expected machine authorization.");
      }
      journal.machineScopeAuthorization.enrollmentTransactionId =
        "enr_unrelated";
    });
    await expect(fixture.createInstaller().installPreauthorizedMachineScope())
      .rejects.toThrow(/missing or expired/i);
    expect(fixture.components.installed.has("intake")).toBe(false);
  });

  it("rolls back machine staging before the owning user cancels the broker transaction", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    await fixture.installer.reserve({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    await fixture.installer.installUserScope();
    await fixture.installer.authorizeMachineScope();
    await fixture.installer.installMachineScope();

    await fixture.installer.cancelMachineScope();
    expect(fixture.components.managerReady).toEqual(new Set(["user"]));
    expect(fixture.components.installed).toEqual(new Set(["developer"]));
    expect(fixture.components.supervisionReady).toEqual(new Set(["developer"]));
    expect((await fixture.journal.load())?.machineScopeAuthorization)
      .toBeUndefined();
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status)
      .toBe("reserved");

    const cancelled = await fixture.installer.cancelUserScope("User cancelled");
    expect(cancelled.phase).toBe("cancelled");
    expect(fixture.components.managerReady).toEqual(new Set());
    expect(fixture.components.installed).toEqual(new Set());
    expect(fixture.components.supervisionReady).toEqual(new Set());
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status)
      .toBe("available");
  });

  it("cancels expired setup with the Device binding key when the setup token is gone", async () => {
    const fixture = await installerFixture(["developer", "intake"]);
    await fixture.installer.reserve({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    await fixture.installer.installUserScope();
    await fixture.vault.clear();
    await fixture.journal.update((journal) => {
      const expired = new Date(Date.now() - 60_000).toISOString();
      journal.setupTokenExpiresAt = expired;
      journal.leaseExpiresAt = expired;
      journal.finalizeNonceExpiresAt = expired;
    });

    const cancelled = await fixture.installer.cancelUserScope(
      "Expired local setup cancelled",
    );

    expect(cancelled.phase).toBe("cancelled");
    expect(fixture.components.managerReady).toEqual(new Set());
    expect(fixture.components.installed).toEqual(new Set());
    expect(fixture.components.supervisionReady).toEqual(new Set());
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status)
      .toBe("available");
  });

  it("blocks reduced-assurance setup until the installer records an explicit acknowledgment", async () => {
    const fixture = await installerFixture(["developer"]);
    await expect(fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: false,
    })).rejects.toThrow("explicit acknowledgment");
    expect(await fixture.store.listDevices(DEFAULT_ORGANIZATION_ID)).toEqual([]);

    const retried = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      friendlyName: "Acknowledged Device",
      reducedAssuranceAcknowledged: true,
    });
    expect(retried).toMatchObject({
      phase: "active",
      friendlyName: "Acknowledged Device",
      reducedAssuranceAcknowledged: true,
    });
  });

  it("adds only the missing role while preserving the installed Device identity and sibling role", async () => {
    const fixture = await installerFixture(["developer"]);
    const initial = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    const pairing = await fixture.store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["intake"], existingDeviceId: initial.deviceId },
      "oidc:tenant-admin",
    );
    const result = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: pairing.secret,
      reducedAssuranceAcknowledged: false,
      existingDeviceIdentity: installedIdentity(initial),
    });

    expect(result).toMatchObject({
      phase: "active",
      deviceId: initial.deviceId,
      authorizedRoles: ["developer", "intake"],
    });
    expect(result.endpoints.developer?.keyId)
      .toBe(initial.endpoints.developer?.keyId);
    expect(fixture.components.roleInstallCount).toEqual({
      developer: 1,
      intake: 1,
    });
    expect(fixture.components.activated).toEqual(
      new Set(["developer", "intake"]),
    );
    const [device] = await fixture.store.listDevices(DEFAULT_ORGANIZATION_ID);
    expect(device?.deviceId).toBe(initial.deviceId);
    expect(device?.endpoints.map((endpoint) => endpoint.role).sort())
      .toEqual(["developer", "intake"]);
    expect(await fixture.journal.loadPriorActive()).toBeUndefined();
  });

  it("rejects an add-role package from a different Device release", async () => {
    const fixture = await installerFixture(["developer"]);
    const initial = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    const pairing = await fixture.store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["intake"], existingDeviceId: initial.deviceId },
      "oidc:tenant-admin",
    );

    await expect(fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.1.0",
      pairingKey: pairing.secret,
      reducedAssuranceAcknowledged: false,
      existingDeviceIdentity: installedIdentity(initial),
    })).rejects.toThrow(
      "This Device is installed at 1.0.0; update it before adding a role from 1.1.0.",
    );
    expect(fixture.components.roleInstallCount).toEqual({
      developer: 1,
      intake: 0,
    });
  });

  it("rolls back only staged add-role work and restores the installed Device journal", async () => {
    const fixture = await installerFixture(["developer"]);
    const initial = await fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: fixture.pairingSecret,
      reducedAssuranceAcknowledged: true,
    });
    const pairing = await fixture.store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["intake"], existingDeviceId: initial.deviceId },
      "oidc:tenant-admin",
    );
    fixture.components.failRole = "intake";
    await expect(fixture.installer.install({
      brokerUrl: "http://127.0.0.1:9681",
      installerVersion: "1.0.0",
      pairingKey: pairing.secret,
      reducedAssuranceAcknowledged: false,
      existingDeviceIdentity: installedIdentity(initial),
    })).rejects.toThrow("simulated intake install failure");

    fixture.components.failRole = undefined;
    const restored = await fixture.installer.cancel("Cancel add role");
    expect(restored).toMatchObject({
      phase: "active",
      deviceId: initial.deviceId,
      authorizedRoles: ["developer"],
    });
    expect(fixture.components.installed).toEqual(new Set(["developer"]));
    expect(fixture.components.supervisionReady).toEqual(
      new Set(["developer"]),
    );
    expect(fixture.components.managerReady).toEqual(new Set(["user"]));
    expect((await fixture.store.listPairingKeys(DEFAULT_ORGANIZATION_ID))
      .find((key) => key.pairingKeyId === pairing.pairingKeyId)?.status)
      .toBe("available");
  });
});

function installedIdentity(journal: InstallerJournal) {
  if (!journal.deviceId
    || !journal.bindingKeyId
    || !journal.bindingPublicJwk
    || !journal.machineCommitment
    || !journal.assuranceLevel
    || !journal.assuranceProvider
    || !journal.assuranceEvidence) {
    throw new Error("Initial installation identity is incomplete.");
  }
  return {
    deviceId: journal.deviceId,
    installationOwnershipId:
      journal.installationOwnershipId ?? journal.operationId,
    hostname: journal.hostname,
    friendlyName: journal.friendlyName,
    platform: journal.platform,
    installedRoles: [...journal.authorizedRoles],
    keyId: journal.bindingKeyId,
    publicJwk: journal.bindingPublicJwk,
    machineCommitment: journal.machineCommitment,
    assuranceLevel: journal.assuranceLevel,
    assuranceProvider: journal.assuranceProvider,
    assuranceEvidence: journal.assuranceEvidence,
  };
}

async function installerFixture(roles: DeviceRole[]) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-installer-core-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "broker.json"), {
    pairingDisplaySecret: "test-pairing-envelope-secret-with-32-characters",
  });
  await store.initialize();
  const pairing = await store.createPairingKey(
    DEFAULT_ORGANIZATION_ID,
    { roles },
    "oidc:tenant-admin",
  );
  const journal = new InstallerJournalStore(join(directory, "installer", "journal.json"));
  const vault = new InstallerSecretVault(
    join(directory, "installer", "vault"),
    undefined,
    undefined,
    "linux",
  );
  const crypto = new SoftwarePlatformCryptoProvider(
    join(directory, "platform-crypto"),
    undefined,
    { storagePlatform: "linux" },
  );
  const endpointCrypto = {
    developer: new SoftwarePlatformCryptoProvider(
      join(directory, "platform-crypto", "developer"),
      undefined,
      { storagePlatform: "linux" },
    ),
    intake: new SoftwarePlatformCryptoProvider(
      join(directory, "platform-crypto", "intake"),
      undefined,
      { storagePlatform: "linux" },
    ),
  };
  const components = new FakeComponents();
  const createInstaller = () => new EnrollmentInstaller(
    journal,
    vault,
    crypto,
    components,
    brokerFetch(store),
    (role) => endpointCrypto[role],
  );
  const installer = createInstaller();
  return {
    directory,
    store,
    pairingSecret: pairing.secret,
    journal,
    vault,
    components,
    installer,
    createInstaller,
  };
}

class FakeComponents implements InstallerComponents {
  packageReady = false;
  readonly managerReady = new Set<"user" | "machine">();
  readonly managerOwners = new Map<
    "user" | "machine",
    Set<string>
  >();
  readonly supervisionReady = new Set<DeviceRole>();
  failRole?: DeviceRole;
  managerInstallCount = 0;
  roleInstallCount: Record<DeviceRole, number> = { developer: 0, intake: 0 };
  readonly installed = new Set<DeviceRole>();
  readonly activated = new Set<DeviceRole>();

  async verifyPackage(): Promise<void> { this.packageReady = true; }
  async packageVerified(): Promise<boolean> { return this.packageReady; }
  async installManager(journal: InstallerJournal): Promise<void> {
    await this.installManagerScope("user", journal);
    if (journal.authorizedRoles.includes("intake")) {
      await this.installManagerScope("machine", journal);
    }
  }
  async managerInstalled(journal: InstallerJournal): Promise<boolean> {
    return this.managerReady.has("user")
      && (!journal.authorizedRoles.includes("intake")
        || this.managerReady.has("machine"));
  }
  async installManagerScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void> {
    this.managerInstallCount += 1;
    const owners = this.managerOwners.get(scope) ?? new Set<string>();
    owners.add(journal.operationId);
    this.managerOwners.set(scope, owners);
    this.managerReady.add(scope);
  }
  async managerScopeInstalled(
    scope: "user" | "machine",
    _journal: InstallerJournal,
  ): Promise<boolean> {
    return this.managerReady.has(scope);
  }
  async removeManagerScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void> {
    const owners = this.managerOwners.get(scope);
    owners?.delete(journal.operationId);
    if (!owners?.size) {
      this.managerOwners.delete(scope);
      this.managerReady.delete(scope);
    }
  }
  async installRole(role: DeviceRole): Promise<void> {
    this.roleInstallCount[role] += 1;
    if (this.failRole === role) throw new Error(`simulated ${role} install failure`);
    this.installed.add(role);
  }
  async roleInstalled(role: DeviceRole): Promise<boolean> { return this.installed.has(role); }
  async configureSupervision(journal: InstallerJournal): Promise<void> {
    for (const role of journal.authorizedRoles) {
      await this.configureRoleSupervision(role);
    }
  }
  async supervisionConfigured(journal: InstallerJournal): Promise<boolean> {
    return journal.authorizedRoles.every((role) => this.supervisionReady.has(role));
  }
  async configureRoleSupervision(role: DeviceRole): Promise<void> {
    this.supervisionReady.add(role);
  }
  async roleSupervisionConfigured(role: DeviceRole): Promise<boolean> {
    return this.supervisionReady.has(role);
  }
  async removeRoleSupervision(role: DeviceRole): Promise<void> {
    this.supervisionReady.delete(role);
  }
  async startSetupRole(): Promise<void> {}
  async roleHealth(role: DeviceRole) {
    return {
      healthy: this.installed.has(role),
      installedVersion: "1.0.0",
      owningUserLabel: role === "developer" ? "test-user" : undefined,
      capabilities: [{ id: `${role}.status`, version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
    };
  }
  async activateRole(role: DeviceRole): Promise<void> { this.activated.add(role); }
  async synchronizeUserState(): Promise<void> {}
  async synchronizeMachineState(): Promise<void> {}
  async rollbackStep(step: EnrollmentStepName | "package_verified", _journal: InstallerJournal): Promise<void> {
    if (step === "package_verified") this.packageReady = false;
    if (step === "manager_installed") this.managerReady.clear();
    if (step === "supervision_configured") this.supervisionReady.clear();
    if (step === "developer_installed") this.installed.delete("developer");
    if (step === "intake_installed") this.installed.delete("intake");
  }
}

function brokerFetch(store: BrokerStore): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = init?.body ? JSON.parse(String(init.body)) as unknown : {};
    const transaction = url.pathname.match(/^\/api\/v1\/device-enrollment\/([^/]+)(?:\/(.*))?$/);
    try {
      if (url.pathname === "/api/v1/device-enrollment/begin") {
        return json(await store.beginEnrollment(body as Parameters<BrokerStore["beginEnrollment"]>[0]), 201);
      }
      if (!transaction) return json({ error: "Not found" }, 404);
      const transactionId = decodeURIComponent(transaction[1]!);
      const action = transaction[2] ?? "";
      if (action === "prove") {
        return json(await store.proveEnrollment(transactionId, body as Parameters<BrokerStore["proveEnrollment"]>[1]));
      }
      if (action === "binding-cancel") {
        return json(await store.cancelEnrollmentWithBinding(
          transactionId,
          body as Parameters<BrokerStore["cancelEnrollmentWithBinding"]>[1],
        ));
      }
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      if (!token) return json({ error: "Setup token required" }, 401);
      if (action === "renew") {
        return json(await store.renewEnrollment(transactionId, token, body as Parameters<BrokerStore["renewEnrollment"]>[2]));
      }
      if (action.startsWith("steps/")) {
        return json(await store.updateEnrollmentStep(
          transactionId,
          token,
          action.slice("steps/".length) as EnrollmentStepName,
          body as Parameters<BrokerStore["updateEnrollmentStep"]>[3],
        ));
      }
      if (action === "finalize") {
        return json(await store.finalizeEnrollment(
          transactionId,
          token,
          body as Parameters<BrokerStore["finalizeEnrollment"]>[2],
        ), 201);
      }
      if (action === "cancel") {
        return json(await store.cancelEnrollment(transactionId, token, body));
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Request failed" }, 409);
    }
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
