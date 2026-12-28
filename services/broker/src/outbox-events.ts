const identifierKeys = [
  "id",
  "agentId",
  "deviceId",
  "endpointId",
  "pairingKeyId",
  "enrollmentTransactionId",
  "decommissionRequestId",
  "revisionId",
  "incidentId",
  "jobId",
] as const;

const safeScalarKeys = [
  ...identifierKeys,
  "state",
  "status",
  "type",
  "agentType",
  "lifecycleState",
  "healthState",
  "readinessState",
  "outcomeCode",
  "correlationId",
  "updatedAt",
  "lastActivityAt",
  "lastActivityLabel",
  "observedAt",
  "authoredAt",
  "requestedAt",
  "expiresAt",
] as const;

export interface SafeRealtimeProjection {
  organizationId: string;
  entityId: string;
  payload: Record<string, unknown>;
}

export function safeRealtimeProjection(
  input: unknown,
  explicitOrganizationId?: string,
): SafeRealtimeProjection | undefined {
  const record = object(input);
  const envelope = object(record.envelope);
  const organizationId = explicitOrganizationId
    ?? text(record.organizationId)
    ?? text(envelope.organizationId);
  if (!organizationId) return undefined;
  const payload: Record<string, unknown> = { organizationId };
  for (const key of safeScalarKeys) {
    const value = record[key] ?? envelope[key];
    if (typeof value === "string" && value.length <= 2_000) {
      payload[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      payload[key] = value;
    } else if (typeof value === "boolean") {
      payload[key] = value;
    }
  }
  // Lets a repository-scoped view ignore other repositories' runs and
  // incidents: a job records its slug, an incident its override or error.
  const repositorySlug = text(record.repositorySlug)
    ?? text(object(record.repositoryOverride).slug)
    ?? text(object(object(record.error).repository).slug);
  if (repositorySlug && repositorySlug.length <= 240) {
    payload.repositorySlug = repositorySlug;
  }
  const commandData = object(object(envelope.payload).data);
  const commandJobId = text(commandData.jobId) ?? text(commandData.runId);
  if (text(envelope.commandId) && commandJobId && commandJobId.length <= 240) {
    payload.jobId = commandJobId;
  }
  const workspace = object(record.engineWorkspace);
  if (["retained", "cleanup-pending", "removed", "missing"].includes(String(workspace.status))
    && typeof workspace.stationId === "string" && workspace.stationId.length <= 160) {
    payload.engineWorkspace = { status: workspace.status, stationId: workspace.stationId };
  }
  const entityId = identifierKeys
    .map((key) => text(record[key]) ?? text(envelope[key]))
    .find(Boolean)
    ?? text(envelope.commandId)
    ?? "tenant-state";
  payload.entityId = entityId;
  return { organizationId, entityId, payload };
}

export function projectOutboxPayload(
  input: unknown,
): Record<string, unknown> {
  return safeRealtimeProjection(input)?.payload ?? {};
}

export function outboxEventName(
  topic: string,
  payload: unknown,
): string | undefined {
  const [collection, action] = topic.split(".");
  const created = action === "created";
  const state = text(object(payload).state);
  switch (collection) {
    case "incidents":
      return created ? "incident.created" : "incident.updated";
    case "jobs":
      return created && state === "queued" ? "job.queued" : "job.updated";
    case "triageTasks":
      return "triage.updated";
    case "agents":
      return "agent.updated";
    case "observedStates":
      return "agent.observed";
    case "agentSessions":
      return "agent.session-updated";
    case "commands":
      return "command.updated";
    case "approvals":
      return "approval.updated";
    case "repositoryDesiredStates":
      return "configuration.updated";
    case "devices":
    case "deviceEndpoints":
      return "device.updated";
    case "pairingKeys":
      return "pairing-key.updated";
    case "enrollmentTransactions":
      return "device-enrollment.updated";
    case "decommissionRequests":
      return "device.decommission.updated";
    case "deviceReleaseStates":
      return "device.release-updated";
    case "emailReprocessJobs":
      return "email-reprocess.updated";
    case "emailIntakes":
      return "email-intake.updated";
    default:
      return undefined;
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
