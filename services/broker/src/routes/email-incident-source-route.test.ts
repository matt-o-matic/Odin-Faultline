import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PortalPermission } from "@faultline/contracts";
import { registerEmailIncidentAttachmentRoutes } from "./email-incident-attachment-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

function register(store: Record<string, unknown>, permissionCalls: string[][] = []) {
  const app = Fastify();
  applications.push(app);
  registerEmailIncidentAttachmentRoutes({
    app,
    store,
    requirePortalPermission: (...permissions: PortalPermission[]) => {
      permissionCalls.push(permissions);
      return async () => undefined;
    },
    portalOrganization: () => "org_test",
    artifactStorage: { get: vi.fn() },
  } as unknown as BrokerRouteContext);
  return app;
}

describe("incident email source route", () => {
  it("returns the message facts with provider and intake review links under incidents:view", async () => {
    const permissionCalls: string[][] = [];
    const getIncidentEmailSource = vi.fn(async () => ({
      intakeId: "email_intake_one",
      accountId: "email_account_one",
      adapterId: "gmail",
      mailbox: "support@example.com",
      sender: "Alex <alex@example.com>",
      recipients: ["support@example.com"],
      subject: "Three problems after last night's deploy",
      receivedAt: "2026-09-14T17:10:18.252Z",
      messageId: "<abc@mail.example.com>",
      providerMessageId: "1a0a0e54e8ade8a8",
      incidentCount: 3,
      issueCount: 3,
    }));
    const app = register({ getIncidentEmailSource }, permissionCalls);
    expect(permissionCalls).toContainEqual(["incidents:view"]);
    const response = await app.inject({ method: "GET", url: "/api/email-ingestion/incidents/inc_one/email" });
    expect(response.statusCode).toBe(200);
    expect(getIncidentEmailSource).toHaveBeenCalledWith("org_test", "inc_one");
    expect(response.json()).toMatchObject({
      sender: "Alex <alex@example.com>",
      subject: "Three problems after last night's deploy",
      receivedAt: "2026-09-14T17:10:18.252Z",
      links: {
        intakeReview: "/settings?tab=email&section=review&intake=email_intake_one",
        provider: { label: "Open in Gmail", url: "https://mail.google.com/mail/#all/1a0a0e54e8ade8a8" },
      },
    });
  });
});
