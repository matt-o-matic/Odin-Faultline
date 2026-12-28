import {
  AuditPageSchema,
  BrokerMetricsSnapshotSchema,
  type AuditPage,
  type AuditPageQuery,
  type BrokerMetricsSnapshot,
  type CommandOutcomeCode,
  type CommandRecord,
} from "@faultline/contracts";
import {
  latestDesiredState,
  type BrokerData,
} from "./store-data.js";
import { agentConfigurationIsCurrent } from "./agent-configuration-relevance.js";

const connectedWindowMilliseconds = 45_000;
const terminalCommandStates = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "rejected",
  "expired",
  "dead-letter",
]);
const activeCommandStates = new Set([
  "leased",
  "acknowledged",
  "running",
]);
const terminalJobStates = new Set([
  "queued",
  "duplicate",
  "possible-duplicate",
  "blocked",
  "cancelled",
  "failed",
  "complete",
]);

export function operationalMetricsSnapshot(
  data: BrokerData,
  organizationId?: string,
  now = new Date(),
): BrokerMetricsSnapshot {
  const scoped = <T extends { organizationId: string }>(
    items: readonly T[],
  ): T[] => items.filter(
    (item) => !organizationId || item.organizationId === organizationId,
  );
  const jobs = scoped(data.jobs);
  const commands = scoped(data.commands);
  const commandAttempts = scoped(data.commandAttempts);
  const incidents = scoped(data.incidents);
  const agents = scoped(data.agents);
  const observedStates = scoped(data.observedStates);
  const sessions = scoped(data.agentSessions);
  const audits = scoped(data.audits);
  const nowMs = now.getTime();
  const freshActiveSessions = sessions.filter((session) =>
    session.state === "active"
    && nowMs - timestamp(session.lastHeartbeatAt)
      < connectedWindowMilliseconds);
  const activeJobLeaseTimes = jobs.flatMap((job) =>
    job.leasedAt
    && job.leaseExpiresAt
    && !terminalJobStates.has(job.state)
      ? [timestamp(job.leasedAt)]
      : []);
  const activeCommands = commands.filter((command) =>
    activeCommandStates.has(command.state)
    && Boolean(command.leasedBy)
    && Boolean(command.leaseExpiresAt));
  const commandLeaseTimes = activeCommands.flatMap((command) => {
    const attempts = commandAttempts.filter((attempt) =>
      attempt.commandId === command.envelope.commandId
      && attempt.attempt === command.attempts);
    const leased = attempts.find((attempt) => attempt.state === "leased");
    return [timestamp(leased?.updatedAt ?? command.updatedAt)];
  });
  const commandLatencies = commands
    .filter((command) => terminalCommandStates.has(command.state))
    .map((command) => Math.max(
      0,
      (timestamp(command.updatedAt) - timestamp(command.envelope.requestedAt))
        / 1_000,
    ))
    .sort((left, right) => left - right);
  const rejectionReasons = reasonCounts(
    commands.filter((command) => command.state === "rejected"),
    "agent-rejected",
  );
  const failureReasons = reasonCounts(
    commands.filter((command) =>
      ["failed", "expired", "dead-letter"].includes(command.state)),
    "execution-failed",
  );
  const retentionAudits = audits.filter(
    (audit) => audit.action === "retention.sweep",
  );
  const heartbeatAges = agents.flatMap((agent) =>
    agent.lastHeartbeatAt
      ? [Math.max(0, Math.round((nowMs - timestamp(agent.lastHeartbeatAt)) / 1_000))]
      : []);
  const agentStates = agents.map((agent) => {
    const observed = observedStates.find(
      (candidate) => candidate.agentId === agent.id,
    );
    const agentSessions = sessions.filter(
      (session) => session.agentId === agent.id,
    );
    const activeSession = freshActiveSessions.find(
      (session) => session.agentId === agent.id,
    );
    const legacyConnected = agentSessions.length === 0
      && Boolean(agent.lastHeartbeatAt)
      && nowMs - timestamp(agent.lastHeartbeatAt!)
        < connectedWindowMilliseconds;
    const connected = agent.status === "active"
      && Boolean(activeSession || legacyConnected);
    const desired = latestDesiredState(
      data.repositoryDesiredStates,
      agent.organizationId,
    );
    const configurationCurrent = Boolean(
      desired
      && agentConfigurationIsCurrent(
        data.repositoryDesiredStates,
        desired,
        agent,
        observed,
      ),
    );
    const configuration = !observed
      ? "unknown"
      : observed.rejectedRevisionId
        ? "rejected"
        : desired && !configurationCurrent
          ? "drifted"
          : observed.appliedRevisionId
            ? "current"
            : "unknown";
    const lifecycle = agent.lifecycleState
      ?? (agent.status === "pending"
        ? "setup"
        : agent.status === "revoked" ? "revoked" : "active");
    const lastReceipt = activeSession?.lastHeartbeatAt ?? agent.lastHeartbeatAt;
    const connectivity = !lastReceipt
      ? "never-reported"
      : connected ? "connected" : "disconnected";
    const health = agent.healthState
      ?? (connectivity === "never-reported"
        ? "unknown"
        : connectivity === "disconnected"
          ? "offline"
          : configuration === "rejected" ? "degraded" : "healthy");
    const hasAuthenticatedEngine = agent.type !== "developer"
      || Boolean(observed?.engineAccounts?.accounts.some(
        (account) => account.active && account.authenticated,
      ));
    const checkoutBlocked = Boolean(observed?.checkouts?.some(
      (checkout) => checkout.status !== "available",
    ));
    const readiness = lifecycle === "decommissioned"
      || lifecycle === "revoked"
      ? "not_applicable"
      : lifecycle !== "active"
        || connectivity !== "connected"
        || configuration === "rejected"
        || !hasAuthenticatedEngine
        || checkoutBlocked
        ? "not_ready"
        : agent.readinessState ?? "ready";
    return { lifecycle, connectivity, health, readiness, configuration };
  });
  const snapshot = {
    organizationId,
    capturedAt: now.toISOString(),
    connectedAgents: agentStates.filter(
      (state) => state.connectivity === "connected",
    ).length,
    disconnectedAgents: agents.reduce((count, agent, index) =>
      count + (
        agent.status !== "revoked"
        && agentStates[index]?.connectivity !== "connected" ? 1 : 0
      ), 0),
    neverReportedAgents: agentStates.filter(
      (state) => state.connectivity === "never-reported",
    ).length,
    totalAgents: agents.length,
    maximumHeartbeatAgeSeconds: heartbeatAges.length
      ? Math.max(...heartbeatAges)
      : 0,
    desiredStateDrift: observedStates.filter((observed) => {
      const desired = latestDesiredState(
        data.repositoryDesiredStates,
        observed.organizationId,
      );
      const agent = data.agents.find((candidate) =>
        candidate.organizationId === observed.organizationId
        && candidate.id === observed.agentId);
      return Boolean(
        desired
        && agent
        && !agentConfigurationIsCurrent(
          data.repositoryDesiredStates,
          desired,
          agent,
          observed,
        ),
      );
    }).length,
    agentReconnects: observedStates.reduce(
      (sum, observed) => sum + (observed.connection?.reconnects ?? 0),
      0,
    ),
    activeSessions: freshActiveSessions.length,
    websocketSessions: freshActiveSessions.filter(
      (session) =>
        session.transport === "websocket",
    ).length,
    sessionReplacements: sessions.filter(
      (session) => session.state === "superseded",
    ).length,
    agentStates: {
      lifecycle: countStates(agentStates.map((state) => state.lifecycle)),
      connectivity: countStates(
        agentStates.map((state) => state.connectivity),
      ),
      health: countStates(agentStates.map((state) => state.health)),
      readiness: countStates(agentStates.map((state) => state.readiness)),
      configuration: countStates(
        agentStates.map((state) => state.configuration),
      ),
    },
    queueDepth: jobs.filter((job) => job.state === "queued").length,
    triageQueueDepth: scoped(data.triageTasks).filter((task) =>
      ["queued", "claimed"].includes(task.state)).length,
    commandQueueDepth: commands.filter((command) =>
      command.state === "queued" || activeCommandStates.has(command.state))
      .length,
    activeInvestigationLeases: activeJobLeaseTimes.length,
    activeCommandLeases: activeCommands.length,
    oldestJobLeaseAgeSeconds: oldestAge(activeJobLeaseTimes, nowMs),
    oldestCommandLeaseAgeSeconds: oldestAge(commandLeaseTimes, nowMs),
    commandRetries: commands.reduce(
      (sum, command) => sum + Math.max(0, command.attempts - 1),
      0,
    ),
    commandRejections: commands.filter(
      (command) => command.state === "rejected",
    ).length,
    commandFailures: commands.filter(
      (command) => command.state === "failed",
    ).length,
    commandExpirations: commands.filter(
      (command) => command.state === "expired",
    ).length,
    commandDeadLetters: commands.filter(
      (command) => command.state === "dead-letter",
    ).length,
    commandLatency: latencySummary(commandLatencies),
    averageCommandLatencySeconds: average(commandLatencies),
    rejectionReasons,
    failureReasons,
    firstOccurrenceTriage: incidents.filter(
      (incident) => incident.triage && !incident.promotionReason,
    ).length,
    recurrencePromotions: incidents.filter(
      (incident) => incident.promotionReason === "recurrence",
    ).length,
    fatalPromotions: incidents.filter((incident) =>
      incident.promotionReason === "fatal"
      || incident.promotionReason === "crash-like").length,
    possibleDuplicates: jobs.filter(
      (job) => job.state === "possible-duplicate",
    ).length,
    investigationFailures: jobs.filter(
      (job) => job.state === "failed",
    ).length,
    lowPriorityCleanup: incidents.filter((incident) =>
      incident.triage?.mini?.userImpact === "none"
      && Boolean(incident.promotionReason)).length,
    retention: {
      sweeps: retentionAudits.filter(
        (audit) => audit.outcome === "succeeded",
      ).length,
      queuedArtifactDeletions: sumAuditCount(
        retentionAudits,
        "queuedArtifactDeletions",
      ),
      detailedRecordsPruned: sumAuditCount(
        retentionAudits,
        "detailedRecordsPruned",
      ),
      highLevelRecordsDeleted: sumAuditCount(
        retentionAudits,
        "highLevelRecordsDeleted",
      ),
      failures: retentionAudits.filter(
        (audit) => audit.outcome === "failed",
      ).length,
    },
  };
  return BrokerMetricsSnapshotSchema.parse(snapshot);
}

export function auditPage(
  data: BrokerData,
  organizationId: string,
  query: AuditPageQuery,
): AuditPage {
  const jobIds = new Set(query.incidentId ? data.jobs
    .filter((job) => job.organizationId === organizationId && job.incidentId === query.incidentId)
    .map((job) => job.id) : []);
  const relatedIds = new Set(query.incidentId ? [
    query.incidentId,
    ...jobIds,
    ...data.approvals.filter((approval) => approval.organizationId === organizationId
      && approval.incidentId === query.incidentId).map((approval) => approval.id),
    ...data.commands.filter((command) => command.organizationId === organizationId
      && (("jobId" in command.envelope.payload.data && jobIds.has(command.envelope.payload.data.jobId))
        || ("runId" in command.envelope.payload.data && jobIds.has(command.envelope.payload.data.runId))))
      .map((command) => command.envelope.commandId),
  ] : []);
  const filtered = data.audits
    .filter((audit) =>
      audit.organizationId === organizationId
      && (!query.incidentId || relatedIds.has(audit.targetId))
      && (!query.outcome || audit.outcome === query.outcome)
      && (!query.actionPrefix || audit.action.startsWith(query.actionPrefix))
      && (!query.from || audit.at >= query.from)
      && (!query.to || audit.at <= query.to))
    .sort((left, right) =>
      right.at.localeCompare(left.at) || right.id.localeCompare(left.id));
  const start = (query.page - 1) * query.pageSize;
  return AuditPageSchema.parse({
    items: filtered.slice(start, start + query.pageSize),
    page: query.page,
    pageSize: query.pageSize,
    total: filtered.length,
  });
}

export function prometheusMetrics(metrics: BrokerMetricsSnapshot): string {
  const values: Record<string, number> = {
    faultline_connected_agents: metrics.connectedAgents,
    faultline_disconnected_agents: metrics.disconnectedAgents,
    faultline_never_reported_agents: metrics.neverReportedAgents,
    faultline_agents_total: metrics.totalAgents,
    faultline_maximum_heartbeat_age_seconds:
      metrics.maximumHeartbeatAgeSeconds,
    faultline_desired_state_drift: metrics.desiredStateDrift,
    faultline_agent_reconnects_total: metrics.agentReconnects,
    faultline_active_agent_sessions: metrics.activeSessions,
    faultline_active_websocket_sessions: metrics.websocketSessions,
    faultline_agent_session_replacements: metrics.sessionReplacements,
    faultline_investigation_queue_depth: metrics.queueDepth,
    faultline_triage_queue_depth: metrics.triageQueueDepth,
    faultline_command_queue_depth: metrics.commandQueueDepth,
    faultline_active_investigation_leases: metrics.activeInvestigationLeases,
    faultline_active_command_leases: metrics.activeCommandLeases,
    faultline_oldest_job_lease_age_seconds:
      metrics.oldestJobLeaseAgeSeconds,
    faultline_oldest_command_lease_age_seconds:
      metrics.oldestCommandLeaseAgeSeconds,
    faultline_command_retries_total: metrics.commandRetries,
    faultline_command_rejections_total: metrics.commandRejections,
    faultline_command_failures_total: metrics.commandFailures,
    faultline_command_expirations_total: metrics.commandExpirations,
    faultline_command_dead_letters_total: metrics.commandDeadLetters,
    faultline_command_latency_seconds_average:
      metrics.commandLatency.averageSeconds,
    faultline_command_latency_seconds_p95: metrics.commandLatency.p95Seconds,
    faultline_command_latency_seconds_maximum:
      metrics.commandLatency.maximumSeconds,
    faultline_first_occurrence_triage_total: metrics.firstOccurrenceTriage,
    faultline_recurrence_promotions_total: metrics.recurrencePromotions,
    faultline_fatal_promotions_total: metrics.fatalPromotions,
    faultline_possible_duplicates_total: metrics.possibleDuplicates,
    faultline_investigation_failures_total: metrics.investigationFailures,
    faultline_low_priority_cleanup_total: metrics.lowPriorityCleanup,
    faultline_retention_sweeps_total: metrics.retention.sweeps,
    faultline_retention_artifact_deletions_queued_total:
      metrics.retention.queuedArtifactDeletions,
    faultline_retention_detailed_records_pruned_total:
      metrics.retention.detailedRecordsPruned,
    faultline_retention_high_level_records_deleted_total:
      metrics.retention.highLevelRecordsDeleted,
    faultline_retention_failures_total: metrics.retention.failures,
  };
  const scalar = Object.entries(values).map(([name, value]) =>
    `# TYPE ${name} gauge\n${name} ${finite(value)}`).join("\n");
  const labels = [
    "# TYPE faultline_command_rejections_by_reason_total gauge",
    "# TYPE faultline_command_failures_by_reason_total gauge",
    "# TYPE faultline_agents_by_lifecycle gauge",
    "# TYPE faultline_agents_by_connectivity gauge",
    "# TYPE faultline_agents_by_health gauge",
    "# TYPE faultline_agents_by_readiness gauge",
    "# TYPE faultline_agents_by_configuration gauge",
    ...metrics.rejectionReasons.map(({ code, count }) =>
      `faultline_command_rejections_by_reason_total{reason="${code}"} ${count}`),
    ...metrics.failureReasons.map(({ code, count }) =>
      `faultline_command_failures_by_reason_total{reason="${code}"} ${count}`),
    ...stateMetric(
      "faultline_agents_by_lifecycle",
      metrics.agentStates.lifecycle,
    ),
    ...stateMetric(
      "faultline_agents_by_connectivity",
      metrics.agentStates.connectivity,
    ),
    ...stateMetric("faultline_agents_by_health", metrics.agentStates.health),
    ...stateMetric(
      "faultline_agents_by_readiness",
      metrics.agentStates.readiness,
    ),
    ...stateMetric(
      "faultline_agents_by_configuration",
      metrics.agentStates.configuration,
    ),
  ];
  return `${scalar}\n${labels.join("\n")}\n`;
}

function latencySummary(values: readonly number[]) {
  return {
    samples: values.length,
    averageSeconds: average(values),
    p95Seconds: percentile(values, 0.95),
    maximumSeconds: values.length ? values[values.length - 1]! : 0,
  };
}

function average(values: readonly number[]): number {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : 0;
}

function percentile(values: readonly number[], fraction: number): number {
  if (!values.length) return 0;
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)] ?? 0;
}

function oldestAge(values: readonly number[], now: number): number {
  return values.length
    ? Math.max(0, Math.round((now - Math.min(...values)) / 1_000))
    : 0;
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function reasonCounts(
  commands: readonly CommandRecord[],
  fallback: CommandOutcomeCode,
) {
  const counts = new Map<CommandOutcomeCode, number>();
  for (const command of commands) {
    const code = command.outcomeCode ?? stateOutcome(command) ?? fallback;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, count]) => ({ code, count }));
}

function stateOutcome(
  command: CommandRecord,
): CommandOutcomeCode | undefined {
  if (command.state === "rejected") return "agent-rejected";
  if (command.state === "failed") return "execution-failed";
  if (command.state === "expired") return "expired";
  if (command.state === "dead-letter") return "dead-letter";
  return undefined;
}

function sumAuditCount(
  audits: BrokerData["audits"],
  key: "queuedArtifactDeletions"
    | "detailedRecordsPruned"
    | "highLevelRecordsDeleted",
): number {
  return audits.reduce(
    (sum, audit) => sum + (audit.counts?.[key] ?? 0),
    0,
  );
}

function countStates<T extends string>(
  values: readonly T[],
): Array<{ state: T; count: number }> {
  const counts = new Map<T, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([state, count]) => ({ state, count }));
}

function stateMetric(
  name: string,
  values: ReadonlyArray<{ state: string; count: number }>,
): string[] {
  return values.map(({ state, count }) =>
    `${name}{state="${state}"} ${count}`);
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}
