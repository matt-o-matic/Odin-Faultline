import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  OrganizationIdSchema,
  safeErrorMessage,
} from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";

let backend: PostgresStateBackend | undefined;
try {
  backend = await createBackend();
  const options = parseArguments(process.argv.slice(2));
  const store = new BrokerStore(backend);
  const current = await store.getJob(options.jobId, options.organizationId);
  if (!current) throw new Error("The requested investigation does not exist in this tenant.");

  if (!options.execute) {
    process.stdout.write(`${JSON.stringify({
      organizationId: options.organizationId,
      jobId: current.id,
      currentState: current.state,
      incidentId: current.incidentId,
    }, null, 2)}\n`);
  } else {
    if (current.state !== options.confirmState) {
      throw new Error("The confirmation state does not match the current investigation state.");
    }
    if (options.action === "revalidate") {
      const queued = await store.queueVerificationResume(
        options.organizationId,
        options.jobId,
        options.actor,
      );
      if (!queued) throw new Error("The requested investigation does not exist.");
      const now = new Date().toISOString();
      await store.createCommand(CommandEnvelopeSchema.parse({
        schemaVersion: CONTRACT_VERSION,
        commandId: `cmd_${randomUUID()}`,
        organizationId: options.organizationId,
        target: { kind: "agent", agentId: queued.stationId },
        type: "developer.investigation.revalidate",
        payload: {
          type: "developer.investigation.revalidate",
          data: { runId: queued.job.id, mode: "run" },
        },
        requestedBy: options.actor,
        requestedAt: now,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        idempotencyKey: `operator-revalidate-${queued.job.id}-${randomUUID()}`,
        correlationId: `job_${queued.job.id}`,
        traceId: `trace_${randomUUID()}`,
        approvalIds: [],
      }));
      process.stdout.write(`${JSON.stringify({
        jobId: queued.job.id,
        previousState: options.confirmState,
        state: queued.job.state,
        incidentId: queued.job.incidentId,
        action: options.action,
      }, null, 2)}\n`);
    } else {
      const retried = await store.retryJob(
        options.organizationId,
        options.jobId,
        options.actor,
      );
      if (!retried) {
        throw new Error("Only a failed, blocked, cancelled, or duplicate open investigation can be retried.");
      }
      process.stdout.write(`${JSON.stringify({
        jobId: retried.id,
        previousState: options.confirmState,
        state: retried.state,
        incidentId: retried.incidentId,
        action: options.action,
      }, null, 2)}\n`);
    }
  }
} catch (error) {
  process.stderr.write(`${safeErrorMessage(error, "Investigation retry failed.")}\n`);
  process.exitCode = 1;
} finally {
  await backend?.close();
}

async function createBackend(): Promise<PostgresStateBackend> {
  const databaseUrl = process.env.DATABASE_URL?.trim()
    || (process.env.DATABASE_URL_FILE
      ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim()
      : undefined);
  if (!databaseUrl) throw new Error("DATABASE_URL or DATABASE_URL_FILE is required.");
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
    if (!argument?.startsWith("--")) throw new Error(`Unknown retry option: ${argument}`);
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value.`);
    values.set(argument, value);
    index += 1;
  }
  const organizationId = OrganizationIdSchema.parse(values.get("--organization-id") ?? "");
  const jobId = values.get("--job-id")?.trim() ?? "";
  if (!/^job_[0-9a-f-]{36}$/i.test(jobId)) throw new Error("--job-id requires one canonical investigation ID.");
  const actor = values.get("--actor")?.trim() ?? "";
  const confirmState = values.get("--confirm-state")?.trim() ?? "";
  const action = values.get("--action")?.trim() ?? "retry";
  if (!["retry", "revalidate"].includes(action)) {
    throw new Error("--action must be retry or revalidate.");
  }
  if (execute && (!actor || !confirmState)) {
    throw new Error("--actor and --confirm-state are required with --execute.");
  }
  return {
    organizationId,
    jobId,
    actor,
    confirmState,
    execute,
    action: action as "retry" | "revalidate",
  };
}
