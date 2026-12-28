import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  RepositoryDesiredStateSchema,
} from "@faultline/contracts";
import { MonitorDesiredStateStore } from "./desired-state-store.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("MonitorDesiredStateStore", () => {
  it("round-trips a broker revision for restart recovery", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-state-"));
    directories.push(directory);
    const path = join(directory, "desired-state.json");
    const store = new MonitorDesiredStateStore(path);
    const desired = desiredState();

    await store.save(desired);

    await expect(store.load()).resolves.toEqual(desired);
    expect(await readFile(path, "utf8")).toContain(desired.revisionId);
  });

  it("returns no state for a first run and rejects corrupt persisted state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-monitor-state-"));
    directories.push(directory);
    const path = join(directory, "desired-state.json");
    const store = new MonitorDesiredStateStore(path);
    await expect(store.load()).resolves.toBeUndefined();

    await writeFile(path, "{\"revisionId\":\"wrong\"}", "utf8");
    await expect(store.load()).rejects.toThrow(
      "Persisted Intake desired state is invalid",
    );
  });
});

function desiredState() {
  return RepositoryDesiredStateSchema.parse({
    contractVersion: 1,
    organizationId: DEFAULT_ORGANIZATION_ID,
    revisionId: "rev_monitor-restart",
    authoredAt: "2026-07-23T00:00:00.000Z",
    authoredBy: "usr_monitor-admin",
    configuration: {
      repositories: [],
      stations: [],
      monitorSources: [],
    },
  });
}
