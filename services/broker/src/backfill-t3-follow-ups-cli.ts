import { readFile } from "node:fs/promises";
import { OrganizationIdSchema, safeErrorMessage } from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import { createArtifactStorage } from "./artifact-storage.js";

// Rebuild older missing counters from Hub archives. Default is a read-only preview.
let backend: PostgresStateBackend | undefined;
try {
  const args = process.argv.slice(2);
  const execute = args.includes("--execute");
  const values = args.filter((arg) => arg !== "--execute");
  if (values.length !== 2 || values[0] !== "--organization-id") throw new Error("Use --organization-id <id> [--execute].");
  const organizationId = OrganizationIdSchema.parse(values[1]);
  const databaseUrl = process.env.DATABASE_URL?.trim() || (process.env.DATABASE_URL_FILE
    ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim() : undefined);
  if (!databaseUrl) throw new Error("DATABASE_URL or DATABASE_URL_FILE is required.");
  backend = new PostgresStateBackend(databaseUrl);
  const storage = createArtifactStorage(process.cwd());
  const changes = await new BrokerStore(backend).backfillT3FollowUps(organizationId, (key) => storage.get(key), execute);
  process.stdout.write(`${JSON.stringify({ organizationId, executed: execute, jobs: changes.length, changes }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${safeErrorMessage(error, "Transcript follow-up recovery failed.")}\n`);
  process.exitCode = 1;
} finally { await backend?.close(); }
