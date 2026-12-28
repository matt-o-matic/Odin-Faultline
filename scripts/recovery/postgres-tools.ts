import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseDatabaseUrl } from "./configuration.js";

const execute = promisify(execFile);

export interface PostgresRecoveryTools {
  dump(databaseUrl: string, output: string): Promise<void>;
  restore(databaseUrl: string, input: string): Promise<void>;
  verify(databaseUrl: string): Promise<void>;
}

export class CliPostgresRecoveryTools implements PostgresRecoveryTools {
  constructor(
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly binaryDirectory?: string,
  ) {}

  async dump(databaseUrl: string, output: string): Promise<void> {
    await this.run("pg_dump", [
      "--format=custom",
      "--compress=9",
      "--no-owner",
      "--no-privileges",
      "--enable-row-security",
      `--file=${output}`,
    ], databaseUrl, 30 * 60_000);
  }

  async restore(databaseUrl: string, input: string): Promise<void> {
    const { databaseName } = parseDatabaseUrl(databaseUrl);
    await this.run("pg_restore", [
      "--clean",
      "--if-exists",
      "--no-owner",
      "--no-privileges",
      "--exit-on-error",
      "--single-transaction",
      `--dbname=${databaseName}`,
      input,
    ], databaseUrl, 30 * 60_000);
  }

  async verify(databaseUrl: string): Promise<void> {
    const result = await this.run("psql", [
      "--no-psqlrc",
      "--tuples-only",
      "--no-align",
      "--set",
      "ON_ERROR_STOP=1",
      "--command",
      [
        "SELECT CASE WHEN",
        "to_regclass('faultline_schema_migrations') IS NOT NULL",
        "AND to_regclass('faultline_incidents') IS NOT NULL",
        "AND to_regclass('faultline_jobs') IS NOT NULL",
        "AND to_regclass('faultline_commands') IS NOT NULL",
        "AND to_regclass('faultline_approvals') IS NOT NULL",
        "AND to_regclass('faultline_desired_states') IS NOT NULL",
        "AND to_regclass('faultline_artifacts') IS NOT NULL",
        "AND to_regclass('faultline_portal_sessions') IS NOT NULL",
        "THEN 'faultline-recovery-ok' ELSE 'faultline-recovery-invalid' END",
      ].join(" "),
    ], databaseUrl, 60_000);
    if (result.stdout.trim() !== "faultline-recovery-ok") {
      throw new Error("Restored PostgreSQL state failed the Faultline structural health check.");
    }
  }

  private async run(
    command: "pg_dump" | "pg_restore" | "psql",
    args: string[],
    databaseUrl: string,
    timeout: number,
  ): Promise<{ stdout: string; stderr: string }> {
    return execute(
      this.binaryDirectory ? join(this.binaryDirectory, command) : command,
      args,
      {
        env: postgresEnvironment(databaseUrl, this.environment),
        windowsHide: true,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
  }
}

export function postgresEnvironment(
  value: string,
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const { url, databaseName } = parseDatabaseUrl(value);
  const environment: NodeJS.ProcessEnv = {
    PATH: source.PATH,
    Path: source.Path,
    PATHEXT: source.PATHEXT,
    SystemRoot: source.SystemRoot,
    ComSpec: source.ComSpec,
    TEMP: source.TEMP,
    TMP: source.TMP,
    LANG: source.LANG,
    LC_ALL: source.LC_ALL,
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: databaseName,
    PGAPPNAME: "faultline-recovery",
    PGOPTIONS: "-c faultline.organization_id=*",
  };
  for (const [parameter, variable] of [
    ["sslmode", "PGSSLMODE"],
    ["sslrootcert", "PGSSLROOTCERT"],
    ["sslcert", "PGSSLCERT"],
    ["sslkey", "PGSSLKEY"],
  ] as const) {
    const setting = url.searchParams.get(parameter);
    if (setting) environment[variable] = setting;
  }
  return environment;
}
