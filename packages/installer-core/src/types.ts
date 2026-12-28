import type {
  AgentCapability,
  AgentPlatform,
  DeviceAssuranceLevel,
  DeviceAssuranceProvider,
  DeviceRole,
  EnrollmentStepName,
  SafeAssuranceEvidence,
} from "@faultline/contracts";
import type { KeyDescriptor } from "@faultline/platform-crypto";
import type { InstallerJournal } from "./journal.js";

export interface InstallerRoleHealth {
  healthy: boolean;
  installedVersion: string;
  owningUserLabel?: string;
  capabilities: AgentCapability[];
  supportedContractVersions: number[];
  detail?: string;
  endpointId?: string;
  brokerConnected?: boolean;
  brokerIdentityRejected?: boolean;
  appliedRevisionId?: string;
  appliedRevisionAuthor?: string;
}

export interface InstallerComponents {
  verifyPackage(journal: InstallerJournal): Promise<void>;
  packageVerified(journal: InstallerJournal): Promise<boolean>;
  installManager(journal: InstallerJournal): Promise<void>;
  managerInstalled(journal: InstallerJournal): Promise<boolean>;
  installManagerScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void>;
  managerScopeInstalled(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<boolean>;
  removeManagerScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void>;
  installRole(role: DeviceRole, journal: InstallerJournal): Promise<void>;
  roleInstalled(role: DeviceRole, journal: InstallerJournal): Promise<boolean>;
  configureSupervision(journal: InstallerJournal): Promise<void>;
  supervisionConfigured(journal: InstallerJournal): Promise<boolean>;
  configureRoleSupervision(role: DeviceRole, journal: InstallerJournal): Promise<void>;
  roleSupervisionConfigured(role: DeviceRole, journal: InstallerJournal): Promise<boolean>;
  removeRoleSupervision(role: DeviceRole, journal: InstallerJournal): Promise<void>;
  startSetupRole(role: DeviceRole, journal: InstallerJournal): Promise<void>;
  roleHealth(role: DeviceRole, journal: InstallerJournal): Promise<InstallerRoleHealth>;
  activateRole(role: DeviceRole, journal: InstallerJournal): Promise<void>;
  synchronizeUserState(journal: InstallerJournal): Promise<void>;
  synchronizeMachineState(journal: InstallerJournal): Promise<void>;
  rollbackStep(step: EnrollmentStepName | "package_verified", journal: InstallerJournal): Promise<void>;
}

export interface EnrollmentInstallInput {
  brokerUrl: string;
  installerVersion: string;
  friendlyName?: string;
  pairingKey?: string;
  reducedAssuranceAcknowledged: boolean;
  existingDeviceIdentity?: {
    deviceId: string;
    installationOwnershipId: string;
    hostname: string;
    friendlyName: string;
    platform: AgentPlatform;
    installedRoles: DeviceRole[];
    keyId: string;
    publicJwk: KeyDescriptor["publicJwk"];
    machineCommitment: string;
    assuranceLevel: DeviceAssuranceLevel;
    assuranceProvider: DeviceAssuranceProvider;
    assuranceEvidence: SafeAssuranceEvidence;
  };
}
