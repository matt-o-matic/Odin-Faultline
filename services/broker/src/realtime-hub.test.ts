import { describe, expect, it } from "vitest";
import type {
  RealtimeEventEnvelope,
} from "@faultline/contracts";
import {
  durableReplay,
  RealtimeHub,
  type RealtimeReplay,
} from "./realtime-hub.js";

describe("RealtimeHub", () => {
  it("isolates tenants and filters events by current role permissions", async () => {
    const hub = new RealtimeHub();
    const alpha: string[] = [];
    const unknown: string[] = [];
    await hub.subscribe({
      organizationId: "org_alpha",
      roles: ["viewer"],
      send: (event) => {
        alpha.push(event.id);
        return true;
      },
      close: () => undefined,
    });
    await hub.subscribe({
      organizationId: "org_alpha",
      roles: ["unknown"],
      send: (event) => {
        unknown.push(event.id);
        return true;
      },
      close: () => undefined,
    });

    hub.publish(event("evt_pg_1", "org_alpha"));
    hub.publish(event("evt_pg_2", "org_beta"));

    expect(alpha).toEqual(["evt_pg_1"]);
    expect(unknown).toEqual([]);
  });

  it("replays before buffered live delivery and deduplicates a raced event", async () => {
    const hub = new RealtimeHub();
    const delivered: string[] = [];
    let resolveReplay!: (value: RealtimeReplay) => void;
    const replay = new Promise<RealtimeReplay>((resolve) => {
      resolveReplay = resolve;
    });
    const subscription = hub.subscribe({
      organizationId: "org_alpha",
      roles: ["viewer"],
      lastEventId: "evt_pg_1",
      loadReplay: async () => replay,
      send: (value) => {
        delivered.push(value.id);
        return true;
      },
      close: () => undefined,
    });
    const raced = event("evt_pg_3", "org_alpha");
    hub.publish(raced);
    resolveReplay({
      events: [event("evt_pg_2", "org_alpha"), raced],
      resetRequired: false,
      latestEventId: "evt_pg_3",
    });

    await expect(subscription).resolves.toMatchObject({
      replayed: 2,
      resetRequired: false,
      latestEventId: "evt_pg_3",
    });
    expect(delivered).toEqual(["evt_pg_2", "evt_pg_3"]);
  });

  it("requires an authoritative reset for an unknown local cursor", async () => {
    const hub = new RealtimeHub();
    hub.publish(event(
      "evt_local_abcdefghijkl",
      "org_alpha",
    ));

    await expect(hub.subscribe({
      organizationId: "org_alpha",
      roles: ["viewer"],
      lastEventId: "evt_local_mnopqrstuvwx",
      send: () => true,
      close: () => undefined,
    })).resolves.toMatchObject({
      replayed: 0,
      resetRequired: true,
      latestEventId: "evt_local_abcdefghijkl",
    });
  });

  it("closes a slow subscriber instead of accumulating an unbounded queue", async () => {
    const hub = new RealtimeHub();
    let closed = 0;
    await hub.subscribe({
      organizationId: "org_alpha",
      roles: ["viewer"],
      send: () => false,
      close: () => {
        closed += 1;
      },
    });

    hub.publish(event("evt_pg_8", "org_alpha"));

    expect(closed).toBe(1);
    expect(hub.subscriberCount).toBe(0);
  });

  it("delivers email intake updates through their explicit permission mapping", async () => {
    const hub = new RealtimeHub();
    const delivered: string[] = [];
    await hub.subscribe({
      organizationId: "org_alpha",
      roles: ["viewer"],
      send: (value) => {
        delivered.push(value.event);
        return true;
      },
      close: () => undefined,
    });

    hub.publish({
      ...event("evt_pg_9", "org_alpha"),
      event: "email-intake.updated",
    });

    expect(delivered).toEqual(["email-intake.updated"]);
  });

  it("reports each unmapped event kind once instead of dropping it silently", () => {
    const reported: string[] = [];
    const hub = new RealtimeHub((eventName) => reported.push(eventName));

    hub.publish({
      ...event("evt_pg_10", "org_alpha"),
      event: "future-feature.updated",
    });
    hub.publish({
      ...event("evt_pg_11", "org_alpha"),
      event: "future-feature.updated",
    });

    expect(reported).toEqual(["future-feature.updated"]);
  });

  it("skips a malformed durable row and continues replaying later events", () => {
    const replay = durableReplay({
      events: [{
        sequence: 12,
        organizationId: "org_alpha",
        topic: "incidents.updated",
        entityId: "inc_bad",
        payload: { organizationId: "org_alpha" },
        createdAt: "not-a-timestamp",
      }, {
        sequence: 13,
        organizationId: "org_alpha",
        topic: "incidents.updated",
        entityId: "inc_good",
        payload: { organizationId: "org_alpha" },
        createdAt: "2026-07-24T12:00:00.000Z",
      }],
      resetRequired: false,
      latestSequence: 13,
    });

    expect(replay.events.map((value) => value.id)).toEqual(["evt_pg_13"]);
    expect(replay.latestEventId).toBe("evt_pg_13");
  });
});

function event(
  id: RealtimeEventEnvelope["id"],
  organizationId: string,
): RealtimeEventEnvelope {
  return {
    id,
    organizationId,
    event: "incident.updated",
    entityId: `inc_${id.replaceAll("_", "-")}`,
    occurredAt: "2026-07-24T12:00:00.000Z",
    payload: { organizationId, entityId: "inc_test" },
  };
}
