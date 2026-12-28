import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryConfigurationSchema } from "@faultline/contracts";
import { FileMonitor } from "./file-monitor.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  delete process.env.FLAT_LOG_PATHS;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("file monitor repository mappings", () => {
  it("prefers an exact log mapping over process, service, and legacy mappings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "repositories.json");
    const logPath = join(directory, "service-error.log");
    await writeFile(path, JSON.stringify({ repositories: [
      policy("example/service", { services: ["checkout"], processes: [], logPaths: [] }),
      policy("example/process", { services: [], processes: ["worker"], logPaths: [] }),
      policy("example/log", { services: [], processes: [], logPaths: [logPath] }),
    ] }), "utf8");
    const monitor = new FileMonitor({ worker: { slug: "example/legacy" } }, path, async () => undefined);

    expect(await monitor.reloadConfiguration()).toEqual({ repositories: 3, services: 1, processes: 1, logs: 1 });
    expect(monitor.resolveRepository("checkout")?.slug).toBe("example/service");
    expect(monitor.resolveRepository("worker")?.slug).toBe("example/process");
    expect(monitor.resolveRepository("worker", logPath)?.slug).toBe("example/log");
  });

  it("applies centrally authored flat-file source identity and pause state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "repositories.json");
    const logPath = join(directory, "production.log");
    await writeFile(logPath, "", "utf8");
    const monitor = new FileMonitor({}, path, async () => undefined);
    monitor.replaceConfiguration(RepositoryConfigurationSchema.parse({
      repositories: [policy("example/service", { services: [], processes: [], logPaths: [] })],
      stations: [],
      providerRegistrations: [],
      retention: { detailedDays: 30, highLevelDays: 365 },
      triage: { recurrenceWindowMinutes: 1_440, nanoClassTier: "nano-class", miniClassTier: "mini-class" },
      monitorSources: [{ id: "src_production", label: "Production log", adapterId: "flat-file", environment: "production", enabled: true, paths: [logPath], repositorySlug: "example/service", monitorAgentIds: ["mon_test"] }],
    }));
    await monitor.refresh();
    expect(monitor.healthList()[0]).toMatchObject({ id: "src_production", status: "online" });
    expect(monitor.setPaused(true, "src_production")).toBe(true);
    expect(monitor.healthList()[0]).toMatchObject({ status: "paused" });
    await monitor.stop();
  });

  it("persists file offsets and stable delivery IDs across restarts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "repositories.json");
    const cursorPath = join(directory, "cursors.json");
    const logPath = join(directory, "production.log");
    await writeFile(logPath, "", "utf8");
    const delivered: Array<{ message: string; id?: string }> = [];
    const configuration = RepositoryConfigurationSchema.parse({
      repositories: [policy("example/service", { services: [], processes: [], logPaths: [] })],
      monitorSources: [{ id: "src_production", label: "Production", adapterId: "flat-file", environment: "production", enabled: true, paths: [logPath], repositorySlug: "example/service", monitorAgentIds: ["mon_test"] }],
    });
    const first = new FileMonitor({}, configPath, async (error, id) => { delivered.push({ message: error.message, id }); }, cursorPath);
    first.replaceConfiguration(configuration);
    await first.start();
    await appendFile(logPath, "2026-07-22T12:00:00Z ERROR first failure\n", "utf8");
    await first.pollOnce();
    await first.stop();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.id).toMatch(/^evt_file_/);

    const restarted = new FileMonitor({}, configPath, async (error, id) => { delivered.push({ message: error.message, id }); }, cursorPath);
    restarted.replaceConfiguration(configuration);
    await restarted.start();
    await restarted.pollOnce();
    expect(delivered).toHaveLength(1);
    await appendFile(logPath, "2026-07-22T12:01:00Z ERROR second failure\n", "utf8");
    await restarted.pollOnce();
    await restarted.stop();
    expect(delivered).toHaveLength(2);
    expect(new Set(delivered.map((item) => item.id)).size).toBe(2);
    expect(JSON.parse(await readFile(cursorPath, "utf8")).logs).toBeTruthy();
  });

  it("ignores legacy environment paths when production compatibility is disabled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const desiredPath = join(directory, "desired.log");
    const injectedPath = join(directory, "injected.log");
    await writeFile(desiredPath, "", "utf8");
    await writeFile(injectedPath, "", "utf8");
    process.env.FLAT_LOG_PATHS = injectedPath;
    const delivered: string[] = [];
    const monitor = new FileMonitor(
      {},
      join(directory, "repositories.json"),
      async (error) => { delivered.push(error.message); },
      join(directory, "cursor.json"),
      false,
    );
    monitor.replaceConfiguration(flatConfiguration([desiredPath]));
    await monitor.start();
    await appendFile(desiredPath, "ERROR desired failure\n", "utf8");
    await appendFile(injectedPath, "ERROR injected failure\n", "utf8");
    await monitor.pollOnce();
    await monitor.stop();
    expect(delivered).toEqual(["ERROR desired failure"]);
  });

  it("keeps a missing desired file idle, retries it, and begins at EOF when it appears", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const logPath = join(directory, "eventual.log");
    const delivered: string[] = [];
    const monitor = new FileMonitor(
      {},
      join(directory, "repositories.json"),
      async (error) => { delivered.push(error.message); },
      join(directory, "cursor.json"),
      false,
    );
    monitor.replaceConfiguration(flatConfiguration([logPath]));
    await monitor.start();
    expect(monitor.healthList()[0]).toMatchObject({
      status: "idle",
      detail: expect.stringMatching(/not currently present/i),
    });

    await writeFile(logPath, "ERROR historical failure\n", "utf8");
    await monitor.refresh();
    await appendFile(logPath, "ERROR current failure\n", "utf8");
    await monitor.pollOnce();
    await monitor.stop();
    expect(delivered).toEqual(["ERROR current failure"]);
  });

  it("fails closed for invalid and overlapping desired paths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const logPath = join(directory, "shared.log");
    await writeFile(logPath, "", "utf8");
    const monitor = new FileMonitor(
      {},
      join(directory, "repositories.json"),
      async () => undefined,
      join(directory, "cursor.json"),
      false,
    );
    const configured = flatConfiguration([logPath]);
    monitor.replaceConfiguration(RepositoryConfigurationSchema.parse({
      ...configured,
      monitorSources: [
        configured.monitorSources[0],
        {
          ...configured.monitorSources[0],
          id: "src_other",
          label: "Other log",
        },
      ],
    }));
    await monitor.start();
    expect(monitor.healthList().map((health) => health.status)).toEqual([
      "offline",
      "offline",
    ]);

    monitor.replaceConfiguration(flatConfiguration(["../relative.log"]));
    await monitor.refresh();
    expect(monitor.healthList()[0]).toMatchObject({
      status: "offline",
      detail: expect.stringMatching(/non-absolute|non-normalized/i),
    });
    await monitor.stop();
  });

  it("uses source repository ownership over exact-path mapping and rejects ambiguous fallback ownership", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const logPath = join(directory, "owned.log");
    await writeFile(logPath, "", "utf8");
    const delivered: Array<string | undefined> = [];
    const monitor = new FileMonitor(
      {},
      join(directory, "repositories.json"),
      async (error) => { delivered.push(error.repository?.slug); },
      join(directory, "cursor.json"),
      false,
    );
    const sourceOwned = flatConfiguration([logPath]);
    monitor.replaceConfiguration(RepositoryConfigurationSchema.parse({
      ...sourceOwned,
      repositories: [
        policy("example/path-owner", { services: [], processes: [], logPaths: [logPath] }),
      ],
    }));
    await monitor.start();
    await appendFile(logPath, "ERROR source owner wins\n", "utf8");
    await monitor.pollOnce();
    expect(delivered).toEqual(["example/service"]);

    monitor.replaceConfiguration(RepositoryConfigurationSchema.parse({
      repositories: [
        policy("example/path-owner", { services: [], processes: [], logPaths: [logPath] }),
        policy("example/other-owner", { services: [], processes: [], logPaths: [logPath] }),
      ],
      monitorSources: [{
        ...sourceOwned.monitorSources[0],
        repositorySlug: undefined,
      }],
    }));
    await monitor.refresh();
    expect(monitor.healthList()[0]).toMatchObject({
      status: "offline",
      detail: expect.stringMatching(/more than one repository/i),
    });
    await monitor.stop();
  });

  it("surfaces a corrupt cursor as a safe source failure without starting intake", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const logPath = join(directory, "production.log");
    const cursorPath = join(directory, "cursor.json");
    await writeFile(logPath, "", "utf8");
    await writeFile(cursorPath, "{\"version\":\"corrupt\"}", "utf8");
    const monitor = new FileMonitor(
      {},
      join(directory, "repositories.json"),
      async () => undefined,
      cursorPath,
      false,
    );
    monitor.replaceConfiguration(flatConfiguration([logPath]));
    await expect(monitor.start()).resolves.toBeUndefined();
    expect(monitor.healthList()[0]).toMatchObject({
      status: "offline",
      detail: expect.stringMatching(/cursor/i),
    });
    await monitor.stop();
  });

  it("reconciles disable, removal, and path changes without retaining obsolete intake", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-"));
    temporaryDirectories.push(directory);
    const oldPath = join(directory, "old.log");
    const newPath = join(directory, "new.log");
    await writeFile(oldPath, "", "utf8");
    await writeFile(newPath, "ERROR historical replacement entry\n", "utf8");
    const delivered: string[] = [];
    const monitor = new FileMonitor(
      {},
      join(directory, "repositories.json"),
      async (error) => { delivered.push(error.message); },
      join(directory, "cursor.json"),
      false,
    );
    monitor.replaceConfiguration(flatConfiguration([oldPath]));
    await monitor.start();
    await appendFile(oldPath, "ERROR old path before change\n", "utf8");
    await monitor.pollOnce();

    monitor.replaceConfiguration(flatConfiguration([newPath]));
    await monitor.refresh();
    await appendFile(oldPath, "ERROR obsolete path after change\n", "utf8");
    await appendFile(newPath, "ERROR current path after change\n", "utf8");
    await monitor.pollOnce();
    expect(delivered).toEqual([
      "ERROR old path before change",
      "ERROR current path after change",
    ]);

    const disabled = flatConfiguration([newPath]);
    monitor.replaceConfiguration(RepositoryConfigurationSchema.parse({
      ...disabled,
      monitorSources: disabled.monitorSources.map((source) => ({
        ...source,
        enabled: false,
      })),
    }));
    await monitor.refresh();
    expect(monitor.healthList()[0]).toMatchObject({
      status: "disabled",
      detail: "Disabled by desired state",
    });
    await appendFile(newPath, "ERROR disabled source entry\n", "utf8");
    await monitor.pollOnce();
    expect(delivered).toHaveLength(2);

    monitor.replaceConfiguration(RepositoryConfigurationSchema.parse({
      repositories: [],
      monitorSources: [],
    }));
    await monitor.refresh();
    expect(monitor.healthList()).toEqual([]);
    await appendFile(newPath, "ERROR removed source entry\n", "utf8");
    await monitor.pollOnce();
    expect(delivered).toHaveLength(2);
    await monitor.stop();
  });

});

function policy(slug: string, associations: { services: string[]; processes: string[]; logPaths: string[] }) {
  return { slug, defaultBranch: "main", testCommands: [], setupDocs: ["code-thing.md"], associations };
}

function flatConfiguration(paths: string[]) {
  return RepositoryConfigurationSchema.parse({
    repositories: [],
    monitorSources: [{
      id: "src_production",
      label: "Production",
      adapterId: "flat-file",
      environment: "production",
      enabled: true,
      paths,
      repositorySlug: "example/service",
      monitorAgentIds: ["mon_test"],
    }],
  });
}
