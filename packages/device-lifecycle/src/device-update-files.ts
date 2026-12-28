import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  DeviceReleaseComponent,
  DeviceRole,
} from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import {
  ensureFaultlineOwnedRoot,
  removeFaultlineOwnedRoot,
  verifyFaultlineOwnedRoot,
} from "./owned-paths.js";
import {
  sha256File,
  type VerifiedDeviceRelease,
} from "./release-verifier.js";
import type {
  DeviceInstallationRecord,
} from "./installation-record.js";
import type {
  EndpointServiceDefinition,
} from "./service-controller.js";
import { installLinuxCommandLink } from "./linux-cli.js";

export interface InstalledDeviceRelease {
  componentHealth: Record<string, "unknown" | "healthy" | "unhealthy">;
  definitions: EndpointServiceDefinition[];
  nodePaths: Partial<Record<DeviceRole, string>>;
  lifecycleExecutable: string;
  managerExecutable: string;
  managerNodePath: string;
  endpointInstallRoots: Partial<Record<DeviceRole, string>>;
}

export interface InstallVerifiedDeviceReleaseOptions {
  roles?: readonly DeviceRole[];
  repairConflicts?: boolean;
}

export async function installVerifiedDeviceRelease(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  options: InstallVerifiedDeviceReleaseOptions = {},
): Promise<InstalledDeviceRelease> {
  const installedRoles = record.endpoints.map((endpoint) => endpoint.role);
  const roles = options.roles
    ? [...new Set(options.roles)]
    : installedRoles;
  if (!roles.length || roles.some((role) => !installedRoles.includes(role))) {
    throw new Error("Device release installation selected an uninstalled role.");
  }
  const components = selectedComponents(release.manifest.components, roles);
  const health: Record<string, "unknown"> = {};
  for (const component of components) {
    await installComponent(
      record,
      release,
      component,
      options.repairConflicts ?? false,
    );
    health[component.name] = "unknown";
  }
  for (const scope of relevantScopes(roles)) {
    await installManifest(
      record,
      release,
      scope,
      options.repairConflicts ?? false,
    );
  }
  const linuxLauncher = release.manifest.components.find(
    (component) => component.name === "linux-cli-launcher",
  );
  if (record.paths.platform === "linux" && linuxLauncher) {
    await installLinuxCommandLink(
      record.paths,
      targetForName(record, release, linuxLauncher.name),
    );
  }
  const nodePaths: Partial<Record<DeviceRole, string>> = {};
  if (roles.includes("developer")) {
    nodePaths.developer = targetForName(record, release, "node-runtime-user");
  }
  if (roles.includes("intake")) {
    nodePaths.intake = targetForName(record, release, "node-runtime-machine");
  }
  const definitions = roles.map((role) => serviceDefinition(record, release, role));
  const lifecycleName = roles.includes("intake")
    ? "lifecycle-runner-machine"
    : "lifecycle-runner-user";
  return {
    componentHealth: health,
    definitions,
    nodePaths,
    lifecycleExecutable: targetForName(record, release, lifecycleName),
    managerExecutable: targetForName(record, release, "local-manager"),
    managerNodePath: targetForName(record, release, "node-runtime-user"),
    endpointInstallRoots: Object.fromEntries(definitions.map((definition) => [
      definition.role,
      definition.installRoot,
    ])),
  };
}

export async function pruneInstalledDeviceReleases(
  record: DeviceInstallationRecord,
  retainedVersions: readonly string[],
): Promise<number> {
  const retained = new Set(retainedVersions);
  const installRoots = new Set([
    record.paths.user.developerInstall,
    ...(record.endpoints.some((endpoint) => endpoint.role === "intake")
      ? [record.paths.machine.install]
      : []),
  ]);
  let removed = 0;
  for (const installRoot of installRoots) {
    const releasesRoot = resolve(installRoot, "releases");
    const entries = await readdir(releasesRoot, { withFileTypes: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
    for (const entry of entries) {
      if (!entry.isDirectory()
        || entry.isSymbolicLink()
        || retained.has(entry.name)) continue;
      const release = assertPathContained(
        resolve(releasesRoot, entry.name),
        releasesRoot,
      );
      if (await removeFaultlineOwnedRoot(
        release,
        releasesRoot,
        "release",
        record.deviceId,
      ).catch(() => false)) removed += 1;
    }
  }
  return removed;
}

export function installedNodePaths(
  record: DeviceInstallationRecord,
): Partial<Record<DeviceRole, string>> {
  const filename = record.paths.platform === "windows" ? "node.exe" : "node";
  return Object.fromEntries(record.endpoints.map((endpoint) => [
    endpoint.role,
    assertPathContained(
      resolve(endpoint.installRoot, "runtime", endpoint.role === "developer" ? "user" : "machine", filename),
      endpoint.installRoot,
    ),
  ]));
}

export function installedLifecycleRuntime(
  record: DeviceInstallationRecord,
): string {
  const nodePaths = installedNodePaths(record);
  for (const endpoint of record.endpoints) {
    try {
      assertPathContained(record.lifecycleExecutable, endpoint.installRoot);
      const selected = nodePaths[endpoint.role];
      if (selected) return selected;
    } catch {
      // Try the other installed release scope.
    }
  }
  throw new Error(
    "Installed lifecycle executable is outside every installed release root.",
  );
}

export function installedServiceDefinitions(
  record: DeviceInstallationRecord,
): EndpointServiceDefinition[] {
  return record.endpoints.map((endpoint) => {
    const role = endpoint.role;
    const entrypoint = role === "developer" ? "developer-agent.js" : "intake-agent.js";
    const supervisor = role === "developer"
      ? "developer-supervisor.js"
      : "intake-supervisor.js";
    return {
      role,
      entrypoint: assertPathContained(
        resolve(endpoint.installRoot, "bin", entrypoint),
        endpoint.installRoot,
      ),
      supervisorEntrypoint: assertPathContained(
        resolve(endpoint.installRoot, "bin", supervisor),
        endpoint.installRoot,
      ),
      serviceWrapperPath: role === "intake" && record.paths.platform === "windows"
        ? assertPathContained(
            resolve(endpoint.installRoot, "bin", "machine", "FaultlineIntake.exe"),
            endpoint.installRoot,
          )
        : undefined,
      installRoot: endpoint.installRoot,
      identityPath: endpoint.identityPath,
      platformCryptoRoot: endpoint.platformCryptoRoot,
      installationRecordPath: role === "developer"
        ? resolve(record.paths.user.config, "installation.json")
        : resolve(record.paths.machine.config, "installation.json"),
      brokerOrigin: record.brokerOrigin,
      version: record.releaseVersion,
      setupOnly: false,
    };
  });
}

function selectedComponents(
  components: DeviceReleaseComponent[],
  roles: DeviceRole[],
): DeviceReleaseComponent[] {
  return components.filter((component) => {
    if (component.roles.some((role) => roles.includes(role))) return true;
    if (component.roles.length) return false;
    return component.installScope === "user" || roles.includes("intake");
  });
}

function relevantScopes(roles: DeviceRole[]): Array<"user" | "machine"> {
  return roles.includes("intake") ? ["user", "machine"] : ["user"];
}

async function installComponent(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  component: DeviceReleaseComponent,
  repairConflicts: boolean,
): Promise<void> {
  const source = release.componentPaths.get(component.name);
  if (!source) throw new Error(`Verified component ${component.name} is unavailable.`);
  const root = releaseRoot(record, release.manifest.version, component.installScope);
  const parent = resolve(root, "..");
  await ensureRepairableReleaseRoot(
    root,
    parent,
    record.deviceId,
    component.installScope === "user",
  );
  const target = assertPathContained(resolve(root, component.relativePath), root);
  const existing = await lstat(target).catch(() => undefined);
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error(`Installed component ${component.name} conflicts with the signed release.`);
    }
    if (existing.size === component.size
      && await sha256File(target) === component.sha256) {
      await ensureDeveloperReleaseTraversal(root, target, component.installScope);
      if (repairConflicts && process.platform !== "win32") {
        await chmod(target, component.executable ? 0o755 : 0o644);
      }
      return;
    }
    if (!repairConflicts) {
      throw new Error(`Installed component ${component.name} conflicts with the signed release.`);
    }
  }
  await atomicInstallSource(
    source,
    target,
    component.executable ? 0o755 : 0o644,
    Boolean(existing),
  );
  await ensureDeveloperReleaseTraversal(root, target, component.installScope);
}

async function installManifest(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  scope: "user" | "machine",
  repairConflicts: boolean,
): Promise<void> {
  const root = releaseRoot(record, release.manifest.version, scope);
  const parent = resolve(root, "..");
  await ensureRepairableReleaseRoot(
    root,
    parent,
    record.deviceId,
    scope === "user",
  );
  const target = assertPathContained(resolve(root, "manifest.json"), root);
  const content = `${JSON.stringify(release.manifest, null, 2)}\n`;
  const existing = await lstat(target).catch(() => undefined);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error("Installed Device manifest conflicts with the signed release.");
  }
  const prior = existing
    ? await readFile(target, "utf8")
    : undefined;
  if (prior === content) {
    if (repairConflicts && process.platform !== "win32") {
      await chmod(target, 0o600);
    }
    return;
  }
  if (prior !== undefined && !repairConflicts) {
    throw new Error("Installed Device manifest conflicts with the signed release.");
  }
  await atomicInstallContent(content, target, Boolean(existing));
}

async function atomicInstallSource(
  source: string,
  target: string,
  mode: number,
  replacing: boolean,
): Promise<void> {
  await mkdir(resolve(target, ".."), { recursive: true });
  const temporary = `${target}.${randomUUID()}.repair`;
  await copyFile(source, temporary, constants.COPYFILE_EXCL);
  if (process.platform !== "win32") await chmod(temporary, mode);
  await swapRepairFile(temporary, target, replacing);
}

async function ensureRepairableReleaseRoot(
  root: string,
  parent: string,
  deviceId: string,
  developerReadable: boolean,
): Promise<void> {
  await mkdir(parent, { recursive: true });
  const existing = await lstat(root).catch(() => undefined);
  if (!existing) {
    await ensureFaultlineOwnedRoot(
      root,
      parent,
      "release",
      deviceId,
    );
    await ensureDeveloperReleaseRoots(parent, root, developerReadable);
    return;
  }
  if (
    !existing.isDirectory()
    || existing.isSymbolicLink()
    || !await verifyFaultlineOwnedRoot(root, parent, "release")
  ) {
    throw new Error(
      "Installed release root is not an exact Faultline-owned release.",
    );
  }
  await ensureDeveloperReleaseRoots(parent, root, developerReadable);
}

async function ensureDeveloperReleaseRoots(
  parent: string,
  root: string,
  enabled: boolean,
): Promise<void> {
  if (!enabled || process.platform === "win32") return;
  await chmod(parent, 0o755);
  await chmod(root, 0o755);
}

async function ensureDeveloperReleaseTraversal(
  root: string,
  target: string,
  scope: "user" | "machine",
): Promise<void> {
  if (scope !== "user" || process.platform === "win32") return;
  let directory = dirname(target);
  while (directory !== root) {
    assertPathContained(directory, root);
    await chmod(directory, 0o755);
    directory = dirname(directory);
  }
  await chmod(root, 0o755);
}

async function atomicInstallContent(
  content: string,
  target: string,
  replacing: boolean,
): Promise<void> {
  await mkdir(resolve(target, ".."), { recursive: true });
  const temporary = `${target}.${randomUUID()}.repair`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await swapRepairFile(temporary, target, replacing);
}

async function swapRepairFile(
  temporary: string,
  target: string,
  replacing: boolean,
): Promise<void> {
  if (!replacing) {
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
  const backup = `${target}.${randomUUID()}.repair-backup`;
  let moved = false;
  try {
    await rename(target, backup);
    moved = true;
    await rename(temporary, target);
    await unlink(backup);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    if (moved) await rename(backup, target).catch(() => undefined);
    throw error;
  }
}

function serviceDefinition(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  role: DeviceRole,
): EndpointServiceDefinition {
  const endpoint = record.endpoints.find((candidate) => candidate.role === role);
  if (!endpoint) throw new Error(`Installed ${role} endpoint record is unavailable.`);
  const entrypointName = role === "developer" ? "developer-agent" : "intake-agent";
  const supervisorName = role === "developer" ? "developer-supervisor" : "intake-supervisor";
  const entrypoint = componentByName(release, entrypointName);
  const wrapper = role === "intake" && record.paths.platform === "windows"
    ? componentByName(release, "intake-service-wrapper")
    : undefined;
  return {
    role,
    entrypoint: target(record, release, entrypoint),
    supervisorEntrypoint: target(record, release, componentByName(release, supervisorName)),
    serviceWrapperPath: wrapper ? target(record, release, wrapper) : undefined,
    installRoot: releaseRoot(record, release.manifest.version, entrypoint.installScope),
    identityPath: endpoint.identityPath,
    platformCryptoRoot: endpoint.platformCryptoRoot,
    installationRecordPath: role === "developer"
      ? resolve(record.paths.user.config, "installation.json")
      : resolve(record.paths.machine.config, "installation.json"),
    brokerOrigin: record.brokerOrigin,
    version: release.manifest.version,
    setupOnly: false,
  };
}

function targetForName(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  name: string,
): string {
  return target(record, release, componentByName(release, name));
}

function target(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  component: DeviceReleaseComponent,
): string {
  const root = releaseRoot(record, release.manifest.version, component.installScope);
  return assertPathContained(resolve(root, component.relativePath), root);
}

function componentByName(
  release: VerifiedDeviceRelease,
  name: string,
): DeviceReleaseComponent {
  const component = release.manifest.components.find((candidate) => candidate.name === name);
  if (!component) throw new Error(`Verified Device release is missing ${name}.`);
  return component;
}

function releaseRoot(
  record: DeviceInstallationRecord,
  version: string,
  scope: "user" | "machine",
): string {
  const base = scope === "user"
    ? record.paths.user.developerInstall
    : record.paths.machine.install;
  const versions = resolve(base, "releases");
  return assertPathContained(resolve(versions, version), versions);
}
