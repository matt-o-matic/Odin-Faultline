import { readFile } from "node:fs/promises";
import { OrganizationIdSchema, safeErrorMessage } from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import { usageByThread, type T3UsageRecord } from "./t3-usage-backfill.js";

// Records the token usage of T3 sessions that ran before stations reported
// it. Input is newline-delimited JSON from scripts/export-t3-usage.py, one
// file per station. Without --execute the command only reports the changes.
let backend: PostgresStateBackend | undefined;
try {
  const input = parseArguments(process.argv.slice(2));
  const records = (await Promise.all(input.files.map((file) => readFile(file, "utf8"))))
    .flatMap((content) => content.split("\n").filter((line) => line.trim()))
    .map((line) => JSON.parse(line) as T3UsageRecord);
  backend = await createBackend();
  const changes = await new BrokerStore(backend)
    .backfillT3Usage(input.organizationId, usageByThread(records), input.execute);
  process.stdout.write(`${JSON.stringify({
    organizationId: input.organizationId,
    executed: input.execute,
    records: records.length,
    sessions: changes.length,
    estimatedUsd: changes.reduce((total, change) => total + (change.estimatedUsd ?? 0), 0),
    changes,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${safeErrorMessage(error, "T3 usage backfill failed.")}\n`);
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
  let organizationId: string | undefined;
  const files: string[] = [];
  let execute = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--execute") {
      execute = true;
      continue;
    }
    const value = arguments_[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value.`);
    if (argument === "--organization-id") organizationId = value;
    else if (argument === "--records") files.push(value);
    else throw new Error(`Unknown T3 usage backfill option: ${argument}`);
    index += 1;
  }
  if (!files.length) throw new Error("--records is required.");
  return { organizationId: OrganizationIdSchema.parse(organizationId ?? ""), files, execute };
}
