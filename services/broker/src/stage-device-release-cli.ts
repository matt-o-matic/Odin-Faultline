import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  AgentIdSchema,
  AgentReleaseCanaryRequestSchema,
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  OrganizationIdSchema,
  safeErrorMessage,
} from "@faultline/contracts";
import { agentConfigurationChanged } from "./agent-configuration-relevance.js";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";

let backend: PostgresStateBackend | undefined;
try {
  backend = await createBackend();
  const input = parseArguments(process.argv.slice(2));
  const store = new BrokerStore(backend);
  const current = await store.getRepositoryDesiredState(input.organizationId);
  const agents = await store.listAgents(input.organizationId);
  const canary = agents.find((agent) =>
    agent.id === input.canaryAgentId
    && agent.type === "developer"
    && agent.status === "active");
  if (!canary) {
    throw new Error("The canary must be an active developer station in this tenant.");
  }
  const targetAgentIds = agents
    .filter((agent) =>
      agent.status === "active"
      && (canary.deviceId ? agent.deviceId === canary.deviceId : agent.id === canary.id))
    .map((agent) => agent.id)
    .sort();
  if (!input.execute) {
    process.stdout.write(`${JSON.stringify({
      organizationId: input.organizationId,
      currentRevisionId: current.revisionId,
      version: input.version,
      minimumVersion: input.minimumVersion,
      updatePolicy: input.updatePolicy,
      canaryAgentId: input.canaryAgentId,
      targetAgentIds,
    }, null, 2)}\n`);
  } else {
    if (input.confirmRevision !== current.revisionId) {
      throw new Error("The confirmation revision does not match current desired state.");
    }
    const next = await store.stageAgentRelease({
      version: input.version,
      minimumVersion: input.minimumVersion,
      updatePolicy: input.updatePolicy,
      canaryAgentId: input.canaryAgentId,
    }, input.actor, input.organizationId, input.confirmRevision);
    const targets = agents.filter((agent) =>
      agent.status === "active"
      && agentConfigurationChanged(current, next, agent));
    const commands = await store.createCommands(targets.map((agent) => {
      const type = agent.type === "monitor"
        ? "monitor.configuration.apply"
        : "developer.configuration.apply";
      return CommandEnvelopeSchema.parse({
        schemaVersion: CONTRACT_VERSION,
        commandId: `cmd_${randomUUID()}`,
        organizationId: input.organizationId,
        target: { kind: "agent", agentId: agent.id },
        type,
        payload: { type, data: { revisionId: next.revisionId } },
        requestedBy: input.actor,
        requestedAt: new Date().toISOString(),
        idempotencyKey: `configuration-${next.revisionId}-${agent.id}`,
        correlationId: `config_${next.revisionId}`,
        traceId: `trace_${randomUUID()}`,
        policyRevisionId: next.revisionId,
        approvalIds: [],
      });
    }));
    process.stdout.write(`${JSON.stringify({
      previousRevisionId: current.revisionId,
      revisionId: next.revisionId,
      commandIds: commands.map((command) => command.envelope.commandId),
      targetAgentIds: targets.map((agent) => agent.id).sort(),
    }, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Device release staging failed.")}\n`,
  );
  process.exitCode = 1;
} finally {
  await backend?.close();
}

async function createBackend(): Promise<PostgresStateBackend> {
  const databaseUrl = process.env.DATABASE_URL?.trim()
    || (process.env.DATABASE_URL_FILE
      ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim()
      : undefined);
  if (!databaseUrl) {
    throw new Error("DATABASE_URL or DATABASE_URL_FILE is required.");
  }
  return new PostgresStateBackend(databaseUrl);
}

function parseArguments(arguments_: readonly string[]) {
  const values = new Map<string, string>();
  let execute = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--execute") {
      execute = true;
      continue;
    }
    if (!argument?.startsWith("--")) {
      throw new Error(`Unknown Device release staging option: ${argument}`);
    }
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }
    values.set(argument, value);
    index += 1;
  }
  const organizationId = OrganizationIdSchema.parse(
    values.get("--organization-id") ?? "",
  );
  const rollout = AgentReleaseCanaryRequestSchema.parse({
    version: values.get("--version"),
    minimumVersion: values.get("--minimum-version"),
    updatePolicy: values.get("--update-policy") ?? "drain",
    canaryAgentId: AgentIdSchema.parse(values.get("--canary-agent-id") ?? ""),
  });
  const actor = values.get("--actor")?.trim() ?? "";
  const confirmRevision = values.get("--confirm-revision")?.trim();
  if (execute && (!actor || !confirmRevision)) {
    throw new Error(
      "--actor and --confirm-revision are required with --execute.",
    );
  }
  return {
    ...rollout,
    organizationId,
    actor,
    execute,
    confirmRevision,
  };
}
