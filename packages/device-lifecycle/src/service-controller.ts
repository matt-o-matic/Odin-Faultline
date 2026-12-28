import type { DeviceRole } from "@faultline/contracts";
import type { InstallerJournal, InstallerRoleHealth } from "@faultline/installer-core";

export interface EndpointServiceDefinition {
  role: DeviceRole;
  entrypoint: string;
  supervisorEntrypoint: string;
  serviceWrapperPath?: string;
  installRoot: string;
  identityPath: string;
  platformCryptoRoot: string;
  installationRecordPath: string;
  brokerOrigin: string;
  version: string;
  setupOnly: boolean;
}

export interface DeviceServiceController {
  install(definition: EndpointServiceDefinition): Promise<void>;
  installed(
    role: DeviceRole,
    expected?: EndpointServiceDefinition,
  ): Promise<boolean>;
  start(role: DeviceRole, setupOnly: boolean): Promise<void>;
  health(role: DeviceRole, journal: InstallerJournal): Promise<InstallerRoleHealth>;
  activate(role: DeviceRole): Promise<void>;
  stop(role: DeviceRole): Promise<void>;
  remove(role: DeviceRole): Promise<void>;
}
