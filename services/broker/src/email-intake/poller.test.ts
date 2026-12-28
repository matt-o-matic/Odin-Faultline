import { describe, expect, it } from "vitest";
import { EmailPoller } from "./poller.js";

describe("email poller cursor safety", () => {
  it("does not advance a durable cursor until the page is committed", async () => {
    const poller = new EmailPoller([{
      adapterId: "imap",
      poll: async () => ({ messages: [], hasMore: false, cursor: { adapterId: "imap", uidValidity: "u1", highestUid: 2 } }),
    }], () => "2026-01-01T00:00:00.000Z");
    const discovered = await poller.discover({
      organizationId: "org_alpha",
      config: { id: "email_account_one", label: "IMAP", enabled: true, adapterId: "imap", host: "imap.example.com", port: 993, folder: "INBOX", tls: true, filterIds: [], pollIntervalSeconds: 60 },
      state: { organizationId: "org_alpha", accountId: "email_account_one", cursor: { adapterId: "imap", uidValidity: "u1", highestUid: 1 }, health: { state: "healthy", consecutiveFailures: 0 }, updatedAt: "2025-12-31T00:00:00.000Z" },
      credential: { password: "opaque" },
    });
    expect(discovered.state.cursor?.adapterId === "imap" && discovered.state.cursor.highestUid).toBe(1);
    expect(poller.commit(discovered).cursor).toEqual({ adapterId: "imap", uidValidity: "u1", highestUid: 2 });
  });
});
