import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ORGANIZATION_ID, type ObservedError } from "@faultline/contracts";
import { EventBuffer } from "./event-buffer.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("EventBuffer", () => {
  it("persists events across restarts and removes only successful deliveries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-buffer-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "events.json");
    const buffer = new EventBuffer(path, 10);
    await buffer.initialize();
    await buffer.enqueue(errorEvent("first"));
    await buffer.enqueue(errorEvent("second"));

    const restarted = new EventBuffer(path, 10);
    await restarted.initialize();
    await expect(restarted.flush(async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    expect(restarted.stats().queued).toBe(2);

    const recovered = new EventBuffer(path, 10);
    await recovered.initialize();
    expect(await recovered.flush(async (events) => events.map((event) => event.deliveryId))).toBe(2);
    expect(recovered.stats().queued).toBe(0);
  });

  it("bounds storage and counts dropped oldest events", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-buffer-"));
    temporaryDirectories.push(directory);
    const buffer = new EventBuffer(join(directory, "events.json"), 2);
    await buffer.initialize();
    await buffer.enqueue(errorEvent("one"));
    await buffer.enqueue(errorEvent("two"));
    await buffer.enqueue(errorEvent("three"));
    expect(buffer.stats()).toMatchObject({ queued: 2, dropped: 1 });
  });

  it("also bounds the durable queue by serialized bytes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-buffer-"));
    temporaryDirectories.push(directory);
    const buffer = new EventBuffer(join(directory, "events.json"), 100, 700);
    await buffer.initialize();
    await buffer.enqueue(errorEvent("one".repeat(100)));
    await buffer.enqueue(errorEvent("two".repeat(100)));
    expect(buffer.stats().queuedBytes).toBeLessThanOrEqual(700);
    expect(buffer.stats().dropped).toBeGreaterThan(0);
  });

  it("deduplicates a stable source delivery identifier before broker acknowledgement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-buffer-"));
    temporaryDirectories.push(directory);
    const buffer = new EventBuffer(join(directory, "events.json"), 10);
    await buffer.initialize();
    await buffer.enqueue(errorEvent("same"), "evt_stable-source-id");
    await buffer.enqueue(errorEvent("same"), "evt_stable-source-id");
    expect(buffer.stats().queued).toBe(1);
  });
});

function errorEvent(message: string): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "test",
    environment: "production",
    severity: "error",
    message,
    occurredAt: new Date().toISOString(),
    attributes: {},
  };
}
