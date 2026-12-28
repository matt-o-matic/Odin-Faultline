import { readFile } from "node:fs/promises";
import {
  AgentIdSchema,
  OrganizationIdSchema,
  safeErrorMessage,
} from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import {
  applyStationExecutionLimit,
  planStationExecutionLimit,
} from "./station-limits.js";

let backend: PostgresStateBackend | undefined;
try {
  backend = await createBackend();
  const input = parseArguments(process.argv.slice(2));
  const store = new BrokerStore(backend);
  if (!input.execute) {
    const current = await store.getRepositoryDesiredState(input.organizationId);
    process.stdout.write(`${JSON.stringify({
      organizationId: input.organizationId,
      currentRevisionId: current.revisionId,
      maxExecutionMinutes: input.maxExecutionMinutes,
      changes: planStationExecutionLimit(current, input.stationIds, input.maxExecutionMinutes),
    }, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(
      await applyStationExecutionLimit(store, {
        ...input,
        confirmRevision: input.confirmRevision!,
      }),
      null,
      2,
    )}\n`);
  }
} catch (error) {
  process.stderr.write(
    `${safeErrorMessage(error, "Station limit update failed.")}\n`,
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
      throw new Error(`Unknown station limit option: ${argument}`);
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
  const stationIds = (values.get("--station-ids") ?? "")
    .split(",")
    .map((value) => AgentIdSchema.parse(value.trim()));
  // Saving the station policy enforces the schema's upper bound.
  const maxExecutionMinutes = Number(values.get("--max-execution-minutes"));
  if (!Number.isInteger(maxExecutionMinutes) || maxExecutionMinutes < 1) {
    throw new Error("--max-execution-minutes must be a positive whole number.");
  }
  const actor = values.get("--actor")?.trim() ?? "";
  const confirmRevision = values.get("--confirm-revision")?.trim();
  if (execute && (!actor || !confirmRevision)) {
    throw new Error(
      "--actor and --confirm-revision are required with --execute.",
    );
  }
  return {
    organizationId,
    stationIds,
    maxExecutionMinutes,
    actor,
    execute,
    confirmRevision,
  };
}
