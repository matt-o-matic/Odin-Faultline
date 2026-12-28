import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import {
  LocalNotificationEvaluator,
  LocalNotificationRepository,
} from "./notification.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("local notifications", () => {
  it("emits only locally actionable conditions", () => {
    const evaluator = new LocalNotificationEvaluator();
    const status = testStatus({
      updateState: "rolled_back",
      endpoints: [{
        role: "developer",
        installed: true,
        lifecycleState: "active",
        healthState: "unhealthy",
        readinessState: "not_ready",
        connectionState: "offline",
        capabilitySummary: [
          {
            id: "codex-authentication",
            state: "unavailable",
            detail: "authorization=secret-value",
          },
        ],
      }],
    });
    const events = evaluator.evaluate(status, [{
      id: "filesystem-user-data",
      state: "warning",
      summary: "Managed path is low on free space.",
      detail: "100 bytes available.",
      repairable: true,
    }], "2026-07-24T12:00:00.000Z");

    expect(events.map((event) => event.category)).toEqual([
      "service",
      "authentication",
      "update",
      "storage",
    ]);
    expect(JSON.stringify(events)).not.toContain("secret-value");
  });

  it("does not notify for routine activity or successful updates", () => {
    const events = new LocalNotificationEvaluator().evaluate(
      testStatus(),
      [],
    );
    expect(events).toEqual([]);
  });

  it("persists active-event deduplication and permits recurrence after recovery", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "notifications.json");
    const repository = new LocalNotificationRepository(path);
    const evaluator = new LocalNotificationEvaluator();
    const failing = evaluator.evaluate(testStatus({
      updateState: "failed",
    }), [], "2026-07-24T12:00:00.000Z");

    await expect(repository.update(failing)).resolves.toMatchObject({
      newEvents: [{ id: "update-failed" }],
    });
    await expect(new LocalNotificationRepository(path).update(failing))
      .resolves.toMatchObject({ newEvents: [] });
    await repository.update([]);
    const recurrence = evaluator.evaluate(testStatus({
      updateState: "failed",
    }), [], "2026-07-24T13:00:00.000Z");
    await expect(repository.update(recurrence)).resolves.toMatchObject({
      newEvents: [{ id: "update-failed" }],
    });
    await expect(repository.history()).resolves.toHaveLength(2);
  });

  it("records an actionable operation failure without changing active-state deduplication", async () => {
    const directory = await temporaryDirectory();
    const repository = new LocalNotificationRepository(
      join(directory, "notifications.json"),
    );
    await repository.append({
      id: "repair-failed",
      category: "local-decision",
      severity: "error",
      title: "Faultline repair failed",
      body: "Open Diagnostics for a safe next step.",
      observedAt: "2026-07-24T12:00:00.000Z",
    });

    await expect(repository.history()).resolves.toEqual([
      expect.objectContaining({ id: "repair-failed" }),
    ]);
    await expect(repository.update([])).resolves.toMatchObject({
      newEvents: [],
      history: [expect.objectContaining({ id: "repair-failed" })],
    });
  });

  it("serializes background evaluation and user-triggered alerts", async () => {
    const directory = await temporaryDirectory();
    const repository = new LocalNotificationRepository(
      join(directory, "notifications.json"),
    );
    const active = new LocalNotificationEvaluator().evaluate(
      testStatus({ updateState: "failed" }),
      [],
      "2026-07-24T12:00:00.000Z",
    );

    await Promise.all([
      repository.update(active),
      repository.append({
        id: "enrollment-failed",
        category: "local-decision",
        severity: "error",
        title: "Faultline enrollment failed",
        body: "Return to the local manager to retry setup.",
        observedAt: "2026-07-24T12:00:01.000Z",
      }),
      repository.append({
        id: "repair-failed",
        category: "local-decision",
        severity: "error",
        title: "Faultline repair failed",
        body: "Open Diagnostics for a safe next step.",
        observedAt: "2026-07-24T12:00:02.000Z",
      }),
    ]);

    expect((await repository.history()).map((event) => event.id).sort())
      .toEqual(["enrollment-failed", "repair-failed", "update-failed"]);
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-notifications-"));
  temporaryDirectories.push(directory);
  return directory;
}

function testStatus(
  overrides: Partial<LocalDeviceStatusProjection> = {},
): LocalDeviceStatusProjection {
  return {
    schemaVersion: 1,
    deviceId: "dvc_notifications",
    hostname: "workstation",
    friendlyName: "Workstation",
    platform: { os: "windows", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "hardware_bound",
    assuranceProvider: "windows_tpm",
    managerVersion: "0.1.0",
    updateState: "healthy",
    endpoints: [],
    brokerOrigin: "https://faultline.test",
    brokerConnection: "online",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}
