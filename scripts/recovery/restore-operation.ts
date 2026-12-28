import { resolve } from "node:path";
import {
  replaceArtifactRoot,
  validateArtifactArchive,
} from "./artifact-archive.js";
import {
  loadRecoveryConfiguration,
  pathIsInside,
  samePath,
} from "./configuration.js";
import {
  parseRecoveryManifest,
  recoveryMember,
  verifyRecoveryFiles,
  type RecoveryManifest,
} from "./manifest.js";
import {
  CliPostgresRecoveryTools,
  type PostgresRecoveryTools,
} from "./postgres-tools.js";
import {
  readRecoveryManifest,
  runBackupOperation,
} from "./backup-operation.js";

export interface RestoreOperationOptions {
  source: string;
  rollbackOutput: string;
  expectedDatabase: string;
  expectedArtifactRoot?: string;
  confirmedOverwrite: boolean;
  healthUrl?: string;
  environment?: NodeJS.ProcessEnv;
  cwd?: string;
  postgres?: PostgresRecoveryTools;
  fetcher?: typeof fetch;
}

export interface RestoreOperationResult {
  sourceManifest: RecoveryManifest;
  rollbackOutput: string;
}

export async function runRestoreOperation(
  options: RestoreOperationOptions,
): Promise<RestoreOperationResult> {
  if (!options.confirmedOverwrite) {
    throw new Error(
      "Restore refused. Explicit overwrite confirmation is required.",
    );
  }
  const cwd = resolve(options.cwd ?? process.cwd());
  const environment = options.environment ?? process.env;
  const configuration = await loadRecoveryConfiguration(environment, cwd);
  const source = resolve(cwd, options.source);
  const manifest = parseRecoveryManifest(await readRecoveryManifest(source));
  await verifyRecoveryFiles(source, manifest);
  if (configuration.databaseName !== options.expectedDatabase
    || manifest.database.databaseName !== options.expectedDatabase) {
    throw new Error("Restore database identity confirmation does not match.");
  }
  if (configuration.artifacts.mode !== manifest.artifacts.mode) {
    throw new Error("Restore artifact-storage mode does not match this installation.");
  }
  if (configuration.artifacts.mode === "external-versioned-object-store"
    && manifest.artifacts.mode === "external-versioned-object-store"
    && configuration.artifacts.boundaryHash !== manifest.artifacts.boundaryHash) {
    throw new Error("Restore object-storage boundary does not match this installation.");
  }
  if (configuration.artifacts.mode === "local-archive") {
    const expected = options.expectedArtifactRoot;
    if (!expected || !samePath(configuration.artifacts.root, expected)) {
      throw new Error("Restore artifact-root confirmation does not match.");
    }
    if (samePath(configuration.artifacts.root, source)
      || pathIsInside(configuration.artifacts.root, source)) {
      throw new Error("Restore source cannot be inside the artifact root.");
    }
    await validateArtifactArchive(recoveryMember(source, "artifacts.tgz"));
  }
  const rollbackOutput = resolve(cwd, options.rollbackOutput);
  if (samePath(source, rollbackOutput)) {
    throw new Error("Restore source and rollback output must be different.");
  }
  if (pathIsInside(source, rollbackOutput)) {
    throw new Error("Restore rollback output cannot be inside the source backup.");
  }
  if (configuration.artifacts.mode === "local-archive"
    && (samePath(configuration.artifacts.root, rollbackOutput)
      || pathIsInside(configuration.artifacts.root, rollbackOutput))) {
    throw new Error("Restore rollback output cannot be inside the artifact root.");
  }
  const postgres = options.postgres
    ?? new CliPostgresRecoveryTools(environment);
  await runBackupOperation({
    output: rollbackOutput,
    environment,
    cwd,
    postgres,
  });

  let databaseChanged = false;
  let artifacts: Awaited<ReturnType<typeof replaceArtifactRoot>> | undefined;
  try {
    await postgres.restore(
      configuration.databaseUrl,
      recoveryMember(source, "database.dump"),
    );
    databaseChanged = true;
    if (configuration.artifacts.mode === "local-archive") {
      artifacts = await replaceArtifactRoot(
        recoveryMember(source, "artifacts.tgz"),
        configuration.artifacts.root,
      );
    }
    await postgres.verify(configuration.databaseUrl);
    if (options.healthUrl) {
      await verifyBrokerHealth(options.healthUrl, options.fetcher ?? fetch);
    }
    await artifacts?.commit();
    return { sourceManifest: manifest, rollbackOutput };
  } catch (error) {
    const rollbackErrors: string[] = [];
    try {
      await artifacts?.rollback();
    } catch (rollbackError) {
      rollbackErrors.push(message(rollbackError));
    }
    if (databaseChanged) {
      try {
        await postgres.restore(
          configuration.databaseUrl,
          recoveryMember(rollbackOutput, "database.dump"),
        );
        await postgres.verify(configuration.databaseUrl);
      } catch (rollbackError) {
        rollbackErrors.push(message(rollbackError));
      }
    }
    const mutationCommitted = databaseChanged || Boolean(artifacts);
    const suffix = rollbackErrors.length
      ? ` Automatic rollback also failed: ${rollbackErrors.join(" ")}`
      : mutationCommitted
        ? " The pre-restore state was restored automatically."
        : " No target mutation was committed.";
    throw new Error(`Faultline restore failed: ${message(error)}${suffix}`);
  }
}

async function verifyBrokerHealth(
  value: string,
  fetcher: typeof fetch,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Post-restore health URL is invalid.");
  }
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Post-restore health URL must use HTTPS or loopback HTTP.");
  }
  const response = await fetcher(url, {
    method: "GET",
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Post-restore broker health returned HTTP ${response.status}.`);
  }
  const payload = await response.json() as {
    service?: unknown;
    status?: unknown;
  };
  if (payload.service !== "broker" || payload.status !== "online") {
    throw new Error("Post-restore broker health response is invalid.");
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
