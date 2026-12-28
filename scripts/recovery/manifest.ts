import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";

export type RecoveryFileKind = "postgresql-dump" | "artifact-archive";

export interface RecoveryFile {
  name: string;
  kind: RecoveryFileKind;
  sha256: string;
  bytes: number;
}

export interface RecoveryManifest {
  schemaVersion: 2;
  product: "faultline";
  backupId: string;
  createdAt: string;
  database: {
    engine: "postgresql";
    databaseName: string;
    format: "pg-custom";
  };
  artifacts:
    | {
        mode: "local-archive";
      }
    | {
        mode: "external-versioned-object-store";
        boundaryHash: string;
      };
  files: RecoveryFile[];
}

export function createRecoveryManifest(input: {
  databaseName: string;
  artifacts: RecoveryManifest["artifacts"];
  files: RecoveryFile[];
  createdAt?: Date;
  backupId?: string;
}): RecoveryManifest {
  return parseRecoveryManifest({
    schemaVersion: 2,
    product: "faultline",
    backupId: input.backupId ?? randomUUID(),
    createdAt: (input.createdAt ?? new Date()).toISOString(),
    database: {
      engine: "postgresql",
      databaseName: input.databaseName,
      format: "pg-custom",
    },
    artifacts: input.artifacts,
    files: input.files,
  });
}

export function parseRecoveryManifest(value: unknown): RecoveryManifest {
  const root = record(value, "Backup manifest");
  exactKeys(root, [
    "schemaVersion",
    "product",
    "backupId",
    "createdAt",
    "database",
    "artifacts",
    "files",
  ], "Backup manifest");
  if (root.schemaVersion !== 2 || root.product !== "faultline") {
    throw new Error("Backup manifest is not a supported Faultline recovery backup.");
  }
  const backupId = text(root.backupId, "backupId", 128);
  if (!/^[a-f0-9-]{20,128}$/i.test(backupId)) {
    throw new Error("Backup manifest backupId is invalid.");
  }
  const createdAt = text(root.createdAt, "createdAt", 64);
  if (!Number.isFinite(Date.parse(createdAt))) {
    throw new Error("Backup manifest createdAt is invalid.");
  }

  const database = record(root.database, "database");
  exactKeys(database, ["engine", "databaseName", "format"], "database");
  if (database.engine !== "postgresql" || database.format !== "pg-custom") {
    throw new Error("Backup database format is unsupported.");
  }
  const databaseName = safeDatabaseName(database.databaseName);

  const artifacts = record(root.artifacts, "artifacts");
  const artifactMode = artifacts.mode;
  let parsedArtifacts: RecoveryManifest["artifacts"];
  if (artifactMode === "local-archive") {
    exactKeys(artifacts, ["mode"], "artifacts");
    parsedArtifacts = { mode: artifactMode };
  } else if (artifactMode === "external-versioned-object-store") {
    exactKeys(artifacts, ["mode", "boundaryHash"], "artifacts");
    parsedArtifacts = {
      mode: artifactMode,
      boundaryHash: sha256(artifacts.boundaryHash, "artifact boundaryHash"),
    };
  } else {
    throw new Error("Backup artifact mode is unsupported.");
  }

  if (!Array.isArray(root.files)) {
    throw new Error("Backup manifest files must be an array.");
  }
  const files = root.files.map((file, index) => parseFile(file, index));
  const names = new Set(files.map((file) => file.name));
  if (names.size !== files.length) {
    throw new Error("Backup manifest contains duplicate file names.");
  }
  const databaseFiles = files.filter((file) =>
    file.kind === "postgresql-dump" && file.name === "database.dump");
  if (databaseFiles.length !== 1) {
    throw new Error("Backup manifest must contain exactly one database.dump.");
  }
  const artifactFiles = files.filter((file) =>
    file.kind === "artifact-archive" && file.name === "artifacts.tgz");
  if ((artifactMode === "local-archive" && artifactFiles.length !== 1)
    || (artifactMode !== "local-archive" && artifactFiles.length !== 0)) {
    throw new Error("Backup artifact file does not match its storage mode.");
  }
  if (files.length !== databaseFiles.length + artifactFiles.length) {
    throw new Error("Backup manifest contains an unexpected recovery file.");
  }
  return {
    schemaVersion: 2,
    product: "faultline",
    backupId,
    createdAt,
    database: {
      engine: "postgresql",
      databaseName,
      format: "pg-custom",
    },
    artifacts: parsedArtifacts,
    files,
  };
}

export async function describeRecoveryFile(
  path: string,
  name: RecoveryFile["name"],
  kind: RecoveryFileKind,
): Promise<RecoveryFile> {
  const checksum = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    checksum.update(chunk);
    bytes += chunk.length;
  }
  return {
    name,
    kind,
    sha256: checksum.digest("hex"),
    bytes,
  };
}

export async function verifyRecoveryFiles(
  source: string,
  manifest: RecoveryManifest,
): Promise<void> {
  for (const expected of manifest.files) {
    const file = recoveryMember(source, expected.name);
    const actual = await describeRecoveryFile(file, expected.name, expected.kind);
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
      throw new Error(`Backup integrity check failed for ${expected.name}.`);
    }
  }
}

export function recoveryMember(root: string, name: string): string {
  if (!/^[a-z0-9][a-z0-9.-]{0,127}$/i.test(name)) {
    throw new Error("Backup member name is unsafe.");
  }
  const normalizedRoot = resolve(root);
  const target = resolve(normalizedRoot, name);
  const prefix = `${normalizedRoot}${process.platform === "win32" ? "\\" : "/"}`;
  if (!target.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw new Error("Backup member escapes its root.");
  }
  return target;
}

export function safeDatabaseName(value: unknown): string {
  const name = text(value, "databaseName", 128);
  if (/[\u0000-\u001f\u007f/\\]/.test(name)) {
    throw new Error("Backup databaseName is unsafe.");
  }
  return name;
}

function parseFile(value: unknown, index: number): RecoveryFile {
  const file = record(value, `files[${index}]`);
  exactKeys(file, ["name", "kind", "sha256", "bytes"], `files[${index}]`);
  const name = text(file.name, `files[${index}].name`, 128);
  if (!/^[a-z0-9][a-z0-9.-]{0,127}$/i.test(name)) {
    throw new Error(`Backup files[${index}].name is unsafe.`);
  }
  const kind = file.kind;
  if (kind !== "postgresql-dump" && kind !== "artifact-archive") {
    throw new Error(`Backup files[${index}].kind is unsupported.`);
  }
  if (!Number.isSafeInteger(file.bytes) || Number(file.bytes) < 0) {
    throw new Error(`Backup files[${index}].bytes is invalid.`);
  }
  return {
    name,
    kind,
    sha256: sha256(file.sha256, `files[${index}].sha256`),
    bytes: Number(file.bytes),
  };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: string[],
  label: string,
): void {
  const extras = Object.keys(value).filter((key) => !expected.includes(key));
  const missing = expected.filter((key) => !(key in value));
  if (extras.length || missing.length) {
    throw new Error(`${label} has unexpected or missing fields.`);
  }
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new Error(`Backup ${label} is invalid.`);
  }
  return value.trim();
}

function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error(`Backup ${label} is invalid.`);
  }
  return value.toLowerCase();
}
