import {
  randomUUID,
} from "node:crypto";
import {
  AgentReleaseCanaryRequestSchema,
  AgentReleaseStableRequestSchema,
  CommandEnvelopeSchema,
  ConfigurationPublicationRequestSchema,
  CONTRACT_VERSION,
  PORTAL_CONFIGURATION_CONTRACT_VERSION,
  DeviceReleaseOverrideRequestSchema,
  PORTS,
  RepositoryCloneRequestSchema,
  RepositoryPolicySchema,
  type MonitorSourceDefinition,
  type RepositoryDesiredState,
  type StationPolicy,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import { agentRepositoryDesiredState } from "../agent-desired-state.js";
import type { BrokerStore } from "../store.js";
import { ConfigurationRevisionConflictError } from "../store-configuration.js";
import { targetChildPath, targetPathEquals } from "../target-path.js";
import { firstHeader } from "./route-utils.js";

export function registerConfigurationRoutes(context: BrokerRouteContext): void {
  const { app, store, deviceReleases, compatibilityMode, broadcast, requirePortalPermission, requirePortalMutation, requireCompatibilityInternal, portalAuthor, portalOrganization, requestCorrelation, safeError, revisionSummary, synchronizeDesiredState, internalFetch, repositoryCatalogForPortal } = context;

app.get("/api/configuration", { preHandler: requirePortalPermission("configuration:view") }, async (request) => store.getRepositoryDesiredState(portalOrganization(request)));

app.get("/api/configuration/hub-sources", { preHandler: requirePortalPermission("configuration:view") }, async (request) => ({
  sources: await store.listHubSourceSummaries(portalOrganization(request)),
}));

app.put("/api/configuration", { preHandler: requirePortalMutation("configuration:manage") }, async (request, reply) => {
  const portalVersion = firstHeader(
    request.headers["x-faultline-portal-configuration-version"],
  );
  if (portalVersion !== String(PORTAL_CONFIGURATION_CONTRACT_VERSION)) {
    return reply.code(426).send({
      error: "This Faultline console build is incompatible with the broker. Reload after both surfaces are upgraded.",
      expectedPortalConfigurationVersion: PORTAL_CONFIGURATION_CONTRACT_VERSION,
    });
  }
  const parsed = ConfigurationPublicationRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid configuration publication",
      issues: parsed.error.issues,
    });
  }
  try {
    const desiredState = await store.publishRepositoryConfiguration(
      parsed.data,
      portalAuthor(request),
      portalOrganization(request),
    );
    await synchronizeDesiredState(
      desiredState,
      parsed.data.expectedRevisionId,
    );
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Configuration changed before this publication. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({
      error: safeError(error, "Configuration publication failed"),
    });
  }
});

app.post("/api/configuration/validate", { preHandler: requirePortalMutation("configuration:manage") }, async (request, reply) => {
  const body = (request.body ?? {}) as { configuration?: unknown };
  try {
    const configuration = await store.validateRepositoryConfiguration(body.configuration ?? request.body, portalOrganization(request));
    return { valid: true, configuration };
  } catch (error) {
    return reply.code(400).send({ valid: false, error: safeError(error, "Configuration validation failed") });
  }
});

app.get("/api/configuration/revisions", { preHandler: requirePortalPermission("configuration:view") }, async (request) => {
  const rawLimit = Number((request.query as { limit?: string }).limit ?? 100);
  const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
  return store.listRepositoryDesiredStateRevisions(portalOrganization(request), limit);
});

app.get<{ Params: { id: string } }>("/api/configuration/revisions/:id", { preHandler: requirePortalPermission("configuration:view") }, async (request, reply) => {
  const revision = await store.getRepositoryDesiredStateRevision(portalOrganization(request), request.params.id);
  return revision ?? reply.code(404).send({ error: "Configuration revision not found" });
});

app.post<{ Params: { id: string } }>("/api/configuration/revisions/:id/rollback", { preHandler: requirePortalMutation("configuration:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Configuration rollback requires the current revision",
    });
  }
  try {
    const desiredState = await store.rollbackRepositoryDesiredState(
      request.params.id,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    if (!desiredState) {
      return reply.code(404).send({
        error: "Configuration revision not found",
      });
    }
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Configuration changed before this rollback. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({
      error: safeError(error, "Configuration rollback failed"),
    });
  }
});

app.put("/api/configuration/providers", { preHandler: requirePortalMutation("repository-routing:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Provider changes require the current configuration revision",
    });
  }
  try {
    const desiredState = await store.saveProviderRegistration(
      request.body as Parameters<BrokerStore["saveProviderRegistration"]>[0],
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Provider configuration changed before this publication. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({ error: safeError(error, "Invalid provider registration") });
  }
});

app.delete<{ Params: { id: string } }>("/api/configuration/providers/:id", { preHandler: requirePortalMutation("repository-routing:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Provider changes require the current configuration revision",
    });
  }
  try {
    const desiredState = await store.removeProviderRegistration(
      request.params.id,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    if (!desiredState) return reply.code(404).send({ error: "Provider registration not found" });
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Provider configuration changed before this removal. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(409).send({ error: safeError(error, "Provider registration cannot be removed") });
  }
});

app.put("/api/configuration/sources", { preHandler: requirePortalMutation("monitor-configuration:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Source changes require the current configuration revision",
    });
  }
  try {
    const desiredState = await store.saveMonitorSource(
      request.body as MonitorSourceDefinition,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Source configuration changed before this publication. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({ error: safeError(error, "Invalid monitor source") });
  }
});

app.delete<{ Params: { id: string } }>("/api/configuration/sources/:id", { preHandler: requirePortalMutation("monitor-configuration:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Source changes require the current configuration revision",
    });
  }
  try {
    const desiredState = await store.removeMonitorSource(
      request.params.id,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    if (!desiredState) return reply.code(404).send({ error: "Monitor source not found" });
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Source configuration changed before this removal. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({
      error: safeError(error, "Monitor source could not be removed"),
    });
  }
});

app.put("/api/configuration/stations", { preHandler: requirePortalMutation("configuration:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Station changes require the current configuration revision",
    });
  }
  try {
    const desiredState = await store.saveStationPolicy(
      request.body as StationPolicy,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Station configuration changed before this publication. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({ error: safeError(error, "Invalid station policy") });
  }
});

app.put("/api/device-release-overrides", { preHandler: requirePortalMutation("releases:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Device release changes require the current configuration revision",
    });
  }
  const parsed = DeviceReleaseOverrideRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid Device release override",
      issues: parsed.error.issues,
    });
  }
  if (!deviceReleases) {
    return reply.code(503).send({
      error: "The Device release catalog is unavailable",
    });
  }
  try {
    const desiredState = await store.saveDeviceReleaseOverride(
      parsed.data,
      await deviceReleases.list(),
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Configuration changed before this Device release override. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({
      error: safeError(error, "Device release override could not be saved"),
    });
  }
});

app.post("/api/agent-releases/canary", { preHandler: requirePortalMutation("releases:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Agent release changes require the current configuration revision",
    });
  }
  const parsed = AgentReleaseCanaryRequestSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid canary rollout", issues: parsed.error.issues });
  try {
    const desiredState = await store.stageAgentRelease(
      parsed.data,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return reply.code(202).send(desiredState);
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Configuration changed before this canary rollout. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(409).send({ error: safeError(error, "Canary rollout could not be staged") });
  }
});

app.post("/api/agent-releases/stable", { preHandler: requirePortalMutation("releases:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Agent release changes require the current configuration revision",
    });
  }
  const parsed = AgentReleaseStableRequestSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid stable promotion", issues: parsed.error.issues });
  try {
    const desiredState = await store.promoteAgentRelease(
      parsed.data,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return reply.code(202).send(desiredState);
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Configuration changed before this stable promotion. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(409).send({ error: safeError(error, "Agent release could not be promoted") });
  }
});

app.post("/api/system/retention/sweep", { preHandler: requirePortalMutation("configuration:manage") }, async (request) => {
  const organizationId = portalOrganization(request);
  return store.runTenantRetentionSweep(organizationId, new Date(), {
    actor: portalAuthor(request),
    correlationId: requestCorrelation(request),
    traceId: `trace_${randomUUID()}`,
  });
});

app.post("/api/system/repositories/refresh", { preHandler: requirePortalMutation("operations:execute") }, async (request, reply) => {
  const organizationId = portalOrganization(request);
  const agents = (await store.listAgents(organizationId)).filter((agent) => agent.type === "developer" && agent.status === "active");
  if (agents.length) {
    const requestedStationId = (request.query as { stationId?: string }).stationId;
    const targets = requestedStationId
      ? agents.filter((agent) => agent.id === requestedStationId)
      : agents;
    if (!targets.length) {
      return reply.code(404).send({
        error: "The selected developer station is not active in this tenant",
      });
    }
    const desiredState = await store.getRepositoryDesiredState(organizationId);
    await store.createCommands(targets.map((agent) => CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId,
      target: { kind: "agent", agentId: agent.id },
      type: "developer.repositories.refresh",
      payload: { type: "developer.repositories.refresh", data: {} },
      requestedBy: portalAuthor(request),
      requestedAt: new Date().toISOString(),
      idempotencyKey: `${firstHeader(request.headers["idempotency-key"])}:${agent.id}`,
      correlationId: `catalog_${randomUUID()}`,
      traceId: `trace_${randomUUID()}`,
      policyRevisionId: desiredState.revisionId,
      approvalIds: [],
    })));
    return repositoryCatalogForPortal(request);
  }
  if (!compatibilityMode) return reply.code(503).send({ error: "No enrolled developer station is available" });
  const response = await internalFetch(`http://127.0.0.1:${PORTS.developer}/api/repositories/refresh`, { method: "POST" }, 60_000);
  if (!response.ok) return reply.code(503).send({ error: "Repository catalog could not be refreshed" });
  const desiredState = await store.getRepositoryDesiredState(organizationId);
  return { ...(await response.json() as Record<string, unknown>), configuration: desiredState.configuration, desiredState: revisionSummary(desiredState) };
});

app.put("/api/system/repositories/configuration", { preHandler: requirePortalMutation("repository-routing:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Repository changes require the current configuration revision",
    });
  }
  const parsed = RepositoryPolicySchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid repository configuration", issues: parsed.error.issues });
  try {
    const desiredState = await store.saveRepositoryPolicy(
      parsed.data,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Repository configuration changed before this publication. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({
      error: safeError(error, "Repository configuration could not be saved"),
    });
  }
});

app.delete("/api/system/repositories/configuration", { preHandler: requirePortalMutation("repository-routing:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Repository changes require the current configuration revision",
    });
  }
  const { slug } = (request.body ?? {}) as { slug?: string };
  if (!slug || !/^[\w.-]+\/[\w.-]+$/.test(slug)) return reply.code(400).send({ error: "A valid repository slug is required" });
  try {
    const desiredState = await store.removeRepositoryPolicy(
      slug,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
    await synchronizeDesiredState(desiredState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(desiredState));
    return desiredState;
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Repository configuration changed before this removal. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    return reply.code(400).send({
      error: safeError(error, "Repository configuration could not be removed"),
    });
  }
});

app.post("/api/system/repositories/clone", { preHandler: requirePortalMutation("repository-routing:manage") }, async (request, reply) => {
  const expectedRevisionId = expectedRevision(
    firstHeader(request.headers["if-match"]),
  );
  if (!expectedRevisionId) {
    return reply.code(428).send({
      error: "Checkout selection requires the current configuration revision",
    });
  }
  const parsed = RepositoryCloneRequestSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid checkout destination", issues: parsed.error.issues });
  const desiredState = await store.getRepositoryDesiredState(portalOrganization(request));
  if (desiredState.revisionId !== expectedRevisionId) {
    return reply.code(409).send({
      error: "Configuration changed before this checkout selection. Refresh and try again.",
      currentRevisionId: desiredState.revisionId,
    });
  }
  const repositoryPolicy = desiredState.configuration.repositories.find(
    (policy) => policy.slug === parsed.data.repositorySlug,
  );
  if (!repositoryPolicy) {
    return reply.code(404).send({ error: "Repository policy not found" });
  }
  const fabricAgent = (await store.listAgents(portalOrganization(request))).find((agent) => agent.id === parsed.data.stationId && agent.type === "developer" && agent.status === "active");
  if (fabricAgent) {
    if (repositoryPolicy.eligibleStationIds.length
      && !repositoryPolicy.eligibleStationIds.includes(fabricAgent.id)) {
      return reply.code(409).send({
        error: "Repository policy is not assigned to the target developer station",
      });
    }
    const stationPolicy = desiredState.configuration.stations.find((station) => station.stationId === fabricAgent.id);
    const destinationRoot = stationPolicy?.sourceFolders.find((folder) =>
      targetPathEquals(
        fabricAgent.platform.os,
        folder,
        parsed.data.destinationRoot,
      ));
    if (!destinationRoot) {
      return reply.code(400).send({ error: "The destination must be one of the target station's centrally configured source folders" });
    }
    const repositoryName = parsed.data.repositorySlug.split("/").at(-1);
    if (!repositoryName) return reply.code(400).send({ error: "Repository name is invalid" });
    let selectedPath: string;
    try {
      selectedPath = targetChildPath(
        fabricAgent.platform.os,
        destinationRoot,
        repositoryName,
      );
    } catch (error) {
      return reply.code(400).send({
        error: safeError(error, "The selected checkout path is invalid"),
      });
    }
    let revisedState: RepositoryDesiredState | undefined;
    try {
      revisedState = await store.setRepositoryCheckoutPath(
        parsed.data.repositorySlug,
        parsed.data.stationId,
        selectedPath,
        portalAuthor(request),
        portalOrganization(request),
        expectedRevisionId,
      );
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflictError) {
        return reply.code(409).send({
          error: "Configuration changed before this checkout selection. Refresh and try again.",
          currentRevisionId: error.currentRevisionId,
        });
      }
      throw error;
    }
    if (!revisedState) return reply.code(404).send({ error: "Repository policy not found" });
    await synchronizeDesiredState(revisedState, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(revisedState));
    const now = new Date().toISOString();
    const command = await store.createCommand(CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId: portalOrganization(request),
      target: { kind: "agent", agentId: fabricAgent.id },
      type: "developer.repository.clone",
      payload: { type: "developer.repository.clone", data: parsed.data },
      requestedBy: portalAuthor(request),
      requestedAt: now,
      idempotencyKey: firstHeader(request.headers["idempotency-key"]) ?? `clone-${parsed.data.stationId}-${parsed.data.repositorySlug}`,
      correlationId: `checkout_${randomUUID()}`,
      traceId: `trace_${randomUUID()}`,
      policyRevisionId: revisedState.revisionId,
      approvalIds: [],
    }));
    broadcast("command.updated", command);
    return reply.code(202).send({
      stationId: fabricAgent.id,
      repositorySlug: parsed.data.repositorySlug,
      status: "cloning",
      sourceFolders: desiredState.configuration.stations.find((station) => station.stationId === fabricAgent.id)?.sourceFolders ?? [],
      detail: "Clone command queued for the target developer station.",
      observedAt: now,
    });
  }
  if (!compatibilityMode) return reply.code(503).send({ error: "The target developer station is not enrolled or active" });
  const response = await internalFetch(`http://127.0.0.1:${PORTS.developer}/api/repositories/clone`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(parsed.data),
  }, 120_000);
  if (!response.ok) {
    return reply.code(response.status === 400 || response.status === 409 ? response.status : 503)
      .send(await response.json().catch(() => ({ error: "Repository clone failed" })));
  }
  const checkout = await response.json() as { path?: string };
  if (!checkout.path) return reply.code(502).send({ error: "Developer station did not report a checkout path" });
  let next: RepositoryDesiredState | undefined;
  try {
    next = await store.setRepositoryCheckoutPath(
      parsed.data.repositorySlug,
      parsed.data.stationId,
      checkout.path,
      portalAuthor(request),
      portalOrganization(request),
      expectedRevisionId,
    );
  } catch (error) {
    if (error instanceof ConfigurationRevisionConflictError) {
      return reply.code(409).send({
        error: "Configuration changed before this checkout selection. Refresh and try again.",
        currentRevisionId: error.currentRevisionId,
      });
    }
    throw error;
  }
  if (next) {
    await synchronizeDesiredState(next, expectedRevisionId);
    broadcast("configuration.updated", revisionSummary(next));
  }
  return reply.code(201).send(checkout);
});

app.get("/api/desired-state/repositories", { preHandler: requireCompatibilityInternal }, async () =>
  agentRepositoryDesiredState(await store.getRepositoryDesiredState()));
}

function expectedRevision(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  return normalized || undefined;
}
