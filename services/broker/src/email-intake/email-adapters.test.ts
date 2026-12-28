import { describe, expect, it, vi } from "vitest";
import { findImapTaggedCompletion, GmailReadonlyAdapter, ImapReadOnlyAdapter, MicrosoftGraphReadonlyAdapter, TlsImapReadOnlyTransport, assertImapHostAllowed, assertImapReadOnlyCommand, recipientRoleForMailbox } from "./email-adapters.js";

describe("read-only mailbox adapters", () => {
  it("uses EXAMINE/peek and resynchronizes on IMAP UIDVALIDITY rollover", async () => {
    const calls: string[] = [];
    const adapter = new ImapReadOnlyAdapter({
      examine: async () => { calls.push("EXAMINE INBOX"); return { uidValidity: "new", highestUid: 20 }; },
      searchSinceUid: async (_folder, uid) => { calls.push(`UID SEARCH ${uid}`); return [21]; },
      fetchPeek: async () => { calls.push("UID FETCH BODY.PEEK[]"); return []; },
      fetchRecent: async (_folder, limit) => { calls.push(`RECENT ${limit}`); return []; },
    });
    const result = await adapter.poll({ id: "email_account_one", label: "IMAP", enabled: true, adapterId: "imap", host: "imap.example.com", port: 993, folder: "INBOX", tls: true, filterIds: [], pollIntervalSeconds: 60 }, { adapterId: "imap", uidValidity: "old", highestUid: 10 }, { password: "secret" });
    expect(result.cursor).toEqual({ adapterId: "imap", uidValidity: "new", highestUid: 20 });
    expect(calls).toEqual(["EXAMINE INBOX", "RECENT 500"]);
    expect(() => assertImapReadOnlyCommand("A1 STORE 1 +FLAGS (\\Seen)")).toThrow(/forbidden/i);
    expect(() => assertImapReadOnlyCommand("A1 SELECT INBOX")).toThrow(/EXAMINE/i);
  });

  it("keeps the rollover cursor at the processed UID page", async () => {
    const adapter = new ImapReadOnlyAdapter({
      examine: async () => ({ uidValidity: "new", highestUid: 20 }),
      searchSinceUid: async () => [],
      fetchPeek: async () => [],
      fetchRecent: async () => [
        { providerMessageId: "imap_uid_2", sender: "", recipients: [], subject: "" },
        { providerMessageId: "imap_uid_3", sender: "", recipients: [], subject: "" },
      ],
    });
    const result = await adapter.poll({ id: "email_account_one", label: "IMAP", enabled: true, adapterId: "imap", host: "imap.example.com", port: 993, folder: "INBOX", tls: true, filterIds: [], pollIntervalSeconds: 60 }, { adapterId: "imap", uidValidity: "old", highestUid: 10 }, { password: "secret" });
    expect(result.cursor).toEqual({ adapterId: "imap", uidValidity: "new", highestUid: 3 });
  });

  it("uses the requested date range for IMAP lookback", async () => {
    const fetchRange = vi.fn(async () => [
      { providerMessageId: "imap_uid_1", sender: "sender@example.com", recipients: [], subject: "Older issue", receivedAt: "2026-07-15T12:00:00.000Z" },
    ]);
    const adapter = new ImapReadOnlyAdapter({
      examine: async () => ({ uidValidity: "one", highestUid: 1 }),
      searchSinceUid: async () => [],
      fetchPeek: async () => [],
      fetchRecent: async () => { throw new Error("range lookup should be used"); },
      fetchRange,
    });
    const account = { id: "email_account_one", label: "IMAP", enabled: true, adapterId: "imap" as const, host: "imap.example.com", port: 993, folder: "INBOX", tls: true as const, filterIds: [], pollIntervalSeconds: 60 };

    const messages = await adapter.lookback(account, "2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z", 250, { username: "support@example.com", password: "secret" });

    expect(messages).toHaveLength(1);
    expect(fetchRange).toHaveBeenCalledWith("INBOX", "2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z", 250);
  });

  it("continues IMAP range fetching when newer same-day messages fall after the requested end time", async () => {
    const transport = new TlsImapReadOnlyTransport({ host: "imap.example.com", username: "support@example.com", password: "secret" });
    vi.spyOn(transport as any, "examineIfNeeded").mockResolvedValue(undefined);
    vi.spyOn(transport as any, "command").mockResolvedValue(Buffer.from(`* SEARCH ${Array.from({ length: 150 }, (_, index) => index + 1).join(" ")}\r\nF1 OK`, "latin1"));
    const fetchPeek = vi.spyOn(transport, "fetchPeek").mockImplementation(async (_folder, uids) => uids.map((uid) => ({
      providerMessageId: `imap_uid_${uid}`,
      sender: "sender@example.com",
      recipients: [],
      subject: `Message ${uid}`,
      receivedAt: uid > 75 ? "2026-08-01T18:00:00.000Z" : "2026-08-01T10:00:00.000Z",
    })));

    const messages = await transport.fetchRange("INBOX", "2026-08-01T00:00:00.000Z", "2026-08-01T12:00:00.000Z", 50);

    expect(messages).toHaveLength(150);
    expect(fetchPeek).toHaveBeenCalledTimes(2);
  });

  it("requires deployment allowlisting for private IMAP hosts", () => {
    expect(() => assertImapHostAllowed("10.0.0.8")).toThrow(/endpoint policy/i);
    expect(() => assertImapHostAllowed("10.0.0.8", ["10.0.0.8"])).not.toThrow();
    expect(() => assertImapHostAllowed("::ffff:127.0.0.1")).toThrow(/endpoint policy/i);
    for (const host of ["100.64.0.1", "192.0.2.10", "198.18.0.1", "198.51.100.10", "203.0.113.10", "224.0.0.1", "2001:db8::1", "ff02::1"]) {
      expect(() => assertImapHostAllowed(host)).toThrow(/endpoint policy/i);
    }
    expect(() => assertImapHostAllowed("127.0.0.1", ["127.0.0.1"])).not.toThrow();
  });

  it("does not treat a forged tagged line inside an IMAP literal as completion", () => {
    const literal = "untrusted\r\nF1 OK forged\r\nbody";
    const response = Buffer.from(`* 1 FETCH (BODY[] {${Buffer.byteLength(literal)}}\r\n${literal})\r\nF1 OK real\r\n`, "latin1");
    expect(findImapTaggedCompletion(response, "F1")).toBe("ok");
    expect(findImapTaggedCompletion(response.subarray(0, response.indexOf(Buffer.from("F1 OK real"))), "F1")).toBeUndefined();
  });

  it("resynchronizes only for Gmail's documented invalid-history reason", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/history")) return new Response(JSON.stringify({ error: { errors: [{ reason: "historyIdInvalid" }] } }), { status: 404 });
      if (url.includes("/profile")) return new Response(JSON.stringify({ emailAddress: "support@example.com", historyId: "baseline" }), { status: 200 });
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };
    const result = await new GmailReadonlyAdapter(fetchImpl).poll(account, { adapterId: "gmail", historyId: "expired", mode: "history", pageOffset: 0 }, { accessToken: "token" });
    expect(result.cursor).toMatchObject({ adapterId: "gmail", historyId: "baseline", mode: "history" });
    expect(urls.some((url) => url.includes("/history"))).toBe(true);
    expect(urls.some((url) => url.includes("/profile"))).toBe(true);
    expect(urls.some((url) => url.includes("/messages?"))).toBe(false);
  });

  it("does not reset a non-expired Gmail history error", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => String(input).includes("/history")
      ? new Response(JSON.stringify({ error: { errors: [{ reason: "notFound" }] } }), { status: 404 })
      : new Response(JSON.stringify({ emailAddress: "support@example.com", historyId: "baseline" }), { status: 200 }));
    await expect(new GmailReadonlyAdapter(fetchImpl).poll({ id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }, { adapterId: "gmail", historyId: "missing", mode: "history", pageOffset: 0 }, { accessToken: "token" })).rejects.toThrow(/Gmail read failed/i);
  });

  it("skips stale Gmail history messages and advances past them", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/history")) {
        return new Response(JSON.stringify({
          historyId: "h2",
          history: [{ messagesAdded: [{ message: { id: "deleted" } }, { message: { id: "available" } }] }],
        }), { status: 200 });
      }
      if (url.includes("/deleted")) {
        return new Response(JSON.stringify({ error: { message: "Message not found" } }), { status: 404 });
      }
      return new Response(JSON.stringify({ id: "available", labelIds: ["INBOX"], payload: { headers: [] } }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };

    const result = await new GmailReadonlyAdapter(fetchImpl).poll(
      account,
      { adapterId: "gmail", historyId: "h1", mode: "history", pageOffset: 0 },
      { accessToken: "token" },
    );

    expect(result.messages.map((candidate) => candidate.providerMessageId)).toEqual(["available"]);
    expect(result.cursor).toEqual({ adapterId: "gmail", historyId: "h2", mode: "history", pageOffset: 0 });
  });

  it("uses a lightweight Gmail profile probe and derives role from the monitored mailbox", async () => {
    const urls: string[] = [];
    const redirects: unknown[] = [];
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      urls.push(String(input));
      redirects.push(init?.redirect);
      if (String(input).includes("/profile")) return new Response(JSON.stringify({ emailAddress: "support@example.com", historyId: "h0" }), { status: 200 });
      if (String(input).includes("/history")) return new Response(JSON.stringify({ historyId: "h1", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] }), { status: 200 });
      return new Response(JSON.stringify({ id: "m1", payload: { headers: [{ name: "From", value: "sender@example.com" }, { name: "To", value: "other@example.com" }, { name: "Cc", value: "cc-other@example.com" }] } }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };
    const adapter = new GmailReadonlyAdapter(fetchImpl);
    await adapter.probe(account, { accessToken: "token" });
    expect(urls).toEqual([expect.stringContaining("/profile")]);
    const baseline = await adapter.poll(account, undefined, { accessToken: "token" });
    expect(baseline.messages).toEqual([]);
    const result = await adapter.poll(account, baseline.cursor, { accessToken: "token" });
    expect(result.messages[0]?.recipientRole).toBe("unknown");
    expect(redirects.every((redirect) => redirect === "error")).toBe(true);
    expect(recipientRoleForMailbox("support@example.com", "other@example.com", "support@example.com", "", "")).toBe("cc");
  });

  it("rejects a Gmail profile bound to a different mailbox", async () => {
    const adapter = new GmailReadonlyAdapter(async () => new Response(JSON.stringify({ emailAddress: "other@example.com", historyId: "h0" }), { status: 200 }));
    await expect(adapter.probe({ id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }, { accessToken: "token" })).rejects.toThrow(/mailbox does not match/i);
  });

  it("baselines a new Gmail mailbox and migrates legacy initial cursors to history", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/profile")) return new Response(JSON.stringify({ emailAddress: "support@example.com", historyId: "h0" }), { status: 200 });
      if (url.includes("/history")) return new Response(JSON.stringify({ historyId: "h2", history: [{ messagesAdded: [{ message: { id: "m2" } }] }] }), { status: 200 });
      return new Response(JSON.stringify({ id: "m2", threadId: "t1", payload: { headers: [] } }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };
    const adapter = new GmailReadonlyAdapter(fetchImpl);
    const first = await adapter.poll(account, undefined, { accessToken: "token" });
    expect(first.messages).toEqual([]);
    expect(first.cursor).toEqual({ adapterId: "gmail", historyId: "h0", mode: "history", pageOffset: 0 });
    const result = await adapter.poll(account, { adapterId: "gmail", historyId: "h0", mode: "initial", pageToken: "obsolete", pageOffset: 0 }, { accessToken: "token" });
    expect(result.messages.map((message) => message.providerMessageId)).toEqual(["m2"]);
    expect(result.cursor).toEqual({ adapterId: "gmail", historyId: "h2", mode: "history", pageOffset: 0 });
    expect(urls.filter((url) => url.includes("/history"))).toHaveLength(1);
    expect(urls.some((url) => url.includes("pageToken=obsolete"))).toBe(false);
    expect(urls.filter((url) => url.includes("/messages?"))).toHaveLength(0);
  });

  it("pages Gmail lookback beyond the 50-message default", async () => {
    const listUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/messages?")) {
        listUrls.push(url);
        const second = url.includes("pageToken=next");
        return new Response(JSON.stringify(second
          ? { messages: [{ id: "m51" }] }
          : { messages: Array.from({ length: 50 }, (_, index) => ({ id: `m${index + 1}` })), nextPageToken: "next" }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: /\/m(\d+)/u.exec(url)?.[1], internalDate: String(Date.parse("2026-08-11T12:00:00.000Z")), payload: { headers: [] } }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };

    const messages = await new GmailReadonlyAdapter(fetchImpl).lookback(account, "2026-08-01T00:00:00.000Z", "2026-08-12T00:00:00.000Z", 51, { accessToken: "token" });

    expect(messages).toHaveLength(51);
    expect(listUrls).toHaveLength(2);
    expect(listUrls[1]).toContain("pageToken=next");
  });

  it("pages Graph lookback beyond the 50-message default", async () => {
    const pageUrls: string[] = [];
    const message = (id: string) => ({ id, from: { emailAddress: { address: "sender@example.com" } }, toRecipients: [{ emailAddress: { address: "support@example.com" } }], subject: id, body: { content: "body" }, receivedDateTime: "2026-08-11T12:00:00.000Z" });
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      pageUrls.push(url);
      return new Response(JSON.stringify(url.includes("skiptoken=next")
        ? { value: [message("m51")] }
        : { value: Array.from({ length: 50 }, (_, index) => message(`m${index + 1}`)), "@odata.nextLink": "https://graph.microsoft.com/v1.0/users/support%40example.com/mailFolders/inbox/messages?$skiptoken=next" }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "M365", enabled: true, adapterId: "microsoft-365" as const, mailbox: "support@example.com", folderId: "inbox", filterIds: [], pollIntervalSeconds: 60 };

    const messages = await new MicrosoftGraphReadonlyAdapter(fetchImpl).lookback(account, "2026-08-01T00:00:00.000Z", "2026-08-12T00:00:00.000Z", 51, { accessToken: "token" });

    expect(messages).toHaveLength(51);
    expect(pageUrls).toHaveLength(2);
    expect(pageUrls[1]).toContain("skiptoken=next");
  });

  it("does not classify a Graph message from the presence of an unrelated To header", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("delta")) return new Response(JSON.stringify({ value: [{ id: "m1", internetMessageId: "<m1>", conversationId: "c1", from: { emailAddress: { address: "sender@example.com" } }, toRecipients: [{ emailAddress: { address: "other@example.com" } }], ccRecipients: [{ emailAddress: { address: "cc-other@example.com" } }], subject: "Hello", body: { content: "body" }, receivedDateTime: "2026-01-01T00:00:00.000Z" }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/users/support%40example.com/mailFolders/inbox/messages/delta?$deltatoken=done" }), { status: 200 });
      throw new Error(`unexpected provider request ${url}`);
    });
    const result = await new MicrosoftGraphReadonlyAdapter(fetchImpl).poll({ id: "email_account_one", label: "M365", enabled: true, adapterId: "microsoft-365", mailbox: "support@example.com", folderId: "inbox", filterIds: [], pollIntervalSeconds: 60 }, undefined, { accessToken: "token" });
    expect(result.messages[0]?.recipientRole).toBe("unknown");
  });

  it("fetches Graph inline-only attachments referenced by bounded cid HTML", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/attachments")) {
        return new Response(JSON.stringify({ value: [{ id: "a1", name: "screenshot.png", contentType: "image/png", contentBytes: Buffer.from("png").toString("base64"), "@odata.type": "#microsoft.graph.fileAttachment" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ value: [{ id: "m1", internetMessageId: "<m1>", conversationId: "c1", from: { emailAddress: { address: "sender@example.com" } }, toRecipients: [{ emailAddress: { address: "support@example.com" } }], subject: "Inline", body: { content: '<p>See <img src="cid:inline-shot"></p>' }, receivedDateTime: "2026-01-01T00:00:00.000Z", hasAttachments: false }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/users/support%40example.com/mailFolders/inbox/messages/delta?$deltatoken=done" }), { status: 200 });
    });
    const result = await new MicrosoftGraphReadonlyAdapter(fetchImpl).poll({ id: "email_account_one", label: "M365", enabled: true, adapterId: "microsoft-365", mailbox: "support@example.com", folderId: "inbox", filterIds: [], pollIntervalSeconds: 60 }, undefined, { accessToken: "token" });
    expect(result.messages[0]?.attachments?.map((attachment) => attachment.filename)).toEqual(["screenshot.png"]);
    const calls = fetchImpl.mock.calls as Array<[string | URL, RequestInit?]>;
    expect(calls.some(([input, init]) => String(input).includes("/attachments") && init?.redirect === "error")).toBe(true);
  });

  it("uses Graph delivery headers when the monitored mailbox is not a visible recipient", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("delta")) return new Response(JSON.stringify({ value: [{ id: "m1", internetMessageId: "<m1>", conversationId: "c1", from: { emailAddress: { address: "sender@example.com" } }, toRecipients: [{ emailAddress: { address: "other@example.com" } }], internetMessageHeaders: [{ name: "Delivered-To", value: "support@example.com" }], subject: "Hello", body: { content: "body" }, receivedDateTime: "2026-01-01T00:00:00.000Z" }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/users/support%40example.com/mailFolders/inbox/messages/delta?$deltatoken=done" }), { status: 200 });
      throw new Error(`unexpected provider request ${url}`);
    });
    const result = await new MicrosoftGraphReadonlyAdapter(fetchImpl).poll({ id: "email_account_one", label: "M365", enabled: true, adapterId: "microsoft-365", mailbox: "support@example.com", folderId: "inbox", filterIds: [], pollIntervalSeconds: 60 }, undefined, { accessToken: "token" });
    expect(result.messages[0]?.recipientRole).toBe("delivery-metadata");
  });

  it("resumes Gmail history at a bounded page offset without skipping messages", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/history")) return new Response(JSON.stringify({ historyId: "h1", history: [{ messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }] }), { status: 200 });
      return new Response(JSON.stringify({ id: /\/m2/.test(url) ? "m2" : "m1", payload: { headers: [] } }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };
    const first = await new GmailReadonlyAdapter(fetchImpl, 1).poll(account, { adapterId: "gmail", historyId: "h0", mode: "history", pageOffset: 0 }, { accessToken: "token" });
    expect(first.messages.map((message) => message.providerMessageId)).toEqual(["m1"]);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toEqual({ adapterId: "gmail", historyId: "h0", pendingHistoryId: "h1", mode: "history", pageOffset: 1 });
    const second = await new GmailReadonlyAdapter(fetchImpl, 1).poll(account, first.cursor, { accessToken: "token" });
    expect(second.messages.map((message) => message.providerMessageId)).toEqual(["m2"]);
    expect(second.cursor).toEqual({ adapterId: "gmail", historyId: "h1", mode: "history", pageOffset: 0 });
  });

  it("keeps the original Gmail history query across provider pages", async () => {
    const historyUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/history")) {
        historyUrls.push(url);
        return new Response(JSON.stringify(url.includes("pageToken=p")
          ? { historyId: "h2", history: [{ messagesAdded: [{ message: { id: "m3" } }] }] }
          : { historyId: "h1", nextPageToken: "p", history: [{ messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: /\/m3/.test(url) ? "m3" : /\/m2/.test(url) ? "m2" : "m1", labelIds: ["INBOX"], payload: { headers: [] } }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 };
    const adapter = new GmailReadonlyAdapter(fetchImpl, 2);
    const first = await adapter.poll(account, { adapterId: "gmail", historyId: "base", mode: "history", pageOffset: 0 }, { accessToken: "token" });
    expect(first.messages.map((message) => message.providerMessageId)).toEqual(["m1", "m2"]);
    expect(first.cursor).toEqual({ adapterId: "gmail", historyId: "base", pendingHistoryId: "h1", mode: "history", pageToken: "p", pageOffset: 0 });
    const second = await adapter.poll(account, first.cursor, { accessToken: "token" });
    expect(second.messages.map((message) => message.providerMessageId)).toEqual(["m3"]);
    expect(second.cursor).toEqual({ adapterId: "gmail", historyId: "h2", mode: "history", pageOffset: 0 });
    expect(historyUrls).toHaveLength(2);
    expect(historyUrls.every((url) => url.includes("startHistoryId=base"))).toBe(true);
  });

  it("resumes a Graph delta page by offset before following its next link", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("skiptoken=next")) {
        return new Response(JSON.stringify({ value: [{ id: "m3", body: { content: "third" } }], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta?deltatoken=done" }), { status: 200 });
      }
      return new Response(JSON.stringify({ value: [{ id: "m1", body: { content: "first" } }, { id: "m2", body: { content: "second" } }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/delta?skiptoken=next" }), { status: 200 });
    });
    const account = { id: "email_account_one", label: "M365", enabled: true, adapterId: "microsoft-365" as const, mailbox: "support@example.com", folderId: "inbox", filterIds: [], pollIntervalSeconds: 60 };
    const adapter = new MicrosoftGraphReadonlyAdapter(fetchImpl, 10, 1);
    const first = await adapter.poll(account, undefined, { accessToken: "token" });
    expect(first.messages.map((message) => message.providerMessageId)).toEqual(["m1"]);
    expect(first.cursor).toMatchObject({ pageOffset: 1 });
    const second = await adapter.poll(account, first.cursor, { accessToken: "token" });
    expect(second.messages.map((message) => message.providerMessageId)).toEqual(["m2"]);
    expect(second.cursor).toMatchObject({ pageOffset: 0, deltaLink: expect.stringContaining("skiptoken=next") });
    const third = await adapter.poll(account, second.cursor, { accessToken: "token" });
    expect(third.messages.map((message) => message.providerMessageId)).toEqual(["m3"]);
    expect(urls[2]).toContain("skiptoken");
  });

  it("rejects Graph continuation URLs with alternate origins or URL credentials", async () => {
    for (const nextLink of [
      "https://graph.microsoft.com:444/v1.0/delta?skiptoken=bad",
      "https://user:pass@graph.microsoft.com/v1.0/delta?skiptoken=bad",
      "https://graph.microsoft.com/v1.0/delta?skiptoken=bad#fragment",
    ]) {
      const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ value: [], "@odata.nextLink": nextLink }), { status: 200 }));
      const adapter = new MicrosoftGraphReadonlyAdapter(fetchImpl);
      await expect(adapter.poll({ id: "email_account_one", label: "M365", enabled: true, adapterId: "microsoft-365", mailbox: "support@example.com", folderId: "inbox", filterIds: [], pollIntervalSeconds: 60 }, undefined, { accessToken: "token" })).rejects.toThrow(/origin/i);
    }
  });

  it("bounds deeply nested Gmail MIME parts even when they contain no attachments", async () => {
    let part: Record<string, unknown> = { mimeType: "multipart/mixed" };
    for (let depth = 0; depth < 34; depth += 1)
      part = { mimeType: "multipart/mixed", parts: [part] };
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/profile")) return new Response(JSON.stringify({ emailAddress: "support@example.com", historyId: "h0" }), { status: 200 });
      if (url.includes("/history")) return new Response(JSON.stringify({ historyId: "h1", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] }), { status: 200 });
      return new Response(JSON.stringify({ id: "m1", payload: part }), { status: 200 });
    });
    const adapter = new GmailReadonlyAdapter(fetchImpl);
    await expect(adapter.poll({ id: "email_account_one", label: "Gmail", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }, { adapterId: "gmail", historyId: "h0", mode: "history", pageOffset: 0 }, { accessToken: "token" })).rejects.toThrow(/MIME structure exceeds/i);
  });
});
