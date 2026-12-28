import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RepositoryConfigurationSchema,
  type ObservedError,
} from "@faultline/contracts";
import { Pm2MonitorSource } from "./pm2-monitor.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("Pm2MonitorSource", () => {
  it("tails only broker-configured processes with broker repository and environment metadata", async () => {
    const fixture = await pm2Fixture();
    const payments = join(fixture.logs, "payments-error.log");
    const ignored = join(fixture.logs, "inventory-error.log");
    const own = join(fixture.logs, "faultline-broker-error.log");
    await Promise.all([
      writeFile(payments, "", "utf8"),
      writeFile(ignored, "", "utf8"),
      writeFile(own, "", "utf8"),
      writeFile(join(fixture.home, "dump.pm2"), JSON.stringify([
        { name: "payments", pm2_env: { status: "online" } },
        { name: "inventory", pm2_env: { status: "stopped" } },
      ]), "utf8"),
    ]);
    const delivered: ObservedError[] = [];
    const source = new Pm2MonitorSource(
      async (error) => { delivered.push(error); },
      join(fixture.home, "cursor.json"),
      { pm2Home: fixture.home },
    );
    const configured = configuration({
      processNames: ["payments"],
      repositorySlug: undefined,
    });
    source.configure(RepositoryConfigurationSchema.parse({
      ...configured,
      repositories: [
        ...configured.repositories,
        {
          slug: "acme/exact-log-owner",
          associations: { services: [], processes: [], logPaths: [payments] },
        },
      ],
    }));
    await source.start();
    await appendFile(payments, "ERROR card settlement failed\n", "utf8");
    await appendFile(ignored, "ERROR stock update failed\n", "utf8");
    await appendFile(own, "ERROR internal diagnostic\n", "utf8");
    await source.pollOnce();
    await source.stop();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      source: "pm2",
      service: "payments",
      environment: "production",
      repository: { slug: "acme/exact-log-owner" },
    });
    expect(source.healthList()[0]).toMatchObject({
      id: "src_pm2",
      status: "online",
    });
    expect(source.healthList()[0]?.detail).toContain("1 matching process");
  });

  it("excludes Faultline logs from broad discovery unless explicitly named", async () => {
    const fixture = await pm2Fixture();
    const own = join(fixture.logs, "faultline-broker-error.log");
    const application = join(fixture.logs, "api-error.log");
    await writeFile(own, "", "utf8");
    await writeFile(application, "", "utf8");
    const delivered: string[] = [];
    const source = new Pm2MonitorSource(
      async (error) => { delivered.push(error.service); },
      join(fixture.home, "cursor.json"),
      { pm2Home: fixture.home },
    );
    source.configure(configuration({ processNames: [] }));
    await source.start();
    await appendFile(own, "ERROR recursive control-plane error\n", "utf8");
    await appendFile(application, "ERROR application error\n", "utf8");
    await source.pollOnce();
    expect(delivered).toEqual(["api"]);

    source.configure(configuration({ processNames: ["faultline-broker"] }));
    await source.refresh();
    await appendFile(own, "ERROR explicitly monitored error\n", "utf8");
    await source.pollOnce();
    await source.stop();
    expect(delivered).toEqual(["api", "faultline-broker"]);
  });

  it("configures before cursor initialization without replaying PM2 logs after restart", async () => {
    const fixture = await pm2Fixture();
    const log = join(fixture.logs, "worker-error.log");
    const cursor = join(fixture.home, "cursor.json");
    await writeFile(log, "", "utf8");
    const delivered: string[] = [];
    const configured = configuration({ processNames: ["worker"] });
    const first = new Pm2MonitorSource(
      async (error) => { delivered.push(error.message); },
      cursor,
      { pm2Home: fixture.home },
    );
    first.configure(configured);
    await first.start();
    await appendFile(log, "ERROR first worker failure\n", "utf8");
    await first.pollOnce();
    await first.stop();

    const restarted = new Pm2MonitorSource(
      async (error) => { delivered.push(error.message); },
      cursor,
      { pm2Home: fixture.home },
    );
    restarted.configure(configured);
    await restarted.start();
    await restarted.pollOnce();
    expect(delivered).toHaveLength(1);
    await appendFile(log, "ERROR second worker failure\n", "utf8");
    await restarted.pollOnce();
    await restarted.stop();
    expect(delivered).toHaveLength(2);
  });

  it("reports disabled, paused, missing-home, and conflicting source states deterministically", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-pm2-test-"));
    directories.push(directory);
    const missing = new Pm2MonitorSource(
      async () => undefined,
      join(directory, "missing-cursor.json"),
      { pm2Home: join(directory, "absent") },
    );
    missing.configure(configuration({ processNames: [] }));
    await missing.start();
    expect(missing.healthList()[0]).toMatchObject({
      status: "idle",
      detail: expect.stringMatching(/not found/i),
    });
    expect(missing.setPaused(true, "src_pm2")).toBe(true);
    expect(missing.healthList()[0]?.status).toBe("paused");
    await missing.stop();

    const fixture = await pm2Fixture();
    await writeFile(join(fixture.logs, "api-error.log"), "", "utf8");
    const conflict = new Pm2MonitorSource(
      async () => undefined,
      join(fixture.home, "cursor.json"),
      { pm2Home: fixture.home },
    );
    const configured = configuration({ processNames: ["api"] });
    conflict.configure(RepositoryConfigurationSchema.parse({
      ...configured,
      monitorSources: [
        configured.monitorSources[0],
        { ...configured.monitorSources[0], id: "src_pm2_other", label: "Other" },
      ],
    }));
    await conflict.start();
    expect(conflict.healthList().map((health) => health.status)).toEqual([
      "offline",
      "offline",
    ]);
    expect(conflict.healthList()[0]?.detail).toMatch(/more than one/i);
    await conflict.stop();

    const disabled = new Pm2MonitorSource(
      async () => undefined,
      join(fixture.home, "disabled-cursor.json"),
      { pm2Home: fixture.home },
    );
    disabled.configure(configuration({ processNames: [], enabled: false }));
    await disabled.start();
    expect(disabled.healthList()[0]?.status).toBe("disabled");
    await disabled.stop();
  });
});

async function pm2Fixture(): Promise<{ home: string; logs: string }> {
  const home = await mkdtemp(join(tmpdir(), "faultline-pm2-test-"));
  directories.push(home);
  const logs = join(home, "logs");
  await mkdir(logs, { recursive: true });
  return { home, logs };
}

function configuration(options: {
  processNames: string[];
  enabled?: boolean;
  repositorySlug?: string;
}) {
  return RepositoryConfigurationSchema.parse({
    repositories: [{
      slug: "acme/payments",
      associations: { services: [], processes: ["payments"], logPaths: [] },
    }],
    monitorSources: [{
      id: "src_pm2",
      label: "PM2 production",
      adapterId: "pm2",
      environment: "production",
      enabled: options.enabled ?? true,
      processNames: options.processNames,
      repositorySlug: options.repositorySlug,
      monitorAgentIds: ["mon_test"],
    }],
  });
}
