import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, parse, resolve } from "node:path";
import { safeDatabaseName } from "./manifest.js";

export interface RecoveryConfiguration {
  databaseUrl: string;
  databaseName: string;
  artifacts:
    | {
        mode: "local-archive";
        root: string;
      }
    | {
        mode: "external-versioned-object-store";
        boundaryHash: string;
      };
}

export async function loadRecoveryConfiguration(
  environment: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): Promise<RecoveryConfiguration> {
  assertProductionRecoveryEnvironment(environment);
  const databaseUrl = await configuredDatabaseUrl(environment, cwd);
  const parsed = parseDatabaseUrl(databaseUrl);
  const bucket = environment.FAULTLINE_OBJECT_BUCKET?.trim();
  if (bucket) {
    return {
      databaseUrl,
      databaseName: parsed.databaseName,
      artifacts: {
        mode: "external-versioned-object-store",
        boundaryHash: createHash("sha256").update(bucket).digest("hex"),
      },
    };
  }
  const root = resolve(cwd, environment.FAULTLINE_ARTIFACT_DIR ?? "data/artifacts");
  assertSafeOwnedDirectory(root, "artifact root");
  return {
    databaseUrl,
    databaseName: parsed.databaseName,
    artifacts: { mode: "local-archive", root },
  };
}

export function assertProductionRecoveryEnvironment(
  environment: NodeJS.ProcessEnv,
): void {
  if (environment.NODE_ENV !== "production") {
    throw new Error("Recovery operations require NODE_ENV=production.");
  }
  if (truthy(environment.FAULTLINE_COMPATIBILITY_MODE)
    || environment.FAULTLINE_DATA_FILE?.trim()) {
    throw new Error("Recovery operations refuse compatibility/file state.");
  }
  const direct = environment.DATABASE_URL?.trim();
  const file = environment.DATABASE_URL_FILE?.trim();
  if ((!direct && !file) || (direct && file)) {
    throw new Error("Configure exactly one of DATABASE_URL or DATABASE_URL_FILE for recovery.");
  }
}

export function parseDatabaseUrl(value: string): {
  databaseName: string;
  url: URL;
} {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The configured PostgreSQL connection URL is invalid.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("Recovery requires a PostgreSQL connection URL.");
  }
  if (!url.username || !url.pathname.replace(/^\//, "")) {
    throw new Error("The PostgreSQL URL must identify a user and database.");
  }
  return {
    databaseName: safeDatabaseName(
      decodeURIComponent(url.pathname.replace(/^\//, "")),
    ),
    url,
  };
}

export function assertSafeOwnedDirectory(path: string, label: string): void {
  const resolved = resolve(path);
  const root = parse(resolved).root;
  if (resolved === root || dirname(resolved) === root) {
    throw new Error(`Refusing unsafe ${label}.`);
  }
}

export function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

export function pathIsInside(parent: string, candidate: string): boolean {
  const root = withSeparator(resolve(parent));
  const target = resolve(candidate);
  return process.platform === "win32"
    ? target.toLowerCase().startsWith(root.toLowerCase())
    : target.startsWith(root);
}

async function configuredDatabaseUrl(
  environment: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string> {
  const direct = environment.DATABASE_URL?.trim();
  if (direct) return direct;
  const file = resolve(cwd, environment.DATABASE_URL_FILE!.trim());
  const value = (await readFile(file, "utf8")).trim();
  if (!value) {
    throw new Error("DATABASE_URL_FILE is empty.");
  }
  return value;
}

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(
    value?.trim().toLowerCase() ?? "",
  );
}

function withSeparator(value: string): string {
  return `${value}${process.platform === "win32" ? "\\" : "/"}`;
}
