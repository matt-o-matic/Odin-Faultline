import { randomUUID } from "node:crypto";
import { activityPage, retainFileRunActivity, type RunActivityRequest, type RunActivityRecord } from "./run-activity-history.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { replaceFileAtomically } from "./atomic-file.js";
import { listFileArtifactsPage } from "./state-backend-artifact-page.js";
import type {
  ArtifactPage,
  ArtifactPageRequest,
} from "./state-backend-artifacts.js";
import type { PersistedSessionHeartbeat } from "./state-backend-agent-sessions.js";
import {
  filterTenantDocument,
  mergeTenantDocument,
  projectDocumentCollections,
} from "./state-backend-tenant-document.js";
import type {
  StateBackend,
  StateReadScope,
  StateTransactionScope,
} from "./state-backend-types.js";

export class FileStateBackend implements StateBackend {
  async listRunActivity(input: RunActivityRequest) {
    const document = JSON.parse(await readFile(this.path, "utf8")) as Record<string, unknown>;
    if (!records(document.jobs).some((job) => job.organizationId === input.organizationId && job.id === input.jobId)) return undefined;
    return activityPage((document.runActivityHistory ?? []) as RunActivityRecord[], input);
  }
  readonly path: string;
  private heartbeatChain: Promise<unknown> = Promise.resolve();
  private persistenceChain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = resolve(path);
  }

  async initialize(initialDocument: unknown): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    try {
      await readFile(this.path, "utf8");
    } catch {
      await this.write(initialDocument);
    }
  }

  async read(scope?: StateReadScope): Promise<unknown> {
    const document = JSON.parse(await readFile(this.path, "utf8")) as unknown;
    if (scope?.organizationId) {
      return filterTenantDocument(
        document,
        scope.organizationId,
        scope.collections,
      );
    }
    return scope?.collections
      ? projectDocumentCollections(document, scope.collections)
      : document;
  }

  async listArtifactsPage(input: ArtifactPageRequest): Promise<ArtifactPage> {
    return listFileArtifactsPage(this.path, input);
  }

  async listOrganizationIds(): Promise<string[]> {
    const document = JSON.parse(await readFile(this.path, "utf8")) as Record<
      string,
      unknown
    >;
    const organizations = new Set<string>();
    for (const value of Object.values(document)) {
      for (const item of records(value)) {
        if (typeof item.organizationId === "string") {
          organizations.add(item.organizationId);
        }
      }
    }
    return [...organizations].sort();
  }

  async listDeveloperDispatchOrganizationIds(): Promise<string[]> {
    const document = JSON.parse(await readFile(this.path, "utf8")) as Record<
      string,
      unknown
    >;
    return [...new Set(records(document.agents)
      .filter((agent) =>
        agent.type === "developer"
        && agent.status === "active")
      .flatMap((agent) => typeof agent.organizationId === "string"
        ? [agent.organizationId]
        : []))].sort();
  }

  async listArtifactDeletionOrganizationIds(now: string): Promise<string[]> {
    const document = JSON.parse(await readFile(this.path, "utf8")) as Record<
      string,
      unknown
    >;
    return [...new Set(records(document.artifactDeletionJobs)
      .filter((job) => job.objectKey && (
        job.state === "queued"
        || (job.state === "retry_wait"
          && (!job.nextAttemptAt || String(job.nextAttemptAt) <= now))
        || (job.state === "leased"
          && (!job.leaseExpiresAt || String(job.leaseExpiresAt) <= now))
      ))
      .flatMap((job) => typeof job.organizationId === "string"
        ? [job.organizationId]
        : []))].sort();
  }

  async heartbeatAgentSession(input: PersistedSessionHeartbeat) {
    const pending = this.heartbeatChain.then(async () => {
      const document = JSON.parse(await readFile(this.path, "utf8")) as Record<
        string,
        unknown
      >;
      const sessions = records(document.agentSessions);
      const agents = records(document.agents);
      const commands = records(document.commands);
      const endpoints = records(document.deviceEndpoints);
      const session = sessions.find((candidate) =>
        candidate.organizationId === input.organizationId
        && candidate.sessionId === input.sessionId
        && candidate.agentId === input.agentId
        && candidate.state === "active");
      const agent = agents.find((candidate) =>
        candidate.organizationId === input.organizationId
        && candidate.id === input.agentId
        && candidate.status === "active");
      if (!session || !agent) return undefined;
      session.lastHeartbeatAt = input.observedAt;
      agent.lastHeartbeatAt = input.observedAt;
      const endpoint = endpoints.find((candidate) =>
        candidate.organizationId === input.organizationId
        && candidate.endpointId === input.endpointId);
      if (endpoint) endpoint.lastSeenAt = input.observedAt;
      const activeIds = new Set(input.activeCommandIds);
      const renewedCommandIds: string[] = [];
      for (const command of commands) {
        const envelope = command.envelope as Record<string, unknown> | undefined;
        if (
          command.organizationId !== input.organizationId
          || command.leasedBy !== input.agentId
          || !activeIds.has(String(envelope?.commandId ?? ""))
          || !["leased", "acknowledged", "running"].includes(
            String(command.state),
          )
        ) continue;
        command.leaseExpiresAt = input.leaseExpiresAt;
        renewedCommandIds.push(String(envelope?.commandId));
      }
      await this.write(
        filterTenantDocument(document, input.organizationId, [
          "agentSessions",
          "agents",
          "commands",
          "deviceEndpoints",
        ]),
        {
          organizationId: input.organizationId,
          collections: [
            "agentSessions",
            "agents",
            "commands",
            "deviceEndpoints",
          ],
        },
      );
      return { session, renewedCommandIds };
    });
    this.heartbeatChain = pending.catch(() => undefined);
    return pending;
  }

  async write(document: unknown, scope?: StateTransactionScope): Promise<void> {
    const pending = this.persistenceChain.then(async () => {
      let previous: Record<string, unknown> | undefined;
      try { previous = JSON.parse(await readFile(this.path, "utf8")) as Record<string, unknown>; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const persisted = scope?.organizationId
        ? mergeTenantDocument(
            previous,
            document,
            scope.organizationId,
            scope.collections,
          )
        : document;
      retainFileRunActivity(previous?.runActivityHistory, persisted as Record<string, unknown>, Number(previous?.runActivityRevision ?? 0));
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(
        temporary,
        `${JSON.stringify(persisted, null, 2)}\n`,
        "utf8",
      );
      await replaceFileAtomically(temporary, this.path);
    });
    this.persistenceChain = pending.catch(() => undefined);
    return pending;
  }
}

function records(input: unknown): Array<Record<string, unknown>> {
  return Array.isArray(input)
    ? input.filter((value): value is Record<string, unknown> =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value))
    : [];
}
