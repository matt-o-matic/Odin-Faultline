import { randomBytes, randomUUID } from "node:crypto";
import {
  chown,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { userInfo } from "node:os";
import {
  AgentCapabilitySchema,
  CONTRACT_VERSION,
  type DeviceRole,
} from "@faultline/contracts";
import type {
  InstallerJournal,
  InstallerRoleHealth,
} from "@faultline/installer-core";
import { assertPathContained } from "@faultline/platform-paths";
import type {
  DeviceServiceController,
  EndpointServiceDefinition,
} from "./service-controller.js";

export interface ManagedServiceEnvironment {
  FAULTLINE_AGENT_TYPE: "developer" | "monitor";
  FAULTLINE_AGENT_TRANSPORT: "fabric";
  FAULTLINE_BROKER_URL: string;
  FAULTLINE_AGENT_INSTALL_ROOT: string;
  FAULTLINE_AGENT_ENTRYPOINT: string;
  FAULTLINE_AGENT_IDENTITY_FILE: string;
  FAULTLINE_PLATFORM_CRYPTO_ROOT: string;
  FAULTLINE_INSTALLATION_RECORD: string;
  FAULTLINE_PROJECT_ROOT: string;
  FAULTLINE_SETUP_ONLY: "true" | "false";
  FAULTLINE_AGENT_VERSION: string;
  FAULTLINE_AGENT_HEALTH_URL: string;
  FAULTLINE_AZURE_CREDENTIALS_FILE?: string;
  FAULTLINE_DEVELOPER_PORT?: string;
  FAULTLINE_MONITOR_PORT?: string;
  FAULTLINE_INTAKE_PORT?: string;
}

export interface ServicePlatformAdapter {
  startsServiceOnInstall?(definition: EndpointServiceDefinition): boolean;
  install(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void>;
  installed(definition: EndpointServiceDefinition): Promise<boolean>;
  restart(definition: EndpointServiceDefinition): Promise<void>;
  stop(definition: EndpointServiceDefinition): Promise<void>;
  remove(definition: EndpointServiceDefinition): Promise<void>;
}

interface ServiceState {
  schemaVersion: 1;
  definitions: Partial<Record<DeviceRole, EndpointServiceDefinition>>;
}

export interface ManagedServiceControllerOptions {
  statePath?: string;
  statePaths?: Partial<Record<DeviceRole, string>>;
  nodePath?: string;
  nodePaths?: Partial<Record<DeviceRole, string>>;
  stateOwnerIds?: Partial<Record<DeviceRole, number>>;
  adapter: ServicePlatformAdapter;
  fetch?: typeof fetch;
  healthTimeoutMs?: number;
}

export class ManagedServiceController implements DeviceServiceController {
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: ManagedServiceControllerOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async install(definition: EndpointServiceDefinition): Promise<void> {
    await ensureInternalToken(
      this.projectRoot(definition),
      this.options.stateOwnerIds?.[definition.role],
    );
    await this.ensureIdentityOwner(definition);
    await this.options.adapter.install(
      definition,
      serviceEnvironment(definition),
      this.nodePath(definition.role),
    );
    await this.updateState((state) => {
      state.definitions[definition.role] = definition;
    }, definition.role);
  }

  async installed(
    role: DeviceRole,
    expected?: EndpointServiceDefinition,
  ): Promise<boolean> {
    const definition = await this.definition(role);
    if (!definition || (expected && !sameServiceDefinition(definition, expected))) {
      return false;
    }
    return this.options.adapter.installed(definition);
  }

  async definition(role: DeviceRole): Promise<EndpointServiceDefinition | undefined> {
    return (await this.readState(role)).definitions[role];
  }

  async start(role: DeviceRole, setupOnly: boolean): Promise<void> {
    const definition = await this.requiredDefinition(role);
    const next = { ...definition, setupOnly };
    await this.ensureIdentityOwner(next);
    await this.options.adapter.install(
      next,
      serviceEnvironment(next),
      this.nodePath(role),
    );
    if (!this.options.adapter.startsServiceOnInstall?.(next)) {
      await this.options.adapter.restart(next);
    }
    await this.updateState((state) => {
      state.definitions[role] = next;
    }, role);
  }

  async health(role: DeviceRole, _journal: InstallerJournal): Promise<InstallerRoleHealth> {
    const definition = await this.requiredDefinition(role);
    const token = await readFile(this.internalTokenPath(definition), "utf8")
      .then((value) => value.trim());
    const deadline = Date.now() + (this.options.healthTimeoutMs ?? 60_000);
    let lastFailure = `${role} endpoint did not answer its health probe.`;
    while (Date.now() < deadline) {
      try {
        const response = await this.fetcher(healthUrl(role), {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(Math.min(2_000, Math.max(1, deadline - Date.now()))),
        });
        if (!response.ok) {
          lastFailure = `${role} health returned HTTP ${response.status}.`;
        } else {
          const body = await response.json() as {
            service?: unknown;
            status?: unknown;
            version?: unknown;
            capabilities?: unknown;
            fabric?: {
              enabled?: unknown;
              setupOnly?: unknown;
              agent?: { id?: unknown };
              failure?: unknown;
            };
            desiredState?: {
              revisionId?: unknown;
              authoredBy?: unknown;
            };
            appliedRevisionId?: unknown;
          };
          const expectedService = role === "developer" ? "developer-agent" : "monitor-agent";
          if (body.service === expectedService
            && [
              "setup-only",
              "online",
              "attention",
              "degraded",
              "waiting-configuration",
            ].includes(String(body.status))
            && (typeof body.version !== "string" || body.version === definition.version)) {
            const capabilities = Array.isArray(body.capabilities)
              ? body.capabilities.map((capability) => AgentCapabilitySchema.parse(capability))
              : [];
            const endpointId = typeof body.fabric?.agent?.id === "string"
              ? body.fabric.agent.id
              : undefined;
            const fabricEnabled = body.fabric?.enabled === true;
            const fabricFailure = typeof body.fabric?.failure === "string"
              ? body.fabric.failure
              : undefined;
            const appliedRevisionId =
              typeof body.desiredState?.revisionId === "string"
                ? body.desiredState.revisionId
                : typeof body.appliedRevisionId === "string"
                  ? body.appliedRevisionId
                  : undefined;
            return {
              healthy: true,
              installedVersion: typeof body.version === "string" ? body.version : definition.version,
              owningUserLabel: role === "developer" ? userInfo().username : undefined,
              capabilities,
              supportedContractVersions: [CONTRACT_VERSION],
              detail: `${expectedService} reported ${String(body.status)}.${fabricFailure ? ` ${fabricFailure}` : ""}`,
              ...(endpointId ? { endpointId } : {}),
              ...(fabricEnabled
                ? {
                    brokerConnected: body.fabric?.setupOnly === false
                      && Boolean(endpointId)
                      && !body.fabric.failure,
                  }
                : {}),
              ...(fabricFailure && /revoked|awaiting activation/i.test(fabricFailure)
                ? { brokerIdentityRejected: true }
                : {}),
              ...(appliedRevisionId ? { appliedRevisionId } : {}),
              ...(typeof body.desiredState?.authoredBy === "string"
                ? {
                    appliedRevisionAuthor:
                      body.desiredState.authoredBy,
                  }
                : {}),
            };
          }
          lastFailure = `${role} health response does not identify the expected endpoint.`;
        }
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : lastFailure;
      }
      await delay(250);
    }
    throw new Error(
      `${role} endpoint did not become healthy within the lifecycle health window: ${lastFailure}`,
    );
  }

  activate(role: DeviceRole): Promise<void> {
    return this.start(role, false);
  }

  async stop(role: DeviceRole): Promise<void> {
    const definition = await this.definition(role);
    if (definition) await this.options.adapter.stop(definition);
  }

  async remove(role: DeviceRole): Promise<void> {
    const definition = await this.definition(role);
    if (!definition) return;
    await this.options.adapter.remove(definition);
    await this.updateState((state) => {
      delete state.definitions[role];
    }, role);
  }

  private async requiredDefinition(role: DeviceRole): Promise<EndpointServiceDefinition> {
    const definition = await this.definition(role);
    if (!definition) throw new Error(`${role} service definition is not installed.`);
    return definition;
  }

  private projectRoot(definition: EndpointServiceDefinition): string {
    return resolve(dirname(definition.identityPath));
  }

  private internalTokenPath(definition: EndpointServiceDefinition): string {
    const root = this.projectRoot(definition);
    return assertPathContained(resolve(root, "data", "internal-token"), root);
  }

  private statePath(role: DeviceRole): string {
    const configured = this.options.statePaths?.[role] ?? this.options.statePath;
    if (!configured) throw new Error(`A ${role} service-state path is required.`);
    return resolve(configured);
  }

  private nodePath(role: DeviceRole): string {
    const configured = this.options.nodePaths?.[role] ?? this.options.nodePath;
    if (!configured) throw new Error(`A ${role} Node runtime path is required.`);
    return resolve(configured);
  }

  private async ensureIdentityOwner(
    definition: EndpointServiceDefinition,
  ): Promise<void> {
    const ownerId = this.options.stateOwnerIds?.[definition.role];
    if (ownerId === undefined) return;
    await chown(definition.identityPath, ownerId, -1).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
  }

  private async readState(role: DeviceRole): Promise<ServiceState> {
    try {
      const state = JSON.parse(await readFile(this.statePath(role), "utf8")) as ServiceState;
      if (state.schemaVersion !== 1 || !state.definitions) throw new Error("Invalid service state.");
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: 1, definitions: {} };
      }
      throw error;
    }
  }

  private async updateState(
    operation: (state: ServiceState) => void,
    role: DeviceRole,
  ): Promise<void> {
    const path = this.statePath(role);
    const state = await this.readState(role);
    operation(state);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const ownerId = this.options.stateOwnerIds?.[role];
    if (ownerId !== undefined) await chown(temporary, ownerId, -1);
    await rename(temporary, path);
  }
}

export function serviceEnvironment(
  definition: EndpointServiceDefinition,
): ManagedServiceEnvironment {
  const role = definition.role;
  const port = role === "developer" ? 9683 : 9682;
  return {
    FAULTLINE_AGENT_TYPE: role === "developer" ? "developer" : "monitor",
    FAULTLINE_AGENT_TRANSPORT: "fabric",
    FAULTLINE_BROKER_URL: definition.brokerOrigin,
    FAULTLINE_AGENT_INSTALL_ROOT: definition.installRoot,
    FAULTLINE_AGENT_ENTRYPOINT: definition.entrypoint,
    FAULTLINE_AGENT_IDENTITY_FILE: definition.identityPath,
    FAULTLINE_PLATFORM_CRYPTO_ROOT: definition.platformCryptoRoot,
    FAULTLINE_INSTALLATION_RECORD: definition.installationRecordPath,
    FAULTLINE_PROJECT_ROOT: resolve(dirname(definition.identityPath)),
    FAULTLINE_SETUP_ONLY: definition.setupOnly ? "true" : "false",
    FAULTLINE_AGENT_VERSION: definition.version,
    FAULTLINE_AGENT_HEALTH_URL: healthUrl(role),
    ...(role === "developer"
      ? { FAULTLINE_DEVELOPER_PORT: String(port) }
      : {
          FAULTLINE_INTAKE_PORT: String(port),
          FAULTLINE_MONITOR_PORT: String(port),
          FAULTLINE_AZURE_CREDENTIALS_FILE: resolve(
            dirname(definition.identityPath),
            "azure-credentials.json",
          ),
        }),
  };
}

function sameServiceDefinition(
  installed: EndpointServiceDefinition,
  expected: EndpointServiceDefinition,
): boolean {
  return installed.role === expected.role
    && installed.entrypoint === expected.entrypoint
    && installed.supervisorEntrypoint === expected.supervisorEntrypoint
    && installed.serviceWrapperPath === expected.serviceWrapperPath
    && installed.installRoot === expected.installRoot
    && installed.identityPath === expected.identityPath
    && installed.platformCryptoRoot === expected.platformCryptoRoot
    && installed.installationRecordPath === expected.installationRecordPath
    && installed.brokerOrigin === expected.brokerOrigin
    && installed.version === expected.version
    && installed.setupOnly === expected.setupOnly;
}

export function healthUrl(role: DeviceRole): string {
  return `http://127.0.0.1:${role === "developer" ? 9683 : 9682}/health`;
}

async function ensureInternalToken(
  projectRoot: string,
  ownerId?: number,
): Promise<void> {
  const dataRoot = assertPathContained(resolve(projectRoot, "data"), projectRoot);
  const path = assertPathContained(resolve(dataRoot, "internal-token"), dataRoot);
  try {
    if ((await readFile(path, "utf8")).trim()) {
      if (ownerId !== undefined) await chown(path, ownerId, -1);
      return;
    }
  } catch {
    // Create a new endpoint-local control credential below.
  }
  await mkdir(dataRoot, { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${randomBytes(32).toString("base64url")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (ownerId !== undefined) await chown(temporary, ownerId, -1);
  await rename(temporary, path);
}

export async function removeServiceState(path: string): Promise<void> {
  await unlink(resolve(path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
