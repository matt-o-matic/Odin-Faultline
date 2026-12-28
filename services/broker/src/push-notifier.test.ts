import { describe, expect, it } from "vitest";
import { MobileDeviceRegistrationSchema } from "@faultline/contracts";
import { PushNotifier } from "./push-notifier.js";

describe("PushNotifier", () => {
  it("honors per-category preferences and reports provider-invalidated tokens", async () => {
    let payload: Array<{ to: string; data: { correlationId?: string } }> = [];
    const notifier = new PushNotifier(async (_input, init) => {
      payload = JSON.parse(String(init?.body)) as typeof payload;
      return new Response(JSON.stringify({ data: [{ status: "error", details: { error: "DeviceNotRegistered" } }] }), { status: 200 });
    });
    const enabled = device("mob_enabled", "ExpoPushToken[enabled-token]", true);
    const muted = device("mob_muted", "ExponentPushToken[muted-token]", false);
    const result = await notifier.send([enabled, muted], { category: "incidents", title: "Incident", body: "Failure", route: "/incidents/one", correlationId: "cor_one" });

    expect(payload).toEqual([{ to: enabled.pushToken, title: "Incident", body: "Failure", sound: "default", data: { route: "/incidents/one", correlationId: "cor_one" } }]);
    expect(result.invalidTokens).toEqual([enabled.pushToken]);
    expect(result.delivered).toBe(0);
    expect(result.unavailable).toBe(2);
  });
});

function device(id: string, pushToken: string, incidents: boolean) {
  const now = "2026-07-22T12:00:00.000Z";
  return MobileDeviceRegistrationSchema.parse({ id, organizationId: "org_test", userId: "user:test", platform: "ios", pushToken, enabled: true, preferences: { incidents, runs: true, approvals: true, agentHealth: true }, registeredAt: now, lastSeenAt: now });
}
