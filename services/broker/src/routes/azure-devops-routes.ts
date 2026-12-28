import {
  incidentRepositorySlug,
  AzureDevOpsFilterSchema,
  AzureDevOpsIngestionConfigurationSchema,
  IncidentSchema,
  ProviderObjectReferenceSchema,
  type AzureDevOpsAccount,
  type AzureDevOpsWorkItemSnapshot,
} from "@faultline/contracts";
import { ConfigurationRevisionConflictError } from "../store-configuration.js";
import { AzureDevOpsClient } from "../azure-devops/client.js";
import { matchesAzureDevOpsFilter } from "../azure-devops/filters.js";
import type { BrokerRouteContext } from "./route-context.js";

export function registerAzureDevOpsRoutes(context: BrokerRouteContext): void {
  const {
    app,
    store,
    requirePortalPermission,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
    authenticatedDeveloper,
    safeError,
    broadcast,
  } = context;

  app.get(
    "/api/azure-devops",
    { preHandler: requirePortalPermission("configuration:manage") },
    async (request) => store.listAzureDevOpsConfiguration(portalOrganization(request)),
  );

  app.put(
    "/api/azure-devops/configuration",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      const parsed = AzureDevOpsIngestionConfigurationSchema.safeParse(body.azureDevOpsIngestion);
      if (!parsed.success || typeof body.expectedRevisionId !== "string") {
        return reply.code(400).send({
          error: "Valid Azure DevOps configuration and expected revision are required.",
          issues: parsed.success ? [] : parsed.error.issues,
        });
      }
      try {
        const organizationId = portalOrganization(request);
        const current = await store.getRepositoryDesiredState(organizationId);
        const now = new Date().toISOString();
        const retained = current.configuration.providerRegistrations.filter((registration) =>
          registration.adapterId !== "azure-devops");
        const registrations = parsed.data.accounts.map((account) => {
          const existing = current.configuration.providerRegistrations.find((registration) =>
            registration.id === account.providerRegistrationId);
          return {
            id: account.providerRegistrationId,
            organizationId,
            adapterId: "azure-devops" as const,
            label: account.label,
            baseUrl: "https://dev.azure.com",
            organizationOrProject: account.organization,
            enabled: account.enabled,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
        });
        const desired = await store.publishRepositoryConfiguration({
          expectedRevisionId: body.expectedRevisionId,
          auditReason: typeof body.auditReason === "string"
            ? body.auditReason
            : "Azure DevOps ingestion configuration updated",
          configuration: {
            ...current.configuration,
            providerRegistrations: [...retained, ...registrations],
            azureDevOpsIngestion: parsed.data,
          },
        }, portalAuthor(request), organizationId);
        broadcast("configuration.updated", { revisionId: desired.revisionId }, organizationId);
        return desired;
      } catch (error) {
        if (error instanceof ConfigurationRevisionConflictError) {
          return reply.code(409).send({
            error: error.message,
            currentRevisionId: error.currentRevisionId,
          });
        }
        return reply.code(400).send({
          error: safeError(error, "Azure DevOps configuration could not be saved"),
        });
      }
    },
  );

  app.post(
    "/api/azure-devops/credentials",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      if (
        typeof body.id !== "string"
        || typeof body.accountId !== "string"
        || typeof body.pat !== "string"
      ) return reply.code(400).send({ error: "Credential, account, and PAT are required." });
      try {
        return await store.saveAzureDevOpsCredential({
          id: body.id,
          accountId: body.accountId,
          pat: body.pat,
        }, portalOrganization(request), portalAuthor(request));
      } catch (error) {
        return reply.code(400).send({
          error: safeError(error, "Azure DevOps credential could not be saved"),
        });
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/azure-devops/credentials/:id",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      const result = await store.revokeAzureDevOpsCredential(
        portalOrganization(request), request.params.id, portalAuthor(request),
      );
      return result ?? reply.code(404).send({ error: "Credential not found." });
    },
  );

  app.post(
    "/api/azure-devops/connection-test",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      if (
        typeof body.organization !== "string"
        || typeof body.credentialId !== "string"
      ) return reply.code(400).send({ error: "Organization and credential are required." });
      try {
        const organizationId = portalOrganization(request);
        const pat = await store.getAzureDevOpsCredential(organizationId, body.credentialId);
        if (!pat) return reply.code(404).send({ error: "Credential not found." });
        const client = new AzureDevOpsClient({ organization: body.organization, pat });
        const detail = await client.probe();
        await store.markAzureDevOpsCredentialVerified(organizationId, body.credentialId);
        return { ok: true, detail, projects: await client.listProjects() };
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: safeError(error, "Azure DevOps connection failed"),
        });
      }
    },
  );

  app.post(
    "/api/azure-devops/metadata",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      const projects = Array.isArray(body.projects)
        ? [...new Set(body.projects.filter((project): project is string =>
          typeof project === "string" && project.trim().length > 0 && project.length <= 240))]
        : [];
      if (
        typeof body.organization !== "string"
        || typeof body.credentialId !== "string"
        || projects.length > 25
      ) return reply.code(400).send({ error: "Organization, credential, and valid projects are required." });
      try {
        const organizationId = portalOrganization(request);
        const pat = await store.getAzureDevOpsCredential(organizationId, body.credentialId);
        if (!pat) return reply.code(404).send({ error: "Credential not found." });
        const client = new AzureDevOpsClient({ organization: body.organization, pat });
        const [users, projectMetadata] = await Promise.all([
          body.includeUsers === true ? client.listUsers() : Promise.resolve([]),
          Promise.all(projects.map(async (project) => ({
            project,
            workItemTypes: await client.listWorkItemTypes(project),
          }))),
        ]);
        return { users, projects: projectMetadata };
      } catch (error) {
        return reply.code(400).send({
          error: safeError(error, "Azure DevOps metadata could not be loaded"),
        });
      }
    },
  );

  app.post(
    "/api/azure-devops/filters/test",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      const filter = AzureDevOpsFilterSchema.safeParse(body.filter);
      const workItem = workItemSample(body.workItem);
      if (!filter.success || !workItem) {
        return reply.code(400).send({ error: "A valid filter and work item sample are required." });
      }
      return { matched: matchesAzureDevOpsFilter(filter.data, workItem) };
    },
  );

  app.post("/api/agent/providers/azure-devops", async (request, reply) => {
    const agent = await authenticatedDeveloper(request, reply);
    if (!agent) return;
    const body = request.body as Record<string, unknown>;
    if (typeof body.operation !== "string" || typeof body.registrationId !== "string") {
      return reply.code(400).send({ error: "Provider operation and registration are required." });
    }
    try {
      const resolved = await resolveAccount(context, agent.organizationId, body.registrationId);
      const client = new AzureDevOpsClient({
        organization: resolved.account.organization,
        pat: resolved.pat,
      });
      if (body.operation === "probe") {
        return { authenticated: true, accountLabel: resolved.account.organization, detail: await client.probe() };
      }
      const project = typeof body.project === "string" ? body.project : "";
      if (!project || !resolved.projects.has(project)) {
        return reply.code(403).send({ error: "Azure DevOps project is not configured for this tenant." });
      }
      if (body.operation === "search") {
        return { items: await client.search(project, typeof body.terms === "string" ? body.terms : "", 20) };
      }
      if (body.operation === "get") {
        const id = positiveWorkItemId(body.id);
        const item = id ? await client.getWorkItem(project, id) : undefined;
        return { item, closed: item?.state === resolved.projectPolicies.get(project.toLocaleLowerCase())?.closedState };
      }
      if (body.operation === "create") {
        const submitted = IncidentSchema.parse(body.incident);
        const incident = await store.getIncident(submitted.id, agent.organizationId);
        if (!incident) throw new Error("The authoritative incident is unavailable.");
        const repositorySlug = incidentRepositorySlug(incident);
        const configuredProject = repositorySlug
          ? resolved.repositoryProjects.get(repositorySlug)
          : undefined;
        if (!configuredProject || configuredProject.toLocaleLowerCase() !== project.toLocaleLowerCase()) {
          throw new Error("The incident repository is not configured for this Azure DevOps project.");
        }
        const operationKey = boundedString(body.operationKey, 240);
        const tags = boundedStringArray(body.tags, 50, 100);
        const projectPolicy = resolved.projectPolicies.get(project.toLocaleLowerCase());
        const item = await client.createWorkItem({
          project,
          type: projectPolicy?.outboundWorkItemType
            ?? (typeof body.workItemType === "string" ? boundedString(body.workItemType, 240) : "Issue"),
          title: incident.title,
          description: `${incident.error.message}\n\nFaultline fingerprint: ${incident.fingerprint}\nFaultline operation: ${operationKey}`,
          tags,
        });
        await store.saveOutboundAzureDevOpsLink({
          organizationId: agent.organizationId,
          accountId: resolved.account.id,
          sourceId: projectPolicy?.sourceId,
          project,
          incidentId: incident.id,
          workItem: item,
        });
        return { item };
      }
      if (body.operation === "tag") {
        const id = positiveWorkItemId(body.id);
        const tags = boundedStringArray(body.tags, 50, 100);
        if (!id) return reply.code(400).send({ error: "A work item id is required." });
        return { item: await client.applyTags(project, id, tags) };
      }
      if (body.operation === "comment") {
        const id = positiveWorkItemId(body.id);
        const text = boundedString(body.text, 200_000);
        const operationKey = boundedString(body.operationKey, 240);
        if (!id) return reply.code(400).send({ error: "A work item id is required." });
        return await client.upsertComment(project, id, operationKey, text);
      }
      if (body.operation === "close") {
        const id = positiveWorkItemId(body.id);
        const recorded = ProviderObjectReferenceSchema.parse(body.reference);
        const authorization = typeof body.jobId === "string"
          ? await store.authorizeTicketClosure(agent, body.jobId) : undefined;
        const repositorySlug = authorization?.job?.repositorySlug
          ?? (authorization?.incident && incidentRepositorySlug(authorization.incident));
        const linked = authorization?.job?.providerReferences.some((reference) =>
          reference.adapterId === recorded.adapterId && reference.kind === recorded.kind
          && reference.externalId === recorded.externalId && reference.url === recorded.url);
        const referenceUrl = new URL(recorded.url);
        const referencePath = referenceUrl.pathname.split("/").filter(Boolean).map(decodeURIComponent);
        const matchesProject = referenceUrl.protocol === "https:" && referenceUrl.hostname === "dev.azure.com"
          && !referenceUrl.username && !referenceUrl.password && referencePath.length === 5
          && referencePath[0]?.toLowerCase() === resolved.account.organization.toLowerCase()
          && referencePath[1]?.toLowerCase() === project.toLowerCase()
          && referencePath[2] === "_workitems" && referencePath[3] === "edit" && referencePath[4] === String(id);
        if (!id || !authorization?.authorized || !linked || recorded.organizationId !== agent.organizationId
          || recorded.adapterId !== "azure-devops" || recorded.kind !== "work-item"
          || recorded.externalId !== String(id)
          || !matchesProject || !repositorySlug || resolved.repositoryProjects.get(repositorySlug) !== project) {
          return reply.code(403).send({ error: "The linked work item does not match the configured tenant and repository." });
        }
        const state = resolved.projectPolicies.get(project.toLocaleLowerCase())?.closedState;
        if (!state) throw new Error("Configure an Azure DevOps closed-state mapping before closing linked tickets.");
        const current = await client.getWorkItem(project, id);
        if (!current || current.url !== recorded.url) throw new Error("The linked Azure DevOps work item identity changed.");
        const item = current.state === state ? current : await client.updateState(project, id, state, current.revision);
        if (item.state !== state) throw new Error("Azure DevOps did not confirm the configured closed state.");
        return { item, closed: true };
      }
      if (body.operation === "reopen") {
        const id = positiveWorkItemId(body.id);
        const state = resolved.projectPolicies.get(project.toLocaleLowerCase())?.activeState
          ?? boundedString(body.state, 240);
        if (!id) return reply.code(400).send({ error: "A work item id is required." });
        const item = await client.updateState(project, id, state);
        if (typeof body.comment === "string" && body.comment.trim()) {
          await client.addComment(project, id, body.comment);
        }
        return { item };
      }
      return reply.code(400).send({ error: "Unsupported Azure DevOps provider operation." });
    } catch (error) {
      return reply.code(400).send({
        error: safeError(error, "Azure DevOps provider operation failed"),
      });
    }
  });
}

async function resolveAccount(
  context: BrokerRouteContext,
  organizationId: string,
  registrationId: string,
): Promise<{
  account: AzureDevOpsAccount;
  pat: string;
  projects: Set<string>;
  projectPolicies: Map<string, {
    sourceId: string;
    outboundWorkItemType: string;
    activeState: string;
    closedState: string;
  }>;
  repositoryProjects: Map<string, string>;
}> {
  const configuration = await context.store.listAzureDevOpsConfiguration(organizationId, false);
  const account = configuration.accounts.find((candidate) =>
    candidate.providerRegistrationId === registrationId && candidate.enabled);
  if (!account?.credentialId) throw new Error("Azure DevOps account is not connected.");
  const pat = await context.store.getAzureDevOpsCredential(organizationId, account.credentialId);
  if (!pat) throw new Error("Azure DevOps account credential is unavailable.");
  return {
    account,
    pat,
    projects: new Set(configuration.repositories.flatMap((repository) =>
      repository.tracker.registrationId === registrationId && repository.tracker.projectKey
        ? [repository.tracker.projectKey]
        : [])),
    projectPolicies: new Map(configuration.sources.flatMap((source) =>
      source.accountId === account.id
        ? [[source.project.toLocaleLowerCase(), {
            sourceId: source.id,
            outboundWorkItemType: source.outboundWorkItemType,
            activeState: source.stateMapping.active,
            closedState: source.stateMapping.closed,
          }] as const]
        : [])),
    repositoryProjects: new Map(configuration.repositories.flatMap((repository) =>
      repository.tracker.registrationId === registrationId && repository.tracker.projectKey
        ? [[repository.slug, repository.tracker.projectKey] as const]
        : [])),
  };
}

function workItemSample(value: unknown): AzureDevOpsWorkItemSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const item = value as Record<string, unknown>;
  const now = new Date().toISOString();
  try {
    return {
      id: 1,
      revision: 1,
      url: "https://dev.azure.com/example/project/_workitems/edit/1",
      title: boundedString(item.title, 1_000),
      body: typeof item.body === "string" ? item.body.slice(0, 200_000) : "",
      workItemType: boundedString(item.workItemType, 240),
      state: boundedString(item.state, 240),
      assignedTo: typeof item.assignedTo === "string" ? item.assignedTo.slice(0, 320) : undefined,
      tags: boundedStringArray(item.tags, 200, 240),
      changedAt: now,
      createdAt: now,
    };
  } catch {
    return undefined;
  }
}

function positiveWorkItemId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function boundedString(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new Error("A required Azure DevOps value is invalid.");
  }
  return value.trim();
}

function boundedStringArray(value: unknown, maximumItems: number, maximumLength: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximumItems) throw new Error("Azure DevOps values are invalid.");
  return value.map((entry) => boundedString(entry, maximumLength));
}

export function azureDevOpsReference(
  organizationId: string,
  item: AzureDevOpsWorkItemSnapshot,
) {
  return ProviderObjectReferenceSchema.parse({
    organizationId,
    adapterId: "azure-devops",
    kind: "work-item",
    externalId: String(item.id),
    url: item.url,
    status: item.state,
    title: item.title,
  });
}
