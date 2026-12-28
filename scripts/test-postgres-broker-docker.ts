import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const root = resolve(".");
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const container = `faultline-postgres-test-${suffix}`;
const volume = `faultline-postgres-test-${suffix}`;
const postgresImage = "postgres:17-alpine";
const adminUser = "faultline_test_admin";
const adminPassword = `faultline-admin-${suffix}`;
const databaseUser = "faultline_test_app";
const databaseName = "faultline_test";
const databasePassword = `faultline-app-${suffix}`;

assertDisposableName(container);
assertDisposableName(volume);

try {
  await run("docker", [
    "run",
    "--detach",
    "--name",
    container,
    "--mount",
    `type=volume,source=${volume},target=/var/lib/postgresql/data`,
    "--publish",
    "127.0.0.1::5432",
    "--env",
    `POSTGRES_USER=${adminUser}`,
    "--env",
    `POSTGRES_PASSWORD=${adminPassword}`,
    "--env",
    "POSTGRES_DB=postgres",
    postgresImage,
  ]);
  await waitForPostgres();
  await provisionApplicationRole();
  const mapping = (await capture("docker", ["port", container, "5432/tcp"])).output.trim();
  const port = Number(mapping.slice(mapping.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Docker returned an invalid PostgreSQL port mapping: ${mapping}`);
  }
  // Every test file gated on FAULTLINE_TEST_DATABASE_URL runs here, each in a
  // fresh database, so none can drift unnoticed while `npm run check` skips it.
  const testFiles = (await capture("git", ["grep", "-l", "FAULTLINE_TEST_DATABASE_URL", "--", "*.test.ts"]))
    .output.split("\n").map((line) => line.trim()).filter(Boolean).sort();
  if (!testFiles.length) throw new Error("Found no PostgreSQL-gated test files.");
  for (const [index, file] of testFiles.entries()) {
    const database = `${databaseName}_${index}`;
    await createApplicationDatabase(database);
    await run(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "run", file], {
      FAULTLINE_TEST_DATABASE_URL: `postgresql://${databaseUser}:${databasePassword}@127.0.0.1:${port}/${database}`,
    });
  }
  process.stdout.write([
    "",
    "Disposable PostgreSQL broker verification passed:",
    `- isolated container and volume suffix: ${suffix}`,
    ...testFiles.map((file) => `- ${file}`),
    "",
  ].join("\n"));
} finally {
  await run("docker", ["rm", "--force", container], undefined, true, false);
  await run("docker", ["volume", "rm", "--force", volume], undefined, true, false);
  await assertRemoved();
}

async function waitForPostgres(): Promise<void> {
  const deadline = Date.now() + 120_000;
  let consecutiveReadyChecks = 0;
  while (Date.now() < deadline) {
    const result = await capture("docker", [
      "exec",
      container,
      "pg_isready",
      "--username",
      adminUser,
      "--dbname",
      "postgres",
    ], true);
    consecutiveReadyChecks = result.exitCode === 0 ? consecutiveReadyChecks + 1 : 0;
    if (consecutiveReadyChecks >= 3) return;
    await delay(250);
  }
  const logs = await capture("docker", ["logs", container], true);
  throw new Error(`Disposable PostgreSQL did not become ready.\n${logs.output.slice(-8_000)}`);
}

async function provisionApplicationRole(): Promise<void> {
  await adminSql(`CREATE ROLE ${databaseUser} LOGIN PASSWORD '${databasePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
}

async function createApplicationDatabase(database: string): Promise<void> {
  await adminSql(`CREATE DATABASE ${database} OWNER ${databaseUser}`);
}

async function adminSql(command: string): Promise<void> {
  await run("docker", [
    "exec",
    container,
    "psql",
    "--username",
    adminUser,
    "--dbname",
    "postgres",
    "--set",
    "ON_ERROR_STOP=1",
    "--command",
    command,
  ], undefined, false, false);
}

async function assertRemoved(): Promise<void> {
  const containers = await capture("docker", [
    "ps",
    "--all",
    "--filter",
    `name=^/${container}$`,
    "--format",
    "{{.Names}}",
  ], true);
  const volumes = await capture("docker", [
    "volume",
    "ls",
    "--filter",
    `name=^${volume}$`,
    "--format",
    "{{.Name}}",
  ], true);
  if (containers.output.trim() || volumes.output.trim()) {
    throw new Error(`Disposable PostgreSQL cleanup was incomplete for suffix ${suffix}.`);
  }
}

async function run(
  command: string,
  args: string[],
  extraEnvironment?: NodeJS.ProcessEnv,
  ignoreFailure = false,
  inherit = true,
): Promise<void> {
  const result = await capture(command, args, ignoreFailure, extraEnvironment, inherit);
  if (result.exitCode !== 0 && !ignoreFailure) {
    throw new Error(`${command} ${args[0] ?? ""} exited with ${result.exitCode}.`);
  }
}

async function capture(
  command: string,
  args: string[],
  ignoreFailure = false,
  extraEnvironment?: NodeJS.ProcessEnv,
  inherit = false,
): Promise<{ exitCode: number; output: string }> {
  let output = "";
  const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, ...extraEnvironment },
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!inherit) {
      child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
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
  if (!/^faultline-postgres-test-[a-f0-9]{12}$/.test(value)) {
    throw new Error(`Refusing to manage an unsafe Docker resource name: ${value}`);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
