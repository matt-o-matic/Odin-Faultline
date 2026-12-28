import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  InstallerJournalStore,
  type InstallerJournal,
} from "@faultline/installer-core";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { DeviceEnrollmentSession } from "./enrollment-session.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Device enrollment journal waits", () => {
  it("waits for all machine steps and supports prompt cancellation", async () => {
    const fixture = await waitFixture();
    const controller = new AbortController();
    const cancelled = fixture.session.waitForMachineScopeReady(
      controller.signal,
    );
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });

    const ready = fixture.session.waitForMachineScopeReady();
    await fixture.journal.update((journal) => {
      for (const step of machineSteps) {
        journal.steps[step] = succeededStep();
      }
    });
    await expect(ready).resolves.toMatchObject({
      phase: "installing",
    });
  });

  it("ignores a prior failed finalization while detecting a new failure", async () => {
    const fixture = await waitFixture({
      broker_finalized: {
        state: "failed",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const resumed = fixture.session.waitForBrokerFinalization();
    await fixture.journal.update((journal) => {
      journal.steps.broker_finalized = {
        state: "applying",
        updatedAt: new Date().toISOString(),
      };
      journal.deviceId = "dvc_resumed";
      journal.phase = "activating";
    });
    await expect(resumed).resolves.toMatchObject({
      deviceId: "dvc_resumed",
      phase: "activating",
    });

    await fixture.journal.update((journal) => {
      journal.deviceId = undefined;
      journal.phase = "verifying";
      journal.steps.broker_finalized = {
        state: "applying",
        updatedAt: new Date().toISOString(),
      };
    });
    const failed = fixture.session.waitForBrokerFinalization();
    await delay(25);
    await fixture.journal.update((journal) => {
      journal.phase = "failed";
      journal.steps.broker_finalized = {
        state: "failed",
        updatedAt: new Date(Date.now() + 1_000).toISOString(),
      };
    });
    await expect(failed).rejects.toThrow(
      /failed during broker_finalized/i,
    );
  });
});

const machineSteps = [
  "manager_machine_installed",
  "intake_installed",
  "intake_supervision_configured",
  "intake_health_verified",
] as const;

async function waitFixture(
  steps: InstallerJournal["steps"] = {},
): Promise<{
  session: DeviceEnrollmentSession;
  journal: InstallerJournalStore;
}> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-session-wait-"));
  temporaryDirectories.push(directory);
  const paths = testPaths(directory);
  const journal = new InstallerJournalStore(
    join(paths.user.data, "installer", "journal.json"),
  );
  await journal.create({
    phase: "installing",
    brokerUrl: "https://faultline.test/",
    installerVersion: "1.2.3",
    platform: {
      os: "linux",
      architecture: "x64",
      version: "test",
    },
    hostname: "test-host",
    friendlyName: "Test host",
    reducedAssuranceAcknowledged: false,
    authorizedRoles: ["developer", "intake"],
    endpoints: {},
    steps,
    endpointIds: [],
  });
  return {
    journal,
    session: new DeviceEnrollmentSession({
      payloadRoot: join(directory, "payload"),
      brokerOrigin: "https://faultline.test/",
      releaseTrust: {},
      paths,
    }),
  };
}

function succeededStep(): InstallerJournal["steps"][string] {
  return {
    state: "succeeded",
    updatedAt: new Date().toISOString(),
  };
}

function testPaths(root: string): FaultlinePlatformPaths {
  const user = join(root, "user");
  const machine = join(root, "machine");
  return {
    platform: "linux",
    supervision: {
      developerRegistrationRoot: join(user, "services"),
      intakeRegistrationRoot: join(machine, "services"),
    },
    user: {
      root: user,
      config: join(user, "config"),
      data: join(user, "data"),
      logs: join(user, "logs"),
      runtime: join(user, "runtime"),
      developerInstall: join(user, "app"),
      worktrees: join(user, "worktrees"),
    },
    machine: {
      install: join(machine, "install"),
      config: join(machine, "config"),
      data: join(machine, "data"),
      logs: join(machine, "logs"),
      runtime: join(machine, "runtime"),
    },
  };
}
