import { readFile } from "node:fs/promises";
import { posix, resolve } from "node:path";

export interface DeploymentProfile {
  schemaVersion: 1;
  id: string;
  ssh: {
    target: string;
    user: string;
    host: string;
  };
  domain: string;
  publicOrigin: string;
  initialAdministratorEmail: string;
  certificateAccountEmail: string;
  database: {
    name: string;
    role: string;
  };
  paths: {
    applicationRoot: string;
    releaseRoot: string;
    stagingRoot: string;
    dataRoot: string;
    configurationRoot: string;
    backupRoot: string;
    remoteUpdater: string;
  };
}

const supportedProfiles = new Map([
  [
    "odin-production",
    resolve("deploy/ubuntu/odin-production.profile.json"),
  ],
] as const);

const requiredOwnedPaths = {
  applicationRoot: "/opt/faultline",
  releaseRoot: "/opt/faultline/releases",
  stagingRoot: "/opt/faultline/staging",
  dataRoot: "/var/lib/faultline",
  configurationRoot: "/etc/faultline",
  backupRoot: "/var/backups/faultline",
  remoteUpdater: "/opt/faultline/bin/update.sh",
} as const;

export async function loadDeploymentProfile(
  id: string,
): Promise<DeploymentProfile> {
  const path = supportedProfiles.get(id as "odin-production");
  if (!path) {
    throw new Error(`Unsupported deployment profile: ${safeLabel(id)}.`);
  }
  const profile = JSON.parse(await readFile(path, "utf8")) as unknown;
  assertDeploymentProfile(profile);
  return profile;
}

export function assertDeploymentProfile(
  value: unknown,
): asserts value is DeploymentProfile {
  const profile = record(value, "deployment profile");
  if (profile.schemaVersion !== 1 || profile.id !== "odin-production") {
    throw new Error("The deployment profile identity or schema is unsupported.");
  }
  const ssh = record(profile.ssh, "SSH profile");
  assertExact(ssh.target, "ubuntu@hub.example.com", "SSH target");
  assertExact(ssh.user, "ubuntu", "SSH user");
  assertExact(ssh.host, "hub.example.com", "SSH host");
  assertExact(profile.domain, "faultline.example.com", "public domain");
  assertExact(
    profile.publicOrigin,
    "https://faultline.example.com",
    "public origin",
  );
  assertExact(
    profile.initialAdministratorEmail,
    "admin@example.com",
    "initial administrator email",
  );
  assertExact(
    profile.certificateAccountEmail,
    "admin@example.com",
    "certificate account email",
  );

  const database = record(profile.database, "database profile");
  assertIdentifier(database.name, "faultline", "database name");
  assertIdentifier(database.role, "faultline", "database role");

  const paths = record(profile.paths, "remote path profile");
  for (const [name, expected] of Object.entries(requiredOwnedPaths)) {
    const path = paths[name];
    assertRemotePath(path, name);
    assertExact(path, expected, `remote ${name}`);
  }
  assertChild(
    paths.applicationRoot as string,
    paths.releaseRoot as string,
    "release root",
  );
  assertChild(
    paths.applicationRoot as string,
    paths.stagingRoot as string,
    "staging root",
  );
  assertChild(
    paths.applicationRoot as string,
    paths.remoteUpdater as string,
    "remote updater",
  );
}

export function assertRemotePath(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string"
    || !value.startsWith("/")
    || value.includes("\0")
    || posix.normalize(value) !== value
    || !/^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(value)) {
    throw new Error(`The ${label} must be a canonical absolute POSIX path.`);
  }
  if (value === "/"
    || value === "/root"
    || value.startsWith("/root/")
    || value === "/home"
    || value.startsWith("/home/")) {
    throw new Error(`The ${label} cannot target a root or home directory.`);
  }
}

function assertChild(parent: string, child: string, label: string): void {
  if (!child.startsWith(`${parent}/`) || child === parent) {
    throw new Error(`The ${label} is outside the Faultline application root.`);
  }
}

function assertIdentifier(
  value: unknown,
  expected: string,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,62}$/u.test(value)) {
    throw new Error(`The ${label} is not a safe PostgreSQL identifier.`);
  }
  assertExact(value, expected, label);
}

function assertExact(
  value: unknown,
  expected: string,
  label: string,
): asserts value is string {
  if (value !== expected) {
    throw new Error(`The ${label} is not approved by this deployment profile.`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`The ${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function safeLabel(value: string): string {
  return /^[A-Za-z0-9._-]{1,80}$/u.test(value) ? value : "invalid";
}
