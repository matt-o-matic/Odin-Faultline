import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHarness, TEST_ORIGIN } from "./mcp-test-harness.js";
import { MCP_PRINCIPAL_HEADER } from "./principal.js";

const harnesses: Array<Awaited<ReturnType<typeof createMcpHarness>>> = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

async function harness() {
  const created = await createMcpHarness();
  harnesses.push(created);
  return created;
}

describe("Faultline MCP server", () => {
  it("negotiates the protocol and lists tools with security schemes on the wire", async () => {
    const { connect, member, rpc } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const initialized = (await rpc(tokens.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })).json();
    expect(initialized.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "faultline" },
    });
    const raw = (await rpc(tokens.access_token, "tools/list")).body;
    const tools = JSON.parse(raw).result.tools as Array<Record<string, any>>;
    const names = tools.map((tool) => tool.name);
    // The harness registers the work and observability routes; tools whose
    // routes live elsewhere are hidden here and covered by the route inventory test.
    expect(names).toEqual(expect.arrayContaining([
      "whoami", "search_incidents", "get_run", "get_run_blockers", "get_run_activity",
      "list_incident_attachments", "get_incident_attachment",
      "launch_investigation", "restart_investigation", "stop_now", "accept_failed_verification",
      "decide_publication_approval", "create_incident", "attach_incident_file", "close_incident",
    ]));
    expect(names).not.toContain("get_email_filters");
    for (const consoleOnly of ["delete_run", "delete_workspace", "cleanup_queue", "remove_queued_run"]) {
      expect(names).not.toContain(consoleOnly);
    }
    for (const tool of tools) {
      expect(tool.securitySchemes, tool.name).toEqual([{ type: "oauth2", scopes: [expect.stringMatching(/^faultline\.(read|write)$/)] }]);
      expect(tool._meta.securitySchemes, tool.name).toEqual(tool.securitySchemes);
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint, tool.name).toBe("boolean");
    }
    expect(raw).toContain('"securitySchemes":[{"type":"oauth2","scopes":["faultline.write"]}]');
    expect(raw).toContain('"_meta":{"securitySchemes":[{"type":"oauth2","scopes":["faultline.read"]}]}');
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    expect(byName.get_run.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.stop_now.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.launch_investigation.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(byName.close_incident.inputSchema.required).toEqual(expect.arrayContaining(["incidentId", "idempotencyKey"]));
    expect(byName.launch_investigation.inputSchema.properties).toHaveProperty("engineRoute");
  });

  it("acts as the approving member and attributes writes to them", async () => {
    const { connect, member, callTool, incident, store } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const created = await incident("org_alpha");
    const whoami = await callTool(tokens.access_token, "whoami");
    expect(whoami.body).toMatchObject({
      userId: `oidc:${matt.membership.membershipId}`,
      organizationId: "org_alpha",
      scopes: ["faultline.read", "faultline.write"],
    });
    expect(whoami.body!.effectivePermissions).toContain("investigations:manage");
    expect(whoami.body!.effectivePermissions).not.toContain("memberships:manage");
    const detail = await callTool(tokens.access_token, "get_incident", { incidentId: created.id });
    expect(detail.body).toMatchObject({ incident: { id: created.id }, updatedAt: expect.any(String) });
    const closed = await callTool(tokens.access_token, "close_incident", {
      incidentId: created.id,
      idempotencyKey: "test-close-1",
      expectedUpdatedAt: detail.body!.updatedAt,
    });
    expect(closed.isError).toBeFalsy();
    expect(closed.body).toMatchObject({ state: "closed", closure: { code: "not-an-issue", closedBy: `oidc:${matt.membership.membershipId}` } });
    expect((await store.getIncident(created.id, "org_alpha"))?.closure?.closedBy).toBe(`oidc:${matt.membership.membershipId}`);
  });

  it("refuses dot-segment ids that the injector would collapse onto another route", async () => {
    const { connect, member, callTool } = await harness();
    const tokens = await connect(await member("org_alpha", "matt", ["tenant-admin"]));
    for (const runId of [".", ".."]) {
      // Refused before any route runs, rather than reaching whatever the collapsed path matches.
      expect((await callTool(tokens.access_token, "get_run", { runId })).body).toEqual({
        error: "The tool could not complete. Try again or check the run in the Faultline console." });
    }
  });

  it("never lets a scope exceed the member's role or a read scope write", async () => {
    const { connect, member, callTool, incident, principals, service, app } = await harness();
    const created = await incident("org_alpha");
    const viewer = await member("org_alpha", "vera", ["viewer"]);
    const viewerTokens = await connect(viewer);
    const denied = await callTool(viewerTokens.access_token, "close_incident", { incidentId: created.id, idempotencyKey: "viewer-close-1" });
    expect(denied.isError).toBe(true);
    expect(denied.body).toMatchObject({ status: 403 });

    const operator = await member("org_alpha", "olga", ["operator"]);
    const readOnly = await connect(operator, { scope: "faultline.read" });
    expect(readOnly.scope).toBe("faultline.read");
    const insufficient = await callTool(readOnly.access_token, "close_incident", { incidentId: created.id, idempotencyKey: "read-close-1" });
    expect(insufficient.isError).toBe(true);
    expect(JSON.stringify(insufficient._meta)).toContain('error=\\"insufficient_scope\\"');
    expect((await callTool(readOnly.access_token, "get_incident", { incidentId: created.id })).isError).toBeFalsy();

    // The route itself enforces the ceiling even if a tool tried to write.
    const principal = (await service.authenticate(readOnly.access_token))!;
    const handle = principals.issue(principal);
    const bypass = await app.inject({
      method: "POST",
      url: `/api/incidents/${created.id}/close`,
      headers: { [MCP_PRINCIPAL_HEADER]: handle, origin: TEST_ORIGIN, host: "faultline.test", "x-forwarded-proto": "https", "idempotency-key": "ceiling-1" },
      payload: { code: "not-an-issue" },
    });
    expect(bypass.statusCode).toBe(403);
  });

  it("returns 404 for another tenant's objects", async () => {
    const { connect, member, callTool, incident } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const foreign = await incident("org_beta");
    const read = await callTool(tokens.access_token, "get_incident", { incidentId: foreign.id });
    expect(read).toMatchObject({ isError: true, body: { status: 404 } });
    const write = await callTool(tokens.access_token, "close_incident", { incidentId: foreign.id, idempotencyKey: "test-close-2" });
    expect(write).toMatchObject({ isError: true, body: { status: 404 } });
  });

  it("replays a retried write by idempotency key and refuses reuse for a different write", async () => {
    const { connect, member, callTool, incident } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const created = await incident("org_alpha");
    const first = await callTool(tokens.access_token, "close_incident", { incidentId: created.id, idempotencyKey: "close-replay-1", note: "False positive." });
    expect(first.isError).toBeFalsy();
    // The incident is now closed, so a fresh close would be refused; the retry replays instead.
    const retry = await callTool(tokens.access_token, "close_incident", { incidentId: created.id, idempotencyKey: "close-replay-1", note: "False positive." });
    expect(retry.body).toEqual(first.body);
    const fresh = await callTool(tokens.access_token, "close_incident", { incidentId: created.id, idempotencyKey: "close-replay-2" });
    expect(fresh).toMatchObject({ isError: true, body: { refused: true, error: "The incident is already closed." } });
    const conflict = await callTool(tokens.access_token, "close_incident", { incidentId: created.id, idempotencyKey: "close-replay-1", note: "Different." });
    expect(conflict).toMatchObject({ isError: true, body: { status: 409 } });
    const missingKey = await callTool(tokens.access_token, "reopen_incident", { incidentId: created.id });
    expect(missingKey).toMatchObject({ isError: true, body: { error: "Invalid tool arguments." } });
  });

  it("refuses writes on objects that changed since they were read", async () => {
    const { connect, member, callTool, incident } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const created = await incident("org_alpha");
    const stale = await callTool(tokens.access_token, "acknowledge_incident", {
      incidentId: created.id,
      idempotencyKey: "ack-stale-1",
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
    });
    expect(stale).toMatchObject({ isError: true, body: { refused: true } });
    expect(stale.body!.error).toContain("changed since you read it");
  });

  it("passes route refusals through, including the new intake routes", async () => {
    const { connect, member, callTool, incident } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const unconfigured = await callTool(tokens.access_token, "create_incident", {
      repositorySlug: "acme/unknown",
      description: "Checkout fails for every user.",
      idempotencyKey: "create-unconfigured-1",
    });
    expect(unconfigured).toMatchObject({ isError: true, body: { status: 400, code: "repository-not-configured" } });
    const created = await incident("org_alpha");
    const attachments = await callTool(tokens.access_token, "list_incident_attachments", { incidentId: created.id });
    expect(attachments.body).toMatchObject({ incidentId: created.id, attachments: [] });
    const blockers = await callTool(tokens.access_token, "get_run_blockers", { runId: "job_missing" });
    expect(blockers).toMatchObject({ isError: true, body: { status: 404 } });
  });

  it("returns textual run artifacts as text with their media type", async () => {
    const { artifactStorage, connect, member, incident, rpc, store } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const created = await incident("org_alpha");
    const job = await store.createJob(created.id, "org_alpha");
    const artifact = async (category: "patch" | "worktree-manifest" | "raw-log", contentType: string, bytes: Buffer) => {
      const stored = await artifactStorage.put("org_alpha", bytes, contentType);
      return store.createArtifact({
        organizationId: "org_alpha",
        actor: "dev_test",
        category,
        objectKey: stored.objectKey,
        contentType,
        byteLength: stored.byteLength,
        sha256: stored.sha256,
        jobId: job!.id,
        incidentId: created.id,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    };
    const diff = "diff --git a/src/pay.ts b/src/pay.ts\n--- a/src/pay.ts\n+++ b/src/pay.ts\n@@ -1 +1 @@\n-old\n+new — fixed\n";
    const manifest = JSON.stringify({ branch: "faultline/inc-1", files: ["src/pay.ts"] });
    const patch = await artifact("patch", "text/x-diff", Buffer.from(diff));
    const manifestArtifact = await artifact("worktree-manifest", "application/json", Buffer.from(manifest));
    const binary = await artifact("raw-log", "text/plain", Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const read = async (attachmentId: string) => (await rpc(tokens.access_token, "tools/call", {
      name: "get_incident_attachment",
      arguments: { incidentId: created.id, attachmentId },
    })).json<{ result: { content: Array<{ type: string; text: string }>; isError?: boolean } }>().result;

    const patchResult = await read(`run:${patch.id}`);
    expect(patchResult.isError).toBeFalsy();
    expect(patchResult.content[0]).toEqual({ type: "text", text: diff });
    expect(JSON.parse(patchResult.content[1]!.text)).toEqual({
      attachmentId: `run:${patch.id}`,
      originalBytes: Buffer.byteLength(diff),
      mediaType: "text/x-diff",
    });
    const manifestResult = await read(`run:${manifestArtifact.id}`);
    expect(manifestResult.content[0]).toEqual({ type: "text", text: manifest });
    expect(JSON.parse(manifestResult.content[1]!.text)).toMatchObject({ mediaType: "application/json" });
    const binaryResult = await read(`run:${binary.id}`);
    expect(JSON.parse(binaryResult.content[0]!.text)).toMatchObject({
      mediaType: "application/octet-stream",
      note: expect.stringContaining("binary"),
    });
  });

  it("ignores the internal principal header from outside the process", async () => {
    const { app, connect, member, principals, service } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const principal = (await service.authenticate(tokens.access_token))!;
    const handle = principals.issue(principal);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const external = await fetch(`http://127.0.0.1:${port}/api/incidents`, {
      headers: { [MCP_PRINCIPAL_HEADER]: handle },
    });
    expect(external.status).toBe(401);
    // The handle was not honored, and an injected request cannot guess one either.
    const guessed = await app.inject({ method: "GET", url: "/api/incidents", headers: { [MCP_PRINCIPAL_HEADER]: "guess" } });
    expect(guessed.statusCode).toBe(401);
    const used = await app.inject({ method: "GET", url: "/api/incidents", headers: { [MCP_PRINCIPAL_HEADER]: handle } });
    expect(used.statusCode).toBe(200);
    const replayed = await app.inject({ method: "GET", url: "/api/incidents", headers: { [MCP_PRINCIPAL_HEADER]: handle } });
    expect(replayed.statusCode).toBe(401);
  });

  it("answers notifications with 202 and rejects unknown methods", async () => {
    const { app, connect, member, rpc } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    const notification = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${tokens.access_token}` },
      payload: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(notification.statusCode).toBe(202);
    expect((await rpc(tokens.access_token, "resources/list")).json().error.code).toBe(-32601);
    expect((await app.inject({ method: "GET", url: "/mcp" })).statusCode).toBe(405);
  });
});
