import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const root = resolve(".");
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const image = `faultline-scale-test:${suffix}`;
const postgresContainer = `faultline-scale-postgres-${suffix}`;
const drillContainer = `faultline-scale-drill-${suffix}`;
const network = `faultline-scale-test-${suffix}`;
const databaseVolume = `faultline-scale-database-${suffix}`;
const postgresImage = "postgres:17-alpine";
const adminUser = "faultline_scale_admin";
const adminPassword = `admin-${suffix}`;
const applicationUser = "faultline_scale_app";
const applicationPassword = `application-${suffix}`;
const databaseName = "faultline_scale_test";

for (const value of [
  postgresContainer,
  drillContainer,
  network,
  databaseVolume,
]) assertDisposableName(value);

try {
  await run("docker", ["network", "create", network]);
  await run("docker", [
    "run",
    "--detach",
    "--name",
    postgresContainer,
    "--network",
    network,
    "--network-alias",
    "postgres",
    "--mount",
    `type=volume,source=${databaseVolume},target=/var/lib/postgresql/data`,
    "--env",
    `POSTGRES_USER=${adminUser}`,
    "--env",
    `POSTGRES_PASSWORD=${adminPassword}`,
    "--env",
    "POSTGRES_DB=postgres",
    postgresImage,
  ]);
  await waitForPostgres();
  await provisionDatabase();
  await run("docker", [
    "build",
    "--file",
    "scripts/docker/scale.Dockerfile",
    "--tag",
    image,
    ".",
  ]);
  const databaseUrl =
    `postgresql://${applicationUser}:${applicationPassword}`
    + `@postgres:5432/${databaseName}`;
  await run("docker", [
    "run",
    "--name",
    drillContainer,
    "--network",
    network,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,exec,nosuid,nodev,size=1024m",
    "--env",
    `DATABASE_URL=${databaseUrl}`,
    "--env",
    "HOME=/tmp",
    image,
  ]);
  process.stdout.write(
    `Disposable scale resources used exact suffix ${suffix}.\n`,
  );
} finally {
  await run("docker", ["rm", "--force", drillContainer], true);
  await run("docker", ["rm", "--force", postgresContainer], true);
  await run("docker", ["volume", "rm", "--force", databaseVolume], true);
  await run("docker", ["network", "rm", network], true);
  await run("docker", ["image", "rm", "--force", image], true);
  await assertRemoved();
}

async function waitForPostgres(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let ready = 0;
  while (Date.now() < deadline) {
    const result = await capture("docker", [
      "exec",
      postgresContainer,
      "pg_isready",
      "--username",
      adminUser,
      "--dbname",
      "postgres",
    ], true);
    ready = result.exitCode === 0 ? ready + 1 : 0;
    if (ready >= 3) return;
    await delay(250);
  }
  throw new Error("Disposable scale PostgreSQL did not become ready.");
}

async function provisionDatabase(): Promise<void> {
  await psql(
    `CREATE ROLE ${applicationUser} LOGIN PASSWORD '${applicationPassword}' `
    + "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS",
  );
  await psql(`CREATE DATABASE ${databaseName} OWNER ${applicationUser}`);
}

async function psql(command: string): Promise<void> {
  await run("docker", [
    "exec",
    postgresContainer,
    "psql",
    "--username",
    adminUser,
    "--dbname",
    "postgres",
    "--set",
    "ON_ERROR_STOP=1",
    "--command",
    command,
  ], false, false);
}

async function assertRemoved(): Promise<void> {
  const checks = await Promise.all([
    capture("docker", [
      "ps",
      "--all",
      "--filter",
      `name=^/${postgresContainer}$`,
      "--filter",
      `name=^/${drillContainer}$`,
      "--format",
      "{{.Names}}",
    ], true),
    capture("docker", [
      "volume",
      "ls",
      "--filter",
      `name=^${databaseVolume}$`,
      "--format",
      "{{.Name}}",
    ], true),
    capture("docker", [
      "network",
      "ls",
      "--filter",
      `name=^${network}$`,
      "--format",
      "{{.Name}}",
    ], true),
    capture("docker", [
      "images",
      image,
      "--format",
      "{{.Repository}}:{{.Tag}}",
    ], true),
  ]);
  if (checks.some((check) => check.output.trim())) {
    throw new Error(
      `Disposable scale cleanup was incomplete for suffix ${suffix}.`,
    );
  }
}

async function run(
  command: string,
  args: string[],
  ignoreFailure = false,
  inherit = true,
): Promise<void> {
  const result = await capture(command, args, ignoreFailure, inherit);
  if (result.exitCode !== 0 && !ignoreFailure) {
    throw new Error(`${command} ${args[0] ?? ""} exited with ${result.exitCode}.`);
  }
}

async function capture(
  command: string,
  args: string[],
  ignoreFailure = false,
  inherit = false,
): Promise<{ exitCode: number; output: string }> {
  let output = "";
  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    const child = spawn(command, args, {
      cwd: root,
      env: process.env,
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!inherit) {
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    }
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  if (exitCode !== 0 && !ignoreFailure) {
    if (output) process.stderr.write(output);
    throw new Error(`${command} ${args[0] ?? ""} exited with ${exitCode}.`);
  }
  return { exitCode, output };
}

function assertDisposableName(value: string): void {
  if (!/^faultline-scale-(?:postgres|drill|test|database)-[a-f0-9]{12}$/.test(value)) {
    throw new Error(`Refusing to manage an unsafe Docker resource: ${value}`);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(
    resolveDelay,
    milliseconds,
  ));
}
