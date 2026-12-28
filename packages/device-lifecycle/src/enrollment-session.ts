import { arch } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  DeviceReleaseManifest,
  DeviceRole,
} from "@faultline/contracts";
import {
  EnrollmentInstaller,
  InstallerJournalStore,
  InstallerSecretVault,
  type EnrollmentInstallInput,
  type InstallerJournal,
  type InstallerPhase,
} from "@faultline/installer-core";
import { LocalStatusRepository } from "@faultline/local-manager";
import {
  createPlatformCrypto,
  type AssuranceCapability,
  type PlatformCryptoProvider,
} from "@faultline/platform-crypto";
import {
  assertPathContained,
  currentPlatform,
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import { FilesystemInstallerComponents } from "./filesystem-components.js";
import {
  installationRecordPath,
  readableInstallationRecordScopes,
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";
import {
  DeviceReleaseVerifier,
  type ReleaseTrustValue,
  type VerifiedDeviceRelease,
} from "./release-verifier.js";
import { createPlatformServiceController } from "./service-factory.js";

export interface DeviceEnrollmentSessionOptions {
  payloadRoot: string;
  brokerOrigin: string;
  releaseTrust: Readonly<Record<string, ReleaseTrustValue>>;
  paths?: FaultlinePlatformPaths;
  linuxDeveloperUserId?: number;
  macosUserId?: number;
  macosUserName?: string;
  machineScopeOnly?: boolean;
  fetch?: typeof fetch;
}

export interface DeviceEnrollmentInspection {
  manifest: DeviceReleaseManifest;
  capability: AssuranceCapability;
  phase?: InstallerPhase;
  authorizedRoles: DeviceRole[];
  installedDeviceId?: string;
  installedRoles: DeviceRole[];
  authorizationExpired: boolean;
  machineScopeStarted: boolean;
  resumable: boolean;
  cancellable: boolean;
}

export interface DeviceEnrollmentStartInput {
  pairingKey: string;
  friendlyName?: string;
  reducedAssuranceAcknowledged: boolean;
}

export class DeviceEnrollmentSession {
  private readonly payloadRoot: string;
  private readonly paths: FaultlinePlatformPaths;
  private verifiedRelease?: Promise<VerifiedDeviceRelease>;
  private deviceProvider?: Promise<PlatformCryptoProvider>;

  constructor(private readonly options: DeviceEnrollmentSessionOptions) {
    this.payloadRoot = resolve(options.payloadRoot);
    this.paths = options.paths ?? faultlinePlatformPaths();
  }

  async inspect(): Promise<DeviceEnrollmentInspection> {
    await this.prepareMetadataRoots();
    const journalStore = this.journalStore();
    const [release, capability, journal, installed] = await Promise.all([
      this.release(),
      this.deviceCrypto().then((provider) => provider.probe()),
      journalStore.load(),
      journalStore.installedJournal(),
    ]);
    const pending = Boolean(
      journal?.enrollmentTransactionId
      && !["active", "cancelled"].includes(journal.phase),
    );
    const cancellable = Boolean(pending && !journal?.deviceId);
    const authorizationExpired = Boolean(
      cancellable
      && [
        journal?.setupTokenExpiresAt,
        journal?.leaseExpiresAt,
        journal?.finalizeNonceExpiresAt,
      ].some((expiresAt) =>
        !expiresAt || Date.parse(expiresAt) <= Date.now()),
    );
    const machineScopeStarted = [
      "manager_machine_installed",
      "intake_installed",
      "intake_supervision_configured",
      "intake_health_verified",
    ].some((step) => {
      const state = journal?.steps[step]?.state;
      return Boolean(state && state !== "pending" && state !== "rolled_back");
    });
    return {
      manifest: release.manifest,
      capability,
      phase: journal?.phase,
      authorizedRoles: [...(journal?.authorizedRoles ?? [])],
      installedDeviceId: installed?.deviceId,
      installedRoles: [...(installed?.authorizedRoles ?? [])],
      authorizationExpired,
      machineScopeStarted,
      resumable: pending && !authorizationExpired,
      cancellable,
    };
  }

  async verify(): Promise<DeviceReleaseManifest> {
    return (await this.release()).manifest;
  }

  async start(input: DeviceEnrollmentStartInput): Promise<InstallerJournal> {
    if (!/^flk_[A-Za-z0-9_-]{32,240}$/.test(input.pairingKey)) {
      throw new Error("Pairing key format is invalid.");
    }
    const journal = await this.journalStore().load();
    if (journal?.phase === "cancelled") {
      await this.journalStore().resetCancelled();
    }
    return this.run({
      pairingKey: input.pairingKey,
      friendlyName: input.friendlyName,
      reducedAssuranceAcknowledged: input.reducedAssuranceAcknowledged,
    });
  }

  async reserve(input: DeviceEnrollmentStartInput): Promise<InstallerJournal> {
    if (!/^flk_[A-Za-z0-9_-]{32,240}$/.test(input.pairingKey)) {
      throw new Error("Pairing key format is invalid.");
    }
    const journal = await this.journalStore().load();
    if (journal?.phase === "cancelled") {
      await this.journalStore().resetCancelled();
    }
    const release = await this.release();
    const existingDeviceIdentity = await this.existingDeviceIdentity();
    return (await this.installer()).reserve({
      pairingKey: input.pairingKey,
      friendlyName: input.friendlyName,
      reducedAssuranceAcknowledged: input.reducedAssuranceAcknowledged,
      brokerUrl: this.options.brokerOrigin,
      installerVersion: release.manifest.version,
      existingDeviceIdentity,
    });
  }

  resume(): Promise<InstallerJournal> {
    return this.run({ reducedAssuranceAcknowledged: false });
  }

  async installUserScope(): Promise<InstallerJournal> {
    return (await this.installer()).installUserScope();
  }

  async installMachineScope(): Promise<InstallerJournal> {
    return (await this.installer()).installMachineScope();
  }

  async authorizeMachineScope(): Promise<InstallerJournal> {
    return (await this.installer()).authorizeMachineScope();
  }

  async installPreauthorizedMachineScope(): Promise<InstallerJournal> {
    return (await this.installer()).installPreauthorizedMachineScope();
  }

  async finalizeEnrollment(): Promise<InstallerJournal> {
    return (await this.installer()).finalizeEnrollment();
  }

  async activateUserScope(): Promise<InstallerJournal> {
    return (await this.installer()).activateUserScope();
  }

  async activateMachineScope(): Promise<InstallerJournal> {
    return (await this.installer()).activateMachineScope();
  }

  async synchronizeUserState(): Promise<InstallerJournal> {
    return (await this.installer()).synchronizeUserState();
  }

  async synchronizeMachineState(): Promise<InstallerJournal> {
    return (await this.installer()).synchronizeMachineState();
  }

  waitForMachineScopeReady(signal?: AbortSignal): Promise<InstallerJournal> {
    return this.waitForJournal(
      (journal) => [
        "manager_machine_installed",
        "intake_installed",
        "intake_supervision_configured",
        "intake_health_verified",
      ].every((step) => journal.steps[step]?.state === "succeeded"),
      "Intake machine setup",
      [
        "manager_machine_installed",
        "intake_installed",
        "intake_supervision_configured",
        "intake_health_verified",
      ],
      signal,
    );
  }

  waitForBrokerFinalization(): Promise<InstallerJournal> {
    return this.waitForJournal(
      (journal) => Boolean(journal.deviceId),
      "Broker enrollment finalization",
      [
        "broker_manager_installed",
        "broker_supervision_configured",
        "broker_health_verified",
        "broker_finalized",
      ],
    );
  }

  async complete(): Promise<InstallerJournal> {
    return (await this.installer()).complete();
  }

  async cancelMachineScope(): Promise<InstallerJournal> {
    return (await this.installer()).cancelMachineScope();
  }

  async cancelUserScope(reason?: string): Promise<InstallerJournal> {
    return (await this.installer()).cancelUserScope(reason);
  }

  async cancel(reason?: string): Promise<InstallerJournal> {
    return (await this.installer()).cancel(reason);
  }

  private async run(
    input: Pick<
      EnrollmentInstallInput,
      "pairingKey" | "friendlyName" | "reducedAssuranceAcknowledged"
    >,
  ): Promise<InstallerJournal> {
    const release = await this.release();
    const existingDeviceIdentity = await this.existingDeviceIdentity();
    return (await this.installer()).install({
      ...input,
      brokerUrl: this.options.brokerOrigin,
      installerVersion: release.manifest.version,
      existingDeviceIdentity,
    });
  }

  private async existingDeviceIdentity():
    Promise<EnrollmentInstallInput["existingDeviceIdentity"]> {
    const installed = await this.journalStore().installedJournal();
    if (installed) {
      if (!installed.deviceId
        || !installed.bindingKeyId
        || !installed.bindingPublicJwk
        || !installed.machineCommitment
        || !installed.assuranceLevel
        || !installed.assuranceProvider
        || !installed.assuranceEvidence) {
        throw new Error(
          "Installed Device identity metadata is incomplete; repair or re-enroll before adding a role.",
        );
      }
      return {
        deviceId: installed.deviceId,
        installationOwnershipId:
          installed.installationOwnershipId ?? installed.operationId,
        hostname: installed.hostname,
        friendlyName: installed.friendlyName,
        platform: installed.platform,
        installedRoles: [...installed.authorizedRoles],
        keyId: installed.bindingKeyId,
        publicJwk: installed.bindingPublicJwk,
        machineCommitment: installed.machineCommitment,
        assuranceLevel: installed.assuranceLevel,
        assuranceProvider: installed.assuranceProvider,
        assuranceEvidence: installed.assuranceEvidence,
      };
    }
    const records = await this.installedRecords();
    if (!records.length) return undefined;
    const first = records[0]!;
    if (records.some((record) => record.deviceId !== first.deviceId)
      || !first.bindingKeyId
      || !first.bindingPublicJwk
      || !first.machineCommitment
      || !first.assuranceEvidence
      || !first.installationOwnershipId
      || !first.statusSeed?.assuranceLevel
      || !first.statusSeed.assuranceProvider) {
      throw new Error(
        "Installed Device identity metadata is incomplete; repair or re-enroll before adding a role.",
      );
    }
    return {
      deviceId: first.deviceId,
      installationOwnershipId: first.installationOwnershipId,
      hostname: first.statusSeed.hostname,
      friendlyName: first.statusSeed.friendlyName,
      platform: first.statusSeed.platform,
      installedRoles: [...new Set(records.flatMap((record) =>
        record.endpoints.map((endpoint) => endpoint.role)))],
      keyId: first.bindingKeyId,
      publicJwk: first.bindingPublicJwk,
      machineCommitment: first.machineCommitment,
      assuranceLevel: first.statusSeed.assuranceLevel,
      assuranceProvider: first.statusSeed.assuranceProvider,
      assuranceEvidence: first.assuranceEvidence,
    };
  }

  private async installedRecords(): Promise<DeviceInstallationRecord[]> {
    const records = await Promise.all(
      readableInstallationRecordScopes(
        this.paths,
        this.options.machineScopeOnly,
      ).map(async (scope) => {
        try {
          return await readInstallationRecord(
            installationRecordPath(this.paths, scope),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      }),
    );
    return records.filter(
      (record): record is DeviceInstallationRecord => Boolean(record),
    );
  }

  private async waitForJournal(
    ready: (journal: InstallerJournal) => boolean,
    operation: string,
    failureSteps: readonly string[],
    signal?: AbortSignal,
  ): Promise<InstallerJournal> {
    const deadline = Date.now() + 10 * 60_000;
    const journalStore = this.journalStore();
    const initial = await journalStore.load();
    if (!initial) throw new Error("Installer journal does not exist.");
    const initialFailures = new Map(
      failureSteps.flatMap((step) => {
        const state = initial.steps[step];
        return state?.state === "failed" ? [[step, state.updatedAt] as const] : [];
      }),
    );
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const journal = await journalStore.load();
      if (!journal) throw new Error("Installer journal does not exist.");
      if (ready(journal)) return journal;
      if (journal.phase === "cancelled") {
        throw new Error(`${operation} was cancelled.`);
      }
      const failed = failureSteps.find((step) => {
        const state = journal.steps[step];
        return state?.state === "failed"
          && initialFailures.get(step) !== state.updatedAt;
      });
      if (failed) {
        throw new Error(`${operation} failed during ${failed}.`);
      }
      await delay(200, undefined, { signal });
    }
    throw new Error(`${operation} did not complete within ten minutes.`);
  }

  private async installer(): Promise<EnrollmentInstaller> {
    const release = await this.release();
    const metadata = await this.prepareMetadataRoots();
    const statusRepository = new LocalStatusRepository(
      assertPathContained(
        resolve(this.paths.user.data, "status.json"),
        this.paths.user.data,
      ),
    );
    const userReleaseRoot = releaseRoot(
      this.paths.user.developerInstall,
      release.manifest.version,
    );
    const machineReleaseRoot = releaseRoot(
      this.paths.machine.install,
      release.manifest.version,
    );
    const components = new FilesystemInstallerComponents({
      manifestPath: release.manifestPath,
      payloadRoot: release.root,
      paths: this.paths,
      verifier: this.verifier(),
      services: createPlatformServiceController({
        paths: this.paths,
        nodePaths: {
          developer: assertPathContained(
            resolve(userReleaseRoot, "runtime", "user", nodeFilename()),
            userReleaseRoot,
          ),
          intake: assertPathContained(
            resolve(machineReleaseRoot, "runtime", "machine", nodeFilename()),
            machineReleaseRoot,
          ),
        },
        macosUserId: this.options.macosUserId,
        fetch: this.options.fetch,
      }),
      statusRepository,
      linuxDeveloperUserId: this.options.linuxDeveloperUserId,
      macosUserId: this.options.macosUserId,
      macosUserName: this.options.macosUserName,
      machineScopeOnly: this.options.machineScopeOnly,
    });
    return new EnrollmentInstaller(
      this.journalStore(),
      new InstallerSecretVault(
        assertPathContained(
          resolve(metadata.installer, "protected"),
          metadata.installer,
        ),
        requiredNativeBinding(release),
        currentPlatform() === "macos"
          ? this.macosUserTrustedApplications(release)
          : undefined,
      ),
      await this.deviceCrypto(),
      components,
      this.options.fetch,
      (role) => this.roleCrypto(role, release),
    );
  }

  private journalStore(): InstallerJournalStore {
    const root = assertPathContained(
      resolve(this.paths.user.data, "installer"),
      this.paths.user.data,
    );
    return new InstallerJournalStore(
      assertPathContained(resolve(root, "journal.json"), root),
    );
  }

  private release(): Promise<VerifiedDeviceRelease> {
    this.verifiedRelease ??= this.verifier().verify(
      assertPathContained(
        resolve(this.payloadRoot, "manifest.json"),
        this.payloadRoot,
      ),
      this.payloadRoot,
    );
    return this.verifiedRelease;
  }

  private verifier(): DeviceReleaseVerifier {
    return new DeviceReleaseVerifier(this.options.releaseTrust, {
      platform: currentPlatform(),
      architecture: supportedArchitecture(),
    });
  }

  private deviceCrypto(): Promise<PlatformCryptoProvider> {
    this.deviceProvider ??= this.release().then((release) =>
      createPlatformCrypto({
        dataRoot: assertPathContained(
          resolve(this.paths.user.data, "device", "platform-crypto"),
          this.paths.user.data,
        ),
        nativeBindingPath: requiredNativeBinding(release),
        forceSoftware: currentPlatform() === "macos",
        macosTrustedApplications:
          currentPlatform() === "macos"
            ? this.macosUserTrustedApplications(release)
            : undefined,
      }));
    return this.deviceProvider;
  }

  private roleCrypto(
    role: DeviceRole,
    release: VerifiedDeviceRelease,
  ): Promise<PlatformCryptoProvider> {
    const parent = role === "developer"
      ? this.paths.user.data
      : this.paths.machine.data;
    const machineScope = role === "intake";
    return createPlatformCrypto({
      dataRoot: assertPathContained(
        resolve(parent, role, "platform-crypto"),
        parent,
      ),
      nativeBindingPath: requiredNativeBinding(release),
      forceSoftware: currentPlatform() === "macos",
      machineScope,
      macosTrustedApplications: currentPlatform() === "macos"
        ? machineScope
          ? this.macosIntakeTrustedApplications(release)
          : this.macosUserTrustedApplications(release)
        : undefined,
    });
  }

  private macosUserTrustedApplications(
    release: VerifiedDeviceRelease,
  ): readonly string[] {
    return [
      resolve(process.execPath),
      requiredUserRuntime(release),
    ];
  }

  private macosIntakeTrustedApplications(
    release: VerifiedDeviceRelease,
  ): readonly string[] {
    const machineReleaseRoot = releaseRoot(
      this.paths.machine.install,
      release.manifest.version,
    );
    return [
      resolve(process.execPath),
      assertPathContained(
        resolve(machineReleaseRoot, "runtime", "machine", nodeFilename()),
        machineReleaseRoot,
      ),
    ];
  }

  private async prepareMetadataRoots(): Promise<{
    device: string;
    installer: string;
  }> {
    const device = await ensureFaultlineOwnedRoot(
      assertPathContained(
        resolve(this.paths.user.data, "device"),
        this.paths.user.data,
      ),
      this.paths.user.data,
      "device-data",
      "faultline-installation",
    );
    const installer = await ensureFaultlineOwnedRoot(
      assertPathContained(
        resolve(this.paths.user.data, "installer"),
        this.paths.user.data,
      ),
      this.paths.user.data,
      "installer-data",
      "faultline-installation",
    );
    await ensureFaultlineOwnedRoot(
      assertPathContained(
        resolve(this.paths.user.data, "installer-ownership"),
        this.paths.user.data,
      ),
      this.paths.user.data,
      "installer-ownership",
      "faultline-installation",
    );
    return { device, installer };
  }
}

function releaseRoot(base: string, version: string): string {
  const versions = assertPathContained(resolve(base, "releases"), base);
  return assertPathContained(resolve(versions, version), versions);
}

function requiredNativeBinding(release: VerifiedDeviceRelease): string {
  const path = release.componentPaths.get("native-platform-crypto-user");
  if (!path) {
    throw new Error("Verified Device release is missing its native identity provider.");
  }
  return path;
}

function requiredUserRuntime(release: VerifiedDeviceRelease): string {
  const path = release.componentPaths.get("node-runtime-user");
  if (!path) {
    throw new Error("Verified Device release is missing its user runtime.");
  }
  return path;
}

function nodeFilename(): string {
  return currentPlatform() === "windows" ? "node.exe" : "node";
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Faultline does not support ${value}.`);
  }
  return value;
}
