import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  archiveArtifactRoot,
  validateArtifactArchive,
} from "./artifact-archive.js";
import {
  loadRecoveryConfiguration,
  pathIsInside,
  samePath,
  type RecoveryConfiguration,
} from "./configuration.js";
import {
  createRecoveryManifest,
  describeRecoveryFile,
  type RecoveryFile,
  type RecoveryManifest,
} from "./manifest.js";
import {
  CliPostgresRecoveryTools,
  type PostgresRecoveryTools,
} from "./postgres-tools.js";

export interface BackupOperationOptions {
  output: string;
  environment?: NodeJS.ProcessEnv;
  cwd?: string;
  postgres?: PostgresRecoveryTools;
  now?: Date;
  backupId?: string;
}

export async function runBackupOperation(
  options: BackupOperationOptions,
): Promise<{ output: string; manifest: RecoveryManifest }> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const environment = options.environment ?? process.env;
  const configuration = await loadRecoveryConfiguration(environment, cwd);
  const output = resolve(cwd, options.output);
  if (configuration.artifacts.mode === "local-archive"
    && (samePath(configuration.artifacts.root, output)
      || pathIsInside(configuration.artifacts.root, output))) {
    throw new Error("Backup output cannot be inside the artifact root.");
  }
  await assertAbsent(output, "Backup output");
  await mkdir(dirname(output), { recursive: true });
  const staging = join(
    dirname(output),
    `.${basename(output)}.partial-${randomUUID()}`,
  );
  await assertAbsent(staging, "Backup staging output");
  await mkdir(staging, { recursive: false, mode: 0o700 });
  try {
    const files = await captureBackup(
      staging,
      configuration,
      options.postgres ?? new CliPostgresRecoveryTools(environment),
    );
    const manifest = createRecoveryManifest({
      databaseName: configuration.databaseName,
      artifacts: configuration.artifacts.mode === "local-archive"
        ? { mode: "local-archive" }
        : {
            mode: "external-versioned-object-store",
            boundaryHash: configuration.artifacts.boundaryHash,
          },
      files,
      createdAt: options.now,
      backupId: options.backupId,
    });
    await writeFile(
      resolve(staging, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    await assertAbsent(output, "Backup output");
    await rename(staging, output);
    return { output, manifest };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function readRecoveryManifest(
  source: string,
): Promise<unknown> {
  return JSON.parse(await readFile(resolve(source, "manifest.json"), "utf8"));
}

async function captureBackup(
  staging: string,
  configuration: RecoveryConfiguration,
  postgres: PostgresRecoveryTools,
): Promise<RecoveryFile[]> {
  const databaseFile = resolve(staging, "database.dump");
  await postgres.dump(configuration.databaseUrl, databaseFile);
  const files: RecoveryFile[] = [
    await describeRecoveryFile(
      databaseFile,
      "database.dump",
      "postgresql-dump",
    ),
  ];
  if (configuration.artifacts.mode === "local-archive") {
    const archive = resolve(staging, "artifacts.tgz");
    await archiveArtifactRoot(configuration.artifacts.root, archive);
    await validateArtifactArchive(archive);
    files.push(await describeRecoveryFile(
      archive,
      "artifacts.tgz",
      "artifact-archive",
    ));
  }
  return files;
}

async function assertAbsent(path: string, label: string): Promise<void> {
  const existing = await stat(path).then(() => true, () => false);
  if (existing) throw new Error(`${label} already exists.`);
}
