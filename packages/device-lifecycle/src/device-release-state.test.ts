import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEVICE_STATE_SCHEMA_VERSION } from "@faultline/contracts";
import { DeviceReleaseStateRepository } from "./device-release-state.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("DeviceReleaseStateRepository", () => {
  it("preserves unknown stable-envelope fields across a state transition", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-release-state-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "device.release.json");
    await writeFile(path, JSON.stringify({
      schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
      deviceId: "dvc_test",
      organizationId: "org_test",
      desiredVersion: "1.2.3",
      currentVersion: "1.2.2",
      platform: { os: "linux", architecture: "x64", version: "test" },
      manifestSha256: "a".repeat(64),
      rolloutRing: "stable",
      state: "current",
      componentHealth: {},
      requestedAt: "2026-08-18T12:00:00.000Z",
      futureRecoveryField: { checkpoint: 4 },
    }));
    const repository = new DeviceReleaseStateRepository(path);
    const current = await repository.read();
    if (!current) throw new Error("Expected release state fixture.");

    await repository.write({ ...current, state: "pending" });

    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
      state: "pending",
      futureRecoveryField: { checkpoint: 4 },
    });
  });
});
