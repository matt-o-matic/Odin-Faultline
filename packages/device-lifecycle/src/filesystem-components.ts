import { constants } from "node:fs";
import {
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { writeProvisionedAgentIdentity } from "@faultline/agent-runtime";
import {
  DEVICE_STATE_SCHEMA_VERSION,
  type DeviceReleaseComponent,
  type DeviceRole,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import type {
  InstallerComponents,
  InstallerJournal,
  InstallerRoleHealth,
} from "@faultline/installer-core";
import { LocalStatusRepository } from "@faultline/local-manager";
import {
  assertPathContained,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import {
  DeviceReleaseVerifier,
  sha256File,
  type VerifiedDeviceRelease,
} from "./release-verifier.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";
import {
  createInstallationRecord,
  installationRecordPath,
  mergeInstallationRecords,
  readableInstallationRecordScopes,
  readInstallationRecord,
  type DeviceInstallationRecord,
  writeInstallationRecords,
} from "./installation-record.js";
import type {
  DeviceServiceController,
  EndpointServiceDefinition,
} from "./service-controller.js";
import {
  inspectLinuxCommandLink,
  installLinuxCommandLink,
  removeLinuxCommandLink,
} from "./linux-cli.js";

interface OwnershipRecord {
  schemaVersion: 1;
  operationId: string;
  paths: string[];
}

export interface FilesystemInstallerComponentsOptions {
  manifestPath: string;
  payloadRoot: string;
  paths: FaultlinePlatformPaths;
  verifier: DeviceReleaseVerifier;
  services: DeviceServiceController;
  statusRepository: LocalStatusRepository;
  linuxDeveloperUserId?: number;
  macosUserId?: number;
  macosUserName?: string;
  machineScopeOnly?: boolean;
}

export class FilesystemInstallerComponents implements InstallerComponents {
  private verified?: VerifiedDeviceRelease;

  constructor(private readonly options: FilesystemInstallerComponentsOptions) {}

  async verifyPackage(_journal: InstallerJournal): Promise<void> {
    this.verified = await this.options.verifier.verify(
      this.options.manifestPath,
      this.options.payloadRoot,
    );
  }

  async packageVerified(journal: InstallerJournal): Promise<boolean> {
    try {
      await this.verifyPackage(journal);
      return true;
    } catch {
      return false;
    }
  }

  async installManager(journal: InstallerJournal): Promise<void> {
    for (const scope of this.relevantScopes(journal)) {
      await this.installManagerScope(scope, journal);
    }
  }

  async managerInstalled(journal: InstallerJournal): Promise<boolean> {
    const installed = await Promise.all(
      this.relevantScopes(journal).map((scope) =>
        this.managerScopeInstalled(scope, journal)),
    );
    return installed.every(Boolean);
  }

  async installManagerScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void> {
    if (scope === "machine" && !journal.authorizedRoles.includes("intake")) {
      throw new Error("Machine-scope manager components require Intake authorization.");
    }
    const components = this.sharedComponents(journal, scope);
    if (scope === "user") {
      this.requireNamedComponent(components, "local-manager");
      this.requireNamedComponent(components, "lifecycle-runner-user");
      this.requireNamedComponent(components, "native-platform-crypto-user");
      this.requireNamedComponent(components, "node-runtime-user");
    } else {
      this.requireNamedComponent(components, "lifecycle-runner-machine");
      this.requireNamedComponent(components, "native-platform-crypto-machine");
      this.requireNamedComponent(components, "node-runtime-machine");
    }
    await this.installComponents(components, journal);
    await this.installManifestScope(scope, journal);
    if (scope === "user") {
      const launcher = components.find(
        (component) => component.name === "linux-cli-launcher",
      );
      if (launcher) {
        await installLinuxCommandLink(
          this.options.paths,
          this.componentTarget(launcher),
        );
      }
    }
  }

  async managerScopeInstalled(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<boolean> {
    if (scope === "machine" && !journal.authorizedRoles.includes("intake")) {
      return false;
    }
    const installed = await this.componentsInstalled(
      this.sharedComponents(journal, scope),
      journal,
    ) && await this.manifestInstalled(scope);
    if (!installed || scope !== "user") return installed;
    const launcher = this.sharedComponents(journal, scope).find(
      (component) => component.name === "linux-cli-launcher",
    );
    if (!launcher) return true;
    return await inspectLinuxCommandLink(this.options.paths)
      .then((link) => link?.target === this.componentTarget(launcher))
      .catch(() => false);
  }

  async removeManagerScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void> {
    if (scope === "user") {
      const launcher = this.sharedComponents(journal, scope).find(
        (component) => component.name === "linux-cli-launcher",
      );
      if (launcher) {
        await removeLinuxCommandLink(
          this.options.paths,
          this.componentTarget(launcher),
        );
      }
    }
    await this.removeOwned(this.sharedComponents(journal, scope), journal);
    await this.removeOwnedManifestScope(scope, journal);
  }

  async installRole(role: DeviceRole, journal: InstallerJournal): Promise<void> {
    const components = this.roleComponents(role);
    this.requireNamedComponent(components, role === "developer" ? "developer-agent" : "intake-agent");
    this.requireNamedComponent(components, role === "developer" ? "developer-supervisor" : "intake-supervisor");
    if (role === "intake" && this.release().manifest.platform === "windows") {
      this.requireNamedComponent(components, "intake-service-wrapper");
    }
    await this.ensureRoleDataRoot(role, journal);
    await this.installComponents(components, journal);
  }

  async roleInstalled(role: DeviceRole, journal: InstallerJournal): Promise<boolean> {
    return this.componentsInstalled(this.roleComponents(role), journal);
  }

  async configureSupervision(journal: InstallerJournal): Promise<void> {
    for (const role of journal.authorizedRoles) {
      await this.configureRoleSupervision(role, journal);
    }
  }

  async supervisionConfigured(journal: InstallerJournal): Promise<boolean> {
    const installed = await Promise.all(
      journal.authorizedRoles.map((role) =>
        this.options.services.installed(
          role,
          this.serviceDefinition(role, journal, true),
        )),
    );
    return installed.every(Boolean);
  }

  async configureRoleSupervision(
    role: DeviceRole,
    journal: InstallerJournal,
  ): Promise<void> {
    if (!journal.authorizedRoles.includes(role)) {
      throw new Error(`${role} supervision is not authorized by the pairing key.`);
    }
    await this.options.services.install(this.serviceDefinition(role, journal, true));
  }

  roleSupervisionConfigured(
    role: DeviceRole,
    journal: InstallerJournal,
  ): Promise<boolean> {
    return this.options.services.installed(
      role,
      this.serviceDefinition(role, journal, true),
    );
  }

  async removeRoleSupervision(
    role: DeviceRole,
    _journal: InstallerJournal,
  ): Promise<void> {
    await this.options.services.stop(role).catch(() => undefined);
    await this.options.services.remove(role).catch(() => undefined);
  }

  async startSetupRole(role: DeviceRole, _journal: InstallerJournal): Promise<void> {
    await this.options.services.start(role, true);
  }

  roleHealth(role: DeviceRole, journal: InstallerJournal): Promise<InstallerRoleHealth> {
    return this.options.services.health(role, journal);
  }

  async activateRole(role: DeviceRole, journal: InstallerJournal): Promise<void> {
    const endpoint = journal.endpoints[role];
    if (!endpoint?.agent) throw new Error(`Broker-finalized ${role} endpoint identity is unavailable.`);
    await writeProvisionedAgentIdentity(this.identityPath(role), {
      agent: endpoint.agent,
      key: {
        keyId: endpoint.keyId,
        scope: role,
        label: `Faultline ${role} endpoint`,
        algorithm: "ES256",
        publicJwk: endpoint.publicJwk,
        assuranceLevel: endpoint.assuranceLevel,
        assuranceEvidence: endpoint.assuranceEvidence,
        createdAt: endpoint.keyCreatedAt,
      },
    });
    await this.writeInstallationRecord(journal, role);
    await this.options.services.activate(role);
    if (!this.options.machineScopeOnly) {
      await this.writeStatus(journal, role);
    }
  }

  async synchronizeUserState(journal: InstallerJournal): Promise<void> {
    if (this.options.machineScopeOnly) {
      throw new Error("The machine-only helper cannot write owning-user state.");
    }
    const record = this.createInstallationRecord(journal);
    let combined = record;
    try {
      const installed = await readInstallationRecord(
        installationRecordPath(this.options.paths, "user"),
      );
      combined = mergeInstallationRecords(installed, record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeInstallationRecords(this.options.paths, combined, ["user"]);
    const activated = journal.authorizedRoles.find((role) =>
      journal.steps[`${role}_activated`]?.state === "succeeded");
    if (!activated) {
      throw new Error(
        "No activated role is available for owner-state synchronization.",
      );
    }
    await this.writeStatus(journal, activated);
  }

  async synchronizeMachineState(journal: InstallerJournal): Promise<void> {
    if (!this.options.machineScopeOnly) {
      throw new Error(
        "Only the fixed machine helper can synchronize machine state.",
      );
    }
    const record = this.createInstallationRecord(journal);
    let combined = record;
    try {
      const installed = await readInstallationRecord(
        installationRecordPath(this.options.paths, "machine"),
      );
      combined = mergeInstallationRecords(installed, record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeInstallationRecords(this.options.paths, combined, ["machine"]);
  }

  async rollbackStep(
    step: Parameters<InstallerComponents["rollbackStep"]>[0],
    journal: InstallerJournal,
  ): Promise<void> {
    if (step === "supervision_configured") {
      for (const role of [...journal.authorizedRoles].reverse()) {
        await this.options.services.stop(role).catch(() => undefined);
        await this.options.services.remove(role).catch(() => undefined);
      }
      return;
    }
    if (step === "developer_installed") await this.removeOwned(this.roleComponents("developer"), journal);
    if (step === "intake_installed") await this.removeOwned(this.roleComponents("intake"), journal);
    if (step === "manager_installed") await this.removeOwned(this.sharedComponents(journal), journal);
    if (step === "manager_installed") await this.removeOwnedManifests(journal);
  }

  private release(): VerifiedDeviceRelease {
    if (!this.verified) throw new Error("Device release has not been verified.");
    return this.verified;
  }

  private sharedComponents(
    journal: InstallerJournal,
    scope?: "user" | "machine",
  ): DeviceReleaseComponent[] {
    return this.release().manifest.components.filter((component) =>
      component.roles.length === 0
      && (!scope || component.installScope === scope)
      && (component.installScope === "user" || journal.authorizedRoles.includes("intake")));
  }

  private roleComponents(role: DeviceRole): DeviceReleaseComponent[] {
    return this.release().manifest.components.filter((component) =>
      component.roles.includes(role));
  }

  private requireNamedComponent(components: DeviceReleaseComponent[], name: string): void {
    if (!components.some((component) => component.name === name)) {
      throw new Error(`Verified Device release is missing required ${name} component.`);
    }
  }

  private async installComponents(
    components: DeviceReleaseComponent[],
    journal: InstallerJournal,
  ): Promise<void> {
    for (const component of components) {
      const source = this.release().componentPaths.get(component.name);
      if (!source) throw new Error(`Verified component ${component.name} is unavailable.`);
      const target = this.componentTarget(component);
      await this.ensureReleaseRoot(component.installScope, journal);
      const existing = await stat(target).catch(() => undefined);
      if (existing) {
        if (!existing.isFile() || await sha256File(target) !== component.sha256) {
          throw new Error(`Installed component ${component.name} conflicts with the signed release.`);
        }
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target, constants.COPYFILE_EXCL);
      if (process.platform !== "win32") await chmod(target, component.executable ? 0o755 : 0o644);
      await this.recordOwnership(journal, target);
    }
  }

  private async componentsInstalled(
    components: DeviceReleaseComponent[],
    _journal: InstallerJournal,
  ): Promise<boolean> {
    if (components.length === 0) return false;
    for (const component of components) {
      const target = this.componentTarget(component);
      const targetStat = await stat(target).catch(() => undefined);
      if (!targetStat?.isFile() || targetStat.size !== component.size
        || await sha256File(target) !== component.sha256) return false;
    }
    return true;
  }

  private componentTarget(component: DeviceReleaseComponent): string {
    const root = this.releaseRoot(component.installScope);
    return assertPathContained(resolve(root, component.relativePath), root);
  }

  private releaseRoot(scope: DeviceReleaseComponent["installScope"]): string {
    const base = scope === "user"
      ? this.options.paths.user.developerInstall
      : this.options.paths.machine.install;
    const versions = resolve(base, "releases");
    return assertPathContained(resolve(versions, this.release().manifest.version), versions);
  }

  private async ensureReleaseRoot(
    scope: DeviceReleaseComponent["installScope"],
    journal: InstallerJournal,
  ): Promise<void> {
    const base = scope === "user"
      ? this.options.paths.user.developerInstall
      : this.options.paths.machine.install;
    const versions = resolve(base, "releases");
    await ensureFaultlineOwnedRoot(
      this.releaseRoot(scope),
      versions,
      "release",
      journal.installationOwnershipId ?? journal.operationId,
    );
  }

  private relevantScopes(journal: InstallerJournal): Array<DeviceReleaseComponent["installScope"]> {
    const scopes = this.release().manifest.components
      .filter((component) => (
        component.roles.length === 0
          ? component.installScope === "user" || journal.authorizedRoles.includes("intake")
          : component.roles.some((role) => journal.authorizedRoles.includes(role))
      ))
      .map((component) => component.installScope);
    return [...new Set(scopes)];
  }

  private async installManifestScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void> {
    const content = `${JSON.stringify(this.release().manifest, null, 2)}\n`;
    await this.ensureReleaseRoot(scope, journal);
    const root = this.releaseRoot(scope);
    const target = assertPathContained(resolve(root, "manifest.json"), root);
    const existing = await readFile(target, "utf8").catch(() => undefined);
    if (existing !== undefined && existing !== content) {
      throw new Error("Installed Device release manifest conflicts with the signed package.");
    }
    if (existing === undefined) {
      await writeFile(target, content, { encoding: "utf8", mode: 0o600 });
      await this.recordOwnership(journal, target);
    }
  }

  private async manifestInstalled(scope: "user" | "machine"): Promise<boolean> {
    const root = this.releaseRoot(scope);
    const path = assertPathContained(resolve(root, "manifest.json"), root);
    try {
      const manifest = JSON.parse(await readFile(path, "utf8"));
      this.options.verifier.verifyManifest(manifest);
      return true;
    } catch {
      return false;
    }
  }

  private serviceDefinition(
    role: DeviceRole,
    journal: InstallerJournal,
    setupOnly: boolean,
  ): EndpointServiceDefinition {
    const component = this.requireEntrypoint(role);
    const supervisor = this.requireSupervisor(role);
    const wrapper = role === "intake" && this.release().manifest.platform === "windows"
      ? this.roleComponents(role).find((candidate) => candidate.name === "intake-service-wrapper")
      : undefined;
    return {
      role,
      entrypoint: this.componentTarget(component),
      supervisorEntrypoint: this.componentTarget(supervisor),
      serviceWrapperPath: wrapper ? this.componentTarget(wrapper) : undefined,
      installRoot: this.releaseRoot(component.installScope),
      identityPath: this.identityPath(role),
      platformCryptoRoot: this.platformCryptoRoot(role),
      installationRecordPath: installationRecordPath(
        this.options.paths,
        role === "intake" ? "machine" : "user",
      ),
      brokerOrigin: journal.brokerUrl,
      version: journal.installerVersion,
      setupOnly,
    };
  }

  private requireEntrypoint(role: DeviceRole): DeviceReleaseComponent {
    const name = role === "developer" ? "developer-agent" : "intake-agent";
    const component = this.roleComponents(role).find((candidate) => candidate.name === name);
    if (!component) throw new Error(`Verified Device release is missing ${name}.`);
    return component;
  }

  private requireSupervisor(role: DeviceRole): DeviceReleaseComponent {
    const name = role === "developer" ? "developer-supervisor" : "intake-supervisor";
    const component = this.roleComponents(role).find((candidate) => candidate.name === name);
    if (!component) throw new Error(`Verified Device release is missing ${name}.`);
    return component;
  }

  private identityPath(role: DeviceRole): string {
    const root = role === "developer"
      ? this.options.paths.user.data
      : this.options.paths.machine.data;
    return assertPathContained(resolve(root, role, "identity.json"), root);
  }

  private platformCryptoRoot(role: DeviceRole): string {
    const root = role === "developer"
      ? this.options.paths.user.data
      : this.options.paths.machine.data;
    return assertPathContained(resolve(root, role, "platform-crypto"), root);
  }

  private serviceStatePath(role: DeviceRole): string {
    const root = role === "developer"
      ? this.options.paths.user.data
      : this.options.paths.machine.data;
    return assertPathContained(resolve(root, role, "service-state.json"), root);
  }

  private async writeInstallationRecord(
    journal: InstallerJournal,
    activatedRole: DeviceRole,
  ): Promise<void> {
    const record = this.createInstallationRecord(journal);
    const activatedScope = activatedRole === "intake" ? "machine" : "user";
    if (!journal.existingDeviceId) {
      await writeInstallationRecords(this.options.paths, record, [activatedScope]);
      return;
    }
    const installed = await this.installedRecords();
    let combined = record;
    for (const candidate of installed.values()) {
      combined = mergeInstallationRecords(combined, candidate);
    }
    await writeInstallationRecords(this.options.paths, combined, [activatedScope]);
    if (this.options.machineScopeOnly) return;
    for (const [scope, candidate] of installed) {
      if (scope === activatedScope) continue;
      await writeInstallationRecords(
        this.options.paths,
        mergeInstallationRecords(candidate, combined),
        [scope],
      );
    }
  }

  private createInstallationRecord(
    journal: InstallerJournal,
  ): DeviceInstallationRecord {
    const lifecycleName = journal.authorizedRoles.includes("intake")
      ? "lifecycle-runner-machine"
      : "lifecycle-runner-user";
    const lifecycle = this.release().manifest.components.find(
      (component) => component.name === lifecycleName,
    );
    if (!lifecycle) throw new Error(`Verified Device release is missing ${lifecycleName}.`);
    return createInstallationRecord({
      journal,
      paths: this.options.paths,
      releaseVersion: this.release().manifest.version,
      lifecycleExecutable: this.componentTarget(lifecycle),
      deviceCryptoRoot: assertPathContained(
        resolve(this.options.paths.user.data, "device", "platform-crypto"),
        this.options.paths.user.data,
      ),
      statusPath: this.options.statusRepository.path,
      endpointDetails: (role) => {
        const entrypoint = this.requireEntrypoint(role);
        const owningUserId = this.options.linuxDeveloperUserId
          ?? this.options.macosUserId
          ?? userInfo().uid;
        return {
          ...(((role === "developer" && this.options.paths.platform === "linux")
            || this.options.paths.platform === "macos")
            && Number.isSafeInteger(owningUserId)
            && owningUserId >= 0
            ? { owningUserId }
            : {}),
          ...(this.options.paths.platform === "macos"
            && this.options.macosUserName
            ? { owningUserLabel: this.options.macosUserName }
            : {}),
          identityPath: this.identityPath(role),
          platformCryptoRoot: this.platformCryptoRoot(role),
          serviceStatePath: this.serviceStatePath(role),
          installRoot: this.releaseRoot(entrypoint.installScope),
        };
      },
    });
  }

  private async installedRecords(): Promise<Map<"user" | "machine", DeviceInstallationRecord>> {
    const installed = new Map<"user" | "machine", DeviceInstallationRecord>();
    for (const scope of readableInstallationRecordScopes(
      this.options.paths,
      this.options.machineScopeOnly,
    )) {
      try {
        installed.set(
          scope,
          await readInstallationRecord(installationRecordPath(this.options.paths, scope)),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return installed;
  }

  private async ensureRoleDataRoot(role: DeviceRole, journal: InstallerJournal): Promise<void> {
    const parent = role === "developer"
      ? this.options.paths.user.data
      : this.options.paths.machine.data;
    const root = assertPathContained(resolve(parent, role), parent);
    const owner = journal.installationOwnershipId ?? journal.operationId;
    await ensureFaultlineOwnedRoot(
      root,
      parent,
      role === "developer" ? "developer-data" : "intake-data",
      owner,
    );
    await ensureFaultlineOwnedRoot(
      this.platformCryptoRoot(role),
      root,
      "platform-crypto",
      owner,
    );
  }

  private async writeStatus(journal: InstallerJournal, activatedRole: DeviceRole): Promise<void> {
    const prior = await this.options.statusRepository.read();
    const activated = new Set(
      prior?.endpoints
        .filter((endpoint) => endpoint.lifecycleState === "active")
        .map((endpoint) => endpoint.role) ?? [],
    );
    activated.add(activatedRole);
    const roles = new Set<DeviceRole>([
      ...(prior?.endpoints.map((endpoint) => endpoint.role) ?? []),
      ...journal.authorizedRoles,
    ]);
    const status: LocalDeviceStatusProjection = {
      schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
      deviceId: journal.deviceId,
      hostname: journal.hostname,
      friendlyName: journal.friendlyName,
      platform: journal.platform,
      enrollmentState: journal.authorizedRoles.every((role) =>
        activated.has(role)) ? "active" : "setup",
      assuranceLevel: journal.assuranceLevel,
      assuranceProvider: journal.assuranceProvider,
      managerVersion: journal.installerVersion,
      updateState: "idle",
      endpoints: [...roles].map((role) => {
        const priorEndpoint = prior?.endpoints.find((endpoint) =>
          endpoint.role === role);
        if (!journal.authorizedRoles.includes(role) && priorEndpoint) {
          return priorEndpoint;
        }
        const endpoint = journal.endpoints[role];
        const active = activated.has(role);
        return {
          role,
          installed: true,
          lifecycleState: active ? "active" : "setup",
          healthState: endpoint?.healthy ? "healthy" : "unknown",
          readinessState: active ? "ready" : "not_ready",
          installedVersion: endpoint?.installedVersion,
          owningUserLabel: endpoint?.owningUserLabel,
          connectionState: active ? "connecting" : "offline",
          capabilitySummary: endpoint?.capabilities.map((capability) => ({
            id: capability.id,
            state: active ? "ready" as const : "not_configured" as const,
          })) ?? [],
        };
      }),
      brokerOrigin: journal.brokerUrl,
      brokerConnection: "connecting",
      updatedAt: new Date().toISOString(),
    };
    await this.options.statusRepository.write(status);
  }

  private ownershipPath(journal: InstallerJournal): string {
    const root = resolve(this.options.paths.user.data, "installer-ownership");
    return assertPathContained(resolve(root, `${journal.operationId}.json`), root);
  }

  private async recordOwnership(journal: InstallerJournal, path: string): Promise<void> {
    const record = await this.readOwnership(journal);
    if (!record.paths.includes(path)) record.paths.push(path);
    const target = this.ownershipPath(journal);
    await writeOwnershipRecord(
      target,
      record,
      this.options.machineScopeOnly === true,
    );
  }

  private async readOwnership(journal: InstallerJournal): Promise<OwnershipRecord> {
    try {
      const parsed = JSON.parse(await readFile(this.ownershipPath(journal), "utf8")) as OwnershipRecord;
      if (parsed.schemaVersion !== 1 || parsed.operationId !== journal.operationId
        || !Array.isArray(parsed.paths) || parsed.paths.some((path) => typeof path !== "string")) {
        throw new Error("Installer ownership record is invalid.");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: 1, operationId: journal.operationId, paths: [] };
      }
      throw error;
    }
  }

  private async removeOwned(
    components: DeviceReleaseComponent[],
    journal: InstallerJournal,
  ): Promise<void> {
    const ownership = await this.readOwnership(journal);
    for (const component of components) {
      const path = this.componentTarget(component);
      if (!ownership.paths.includes(path)) continue;
      const root = this.releaseRoot(component.installScope);
      assertPathContained(path, root);
      if (await sha256File(path).catch(() => undefined) === component.sha256) {
        await unlink(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      ownership.paths = ownership.paths.filter((owned) => owned !== path);
    }
    const target = this.ownershipPath(journal);
    await writeOwnershipRecord(
      target,
      ownership,
      this.options.machineScopeOnly === true,
    );
  }

  private async removeOwnedManifests(journal: InstallerJournal): Promise<void> {
    for (const scope of this.relevantScopes(journal)) {
      await this.removeOwnedManifestScope(scope, journal);
    }
  }

  private async removeOwnedManifestScope(
    scope: "user" | "machine",
    journal: InstallerJournal,
  ): Promise<void> {
    const ownership = await this.readOwnership(journal);
    const root = this.releaseRoot(scope);
    const path = assertPathContained(resolve(root, "manifest.json"), root);
    if (!ownership.paths.includes(path)) return;
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    ownership.paths = ownership.paths.filter((owned) => owned !== path);
    const target = this.ownershipPath(journal);
    await writeOwnershipRecord(
      target,
      ownership,
      this.options.machineScopeOnly === true,
    );
  }
}

async function writeOwnershipRecord(
  target: string,
  value: OwnershipRecord,
  requireExisting: boolean,
): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const existing = await existingOwner(target);
  if (requireExisting && !existing) {
    throw new Error(
      "Machine setup requires the owning-user installation record.",
    );
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (existing && process.platform !== "win32") {
    await chown(temporary, existing.userId, existing.groupId);
  }
  await rename(temporary, target);
}

async function existingOwner(
  path: string,
): Promise<{ userId: number; groupId: number } | undefined> {
  try {
    const existing = await lstat(path);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error("Installer ownership target is not a regular file.");
    }
    return { userId: existing.uid, groupId: existing.gid };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
