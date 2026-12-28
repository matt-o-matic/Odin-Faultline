import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const maximumSettingsBytes = 32 * 1024;
const defaultEndpoint = "http://127.0.0.1:3773";
const allowedKeys = new Set([
  "schemaVersion",
  "serverUrl",
  "accessTokenFile",
  "projectId",
  "authRecoveryBaseDir",
]);

export interface T3LocalSettings {
  endpoint: string;
  accessTokenFile: string;
  projectId?: string;
  authRecoveryBaseDir?: string;
}

export function defaultT3LocalSettings(projectRoot: string): T3LocalSettings {
  return {
    endpoint: defaultEndpoint,
    accessTokenFile: resolve(projectRoot, "t3-access-token"),
  };
}

export async function loadT3LocalSettings(
  projectRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<T3LocalSettings> {
  const defaults = defaultT3LocalSettings(projectRoot);
  const configuredPath = environment.FAULTLINE_T3_SETTINGS_FILE?.trim();
  if (configuredPath && !isAbsolute(configuredPath)) {
    throw new Error("FAULTLINE_T3_SETTINGS_FILE must be an absolute path.");
  }
  const path = configuredPath ?? resolve(projectRoot, "t3-settings.json");
  const file = await readSettingsFile(path, Boolean(configuredPath));
  return {
    endpoint: endpoint(
      environment.T3_SERVER_URL?.trim()
        || environment.T3_URL?.trim()
        || file.serverUrl
        || defaults.endpoint,
    ),
    accessTokenFile: tokenFile(
      environment.T3_ACCESS_TOKEN_FILE?.trim()
        || file.accessTokenFile
        || defaults.accessTokenFile,
    ),
    ...optionalProjectId(
      environment.T3_PROJECT_ID?.trim() || file.projectId,
    ),
    ...optionalRecoveryBaseDir(
      environment.T3_AUTH_RECOVERY_BASE_DIR?.trim()
        || environment.T3CODE_HOME?.trim()
        || file.authRecoveryBaseDir,
    ),
  };
}

interface SettingsFile {
  serverUrl?: string;
  accessTokenFile?: string;
  projectId?: string;
  authRecoveryBaseDir?: string;
}

async function readSettingsFile(
  path: string,
  required: boolean,
): Promise<SettingsFile> {
  const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (!required && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!metadata) return {};
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("The T3 settings path must be a regular file.");
  }
  if (metadata.size > maximumSettingsBytes) {
    throw new Error("The T3 settings file exceeds 32 KiB.");
  }
  const value = JSON.parse(await readFile(path, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The T3 settings file must contain an object.");
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1
    || Object.keys(record).some((key) => !allowedKeys.has(key))) {
    throw new Error("The T3 settings schema is unsupported.");
  }
  return {
    ...optionalString(record.serverUrl, "serverUrl"),
    ...optionalString(record.accessTokenFile, "accessTokenFile"),
    ...optionalString(record.projectId, "projectId"),
    ...optionalString(record.authRecoveryBaseDir, "authRecoveryBaseDir"),
  };
}

function endpoint(value: string): string {
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol)
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash) {
    throw new Error("The T3 server URL is invalid.");
  }
  return parsed.href.replace(/\/$/u, "");
}

function tokenFile(value: string): string {
  if (!isAbsolute(value)) {
    throw new Error("The T3 access-token file must be an absolute path.");
  }
  return resolve(value);
}

function optionalProjectId(value: string | undefined): { projectId?: string } {
  if (!value) return {};
  if (value.length > 256 || /[\u0000-\u001F\u007F]/u.test(value)) {
    throw new Error("The T3 project ID is invalid.");
  }
  return { projectId: value };
}

function optionalRecoveryBaseDir(value: string | undefined): { authRecoveryBaseDir?: string } {
  if (!value) return {};
  if (!isAbsolute(value) || /[\u0000-\u001F\u007F]/u.test(value)) {
    throw new Error("The T3 authorization recovery directory must be an absolute path.");
  }
  return { authRecoveryBaseDir: resolve(value) };
}

function optionalString(
  value: unknown,
  name: keyof SettingsFile,
): Partial<SettingsFile> {
  if (value === undefined) return {};
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`The T3 ${name} setting must be a non-empty string.`);
  }
  return { [name]: value.trim() };
}
