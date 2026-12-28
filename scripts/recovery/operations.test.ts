import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBackupOperation } from "./backup-operation.js";
import type { PostgresRecoveryTools } from "./postgres-tools.js";
import { runRestoreOperation } from "./restore-operation.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("production recovery operations", () => {
  it("refuses compatibility state before creating backup output", async () => {
    const root = await fixtureRoot();
    const output = join(root, "refused-backup");
    await expect(runBackupOperation({
      output,
      cwd: root,
      environment: {
        ...environment(root),
        FAULTLINE_COMPATIBILITY_MODE: "true",
      },
      postgres: new FilePostgres(join(root, "database-state.json")),
    })).rejects.toThrow(/refuse compatibility/i);
    await expect(exists(output)).resolves.toBe(false);
  });

  it("creates an immutable, hashed, secret-free production backup", async () => {
    const root = await fixtureRoot();
    const databaseState = join(root, "database-state.json");
    const artifactRoot = join(root, "owned", "artifacts");
    const output = join(root, "backups", "first");
    await writeFile(databaseState, JSON.stringify({ version: "before" }));
    await mkdir(artifactRoot, { recursive: true });
    await writeFile(join(artifactRoot, "evidence.txt"), "artifact-before");
    const result = await runBackupOperation({
      output,
      cwd: root,
      environment: environment(root),
      postgres: new FilePostgres(databaseState),
      now: new Date("2026-07-24T12:00:00.000Z"),
      backupId: "11111111-1111-4111-8111-111111111111",
    });
    expect(result.manifest).toMatchObject({
      schemaVersion: 2,
      database: {
        engine: "postgresql",
        databaseName: "faultline_recovery_test",
      },
      artifacts: { mode: "local-archive" },
    });
    const serialized = await readFile(join(output, "manifest.json"), "utf8");
    expect(serialized).not.toContain("recovery-password");
    expect(result.manifest.files.map((file) => file.name).sort()).toEqual([
      "artifacts.tgz",
      "database.dump",
    ]);
    await expect(runBackupOperation({
      output,
      cwd: root,
      environment: environment(root),
      postgres: new FilePostgres(databaseState),
    })).rejects.toThrow(/already exists/i);
  });

  it("rolls database and artifacts back when post-restore health fails", async () => {
    const root = await fixtureRoot();
    const databaseState = join(root, "database-state.json");
    const artifactRoot = join(root, "owned", "artifacts");
    const source = join(root, "backups", "incoming");
    const rollback = join(root, "backups", "pre-restore");
    const postgres = new FilePostgres(databaseState);
    await mkdir(artifactRoot, { recursive: true });
    await writeFile(databaseState, JSON.stringify({ version: "incoming" }));
    await writeFile(join(artifactRoot, "evidence.txt"), "artifact-incoming");
    await runBackupOperation({
      output: source,
      cwd: root,
      environment: environment(root),
      postgres,
    });
    await writeFile(databaseState, JSON.stringify({ version: "current" }));
    await writeFile(join(artifactRoot, "evidence.txt"), "artifact-current");

    await expect(runRestoreOperation({
      source,
      rollbackOutput: rollback,
      expectedDatabase: "faultline_recovery_test",
      expectedArtifactRoot: artifactRoot,
      confirmedOverwrite: true,
      healthUrl: "http://127.0.0.1:9680/health",
      cwd: root,
      environment: environment(root),
      postgres,
      fetcher: async () => new Response("unhealthy", { status: 503 }),
    })).rejects.toThrow(/pre-restore state was restored automatically/i);

    expect(JSON.parse(await readFile(databaseState, "utf8")))
      .toEqual({ version: "current" });
    expect(await readFile(join(artifactRoot, "evidence.txt"), "utf8"))
      .toBe("artifact-current");
    await expect(exists(join(rollback, "manifest.json"))).resolves.toBe(true);
  });

  it("rejects tampering and mismatched ownership confirmations before rollback capture", async () => {
    const root = await fixtureRoot();
    const databaseState = join(root, "database-state.json");
    const artifactRoot = join(root, "owned", "artifacts");
    const source = join(root, "backups", "incoming");
    const rollback = join(root, "backups", "pre-restore");
    const postgres = new FilePostgres(databaseState);
    await mkdir(artifactRoot, { recursive: true });
    await writeFile(databaseState, "{}");
    await runBackupOperation({
      output: source,
      cwd: root,
      environment: environment(root),
      postgres,
    });
    const restore = (overrides: {
      expectedDatabase?: string;
      expectedArtifactRoot?: string;
    }) => runRestoreOperation({
      source,
      rollbackOutput: rollback,
      expectedDatabase: "faultline_recovery_test",
      expectedArtifactRoot: artifactRoot,
      confirmedOverwrite: true,
      cwd: root,
      environment: environment(root),
      postgres,
      ...overrides,
    });
    await expect(restore({ expectedDatabase: "faultline_other" }))
      .rejects.toThrow(/database identity confirmation does not match/i);
    await expect(restore({ expectedArtifactRoot: join(root, "other-artifacts") }))
      .rejects.toThrow(/artifact-root confirmation does not match/i);
    await expect(exists(rollback)).resolves.toBe(false);

    await writeFile(join(source, "database.dump"), "tampered");
    await expect(restore({})).rejects.toThrow(/integrity check failed/i);
    await expect(exists(rollback)).resolves.toBe(false);
  });
});

class FilePostgres implements PostgresRecoveryTools {
  constructor(private readonly state: string) {}

  async dump(_databaseUrl: string, output: string): Promise<void> {
    await copyFile(this.state, output);
  }

  async restore(_databaseUrl: string, input: string): Promise<void> {
    await copyFile(input, this.state);
  }

  async verify(): Promise<void> {
    JSON.parse(await readFile(this.state, "utf8"));
  }
}

function environment(root: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    DATABASE_URL:
      "postgresql://faultline:recovery-password@127.0.0.1:5432/faultline_recovery_test",
    FAULTLINE_COMPATIBILITY_MODE: "false",
    FAULTLINE_ARTIFACT_DIR: join(root, "owned", "artifacts"),
  };
}

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-recovery-operations-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "owned"), { recursive: true });
  return root;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}
