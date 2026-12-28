import { randomUUID } from "node:crypto";
import {
  DEFAULT_ORGANIZATION_ID,
  type EmailIngestionConfiguration,
  type EmailIntakeRecord,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeDeveloperStation,
  observedError,
  OTHER_ORGANIZATION_ID,
  portalHeaders,
  portalRouteHarness,
} from "../portal-route-test-fixtures.js";
import { registerOperatorInsightRoutes } from "./operator-insight-routes.js";
import { registerWorkRoutes } from "./work-routes.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function harness(register = registerOperatorInsightRoutes) {
  const result = await portalRouteHarness(register);
  cleanups.push(result.close);
  return result;
}

describe("GET /api/jobs/:id/blockers", () => {
  it("explains what a run waits on from its projection, within the tenant", async () => {
    const { app, store } = await harness();
    const incident = (await store.recordError(observedError())).incident;
    const job = (await store.createJob(incident.id, DEFAULT_ORGANIZATION_ID))!;

    const queued = await app.inject({ method: "GET", url: `/api/jobs/${job.id}/blockers`, headers: portalHeaders("viewer") });
    expect(queued.statusCode).toBe(200);
    expect(queued.json()).toMatchObject({
      runId: job.id,
      state: "queued",
      waitingOn: "station",
      blockers: [{ kind: "no-eligible-station" }],
      stations: { eligible: 0 },
    });
    expect(queued.json().availableActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "cancel" }),
    ]));

    await store.updateJob(job.id, {
      state: "failed",
      failureCheckpoint: {
        stage: "verification",
        recoverableFrom: "verification",
        failedAt: "2026-07-27T12:10:00.000Z",
        detail: "npm test failed",
      },
    });
    const failed = await app.inject({ method: "GET", url: `/api/jobs/${job.id}/blockers`, headers: portalHeaders("viewer") });
    expect(failed.json()).toMatchObject({
      waitingOn: "operator",
      summary: "Failed at verification: npm test failed",
      attention: [expect.objectContaining({ reason: "verification-failed" })],
    });

    await store.updateJob(job.id, {
      state: "complete",
      providerReferences: [{
        organizationId: DEFAULT_ORGANIZATION_ID,
        adapterId: "github",
        kind: "pull-request",
        externalId: "12",
        url: "https://github.com/acme/payments/pull/12",
        status: "OPEN",
      }],
    });
    const complete = await app.inject({ method: "GET", url: `/api/jobs/${job.id}/blockers`, headers: portalHeaders("viewer") });
    expect(complete.json()).toMatchObject({
      waitingOn: "pull-request",
      blockers: [{ kind: "pull-request-merge" }],
    });

    expect((await app.inject({
      method: "GET",
      url: `/api/jobs/${job.id}/blockers`,
      headers: portalHeaders("tenant-admin", { "x-test-organization": OTHER_ORGANIZATION_ID }),
    })).statusCode).toBe(404);
  });
});

describe("GET /api/odin-reports", () => {
  it("pages every Bug Reporter submission in the tenant without source secrets", async () => {
    const { app, store, artifactStorage } = await harness();
    const mapping = {
      label: "Payments reporter",
      odinTenantId: randomUUID(),
      odinProjectId: randomUUID(),
      repositorySlug: "acme/payments",
      reporterOrigin: "https://bugs.example.com",
      enabled: true,
    };
    const created = await store.odin.save(DEFAULT_ORGANIZATION_ID, "test:admin", mapping);
    const source = (await store.odin.authenticate(DEFAULT_ORGANIZATION_ID, created.source.id, created.token!))!;
    for (const reportId of ["report-a", "report-b"]) {
      const stored = await artifactStorage.put(DEFAULT_ORGANIZATION_ID, Buffer.from("{}"), "application/json");
      await store.odin.ingest(source, {
        odinTenantId: mapping.odinTenantId,
        odinProjectId: mapping.odinProjectId,
        reportId,
        description: `Problem ${reportId}`,
        reportUrl: `https://bugs.example.com/?reportId=${reportId}`,
        capturedAt: new Date().toISOString(),
        priority: "Normal",
        evidence: {},
      }, {
        id: `art_${randomUUID()}`,
        organizationId: DEFAULT_ORGANIZATION_ID,
        category: "normalized-event",
        objectKey: stored.objectKey,
        byteLength: stored.byteLength,
        sha256: stored.sha256,
        contentType: "application/json",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }
    const first = await app.inject({ method: "GET", url: "/api/odin-reports?pageSize=1", headers: portalHeaders("viewer") });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      page: 1,
      pageSize: 1,
      total: 2,
      items: [{
        sourceId: created.source.id,
        sourceLabel: "Payments reporter",
        repositorySlug: "acme/payments",
        incident: { state: "open" },
      }],
    });
    expect(first.body).not.toMatch(/tokenHash/u);
    const second = await app.inject({ method: "GET", url: "/api/odin-reports?page=2&pageSize=1", headers: portalHeaders("viewer") });
    expect(second.json().items).toHaveLength(1);
    expect(second.json().items[0].reportId).not.toBe(first.json().items[0].reportId);
    expect((await app.inject({ method: "GET", url: "/api/odin-reports?pageSize=500", headers: portalHeaders("viewer") })).statusCode)
      .toBe(400);
    const other = await app.inject({
      method: "GET",
      url: "/api/odin-reports",
      headers: portalHeaders("tenant-admin", { "x-test-organization": OTHER_ORGANIZATION_ID }),
    });
    expect(other.json()).toMatchObject({ total: 0, items: [] });
  });
});

describe("POST /api/email-ingestion/filters/dry-run", () => {
  const account = (filterIds: string[]) => ({
    id: "email_account_support",
    label: "Support",
    adapterId: "gmail" as const,
    mailbox: "support@example.com",
    filterIds,
  });
  const filter = (id: string, subjectPattern: string) => ({
    id,
    label: id,
    subjectPattern,
    target: { kind: "repository" as const, repositorySlug: "acme/payments" },
  });
  const intake = (id: string, subject: string, receivedAt: string): EmailIntakeRecord => ({
    id,
    organizationId: DEFAULT_ORGANIZATION_ID,
    receiptId: `email_receipt_${id.slice("email_intake_".length)}`,
    accountId: "email_account_support",
    sender: "customer@example.com",
    recipients: ["support@example.com"],
    recipientRole: "to",
    subject,
    normalizedBody: "Body text",
    authoredContribution: "Body text",
    disposition: "actionable",
    status: "unmatched",
    issues: [],
    issueIds: [],
    incidentIds: [],
    attachmentIds: [],
    receivedAt,
    createdAt: receivedAt,
    updatedAt: receivedAt,
    processingAttempts: 0,
  });

  it("evaluates a proposed filter set against the last seven days and saves nothing", async () => {
    const { app, store } = await harness();
    const current = await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID);
    await store.publishRepositoryConfiguration({
      expectedRevisionId: current.revisionId,
      auditReason: "Seed email filters",
      configuration: {
        ...current.configuration,
        emailIngestion: {
          // Disabled so no mailbox credential is needed; the evaluation
          // follows filter assignment, as the saved per-intake rerun does.
          accounts: [{ ...account(["email_filter_refund"]), enabled: false }],
          filters: [filter("email_filter_refund", "refund")],
        } as unknown as EmailIngestionConfiguration,
      },
    } as never, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const now = Date.now();
    const recent = new Date(now - 60 * 60_000).toISOString();
    for (const record of [
      intake("email_intake_a", "refund failed", recent),
      intake("email_intake_b", "checkout broken", recent),
      intake("email_intake_c", "lunch plans", recent),
      intake("email_intake_d", "refund at checkout", recent),
      intake("email_intake_old", "checkout broken last month", new Date(now - 8 * 86_400_000).toISOString()),
    ]) await store.saveEmailIntake(record);
    const before = {
      intakes: JSON.stringify(await store.listEmailIntakes(DEFAULT_ORGANIZATION_ID, 500)),
      audits: (await store.listAudits(DEFAULT_ORGANIZATION_ID, 2_000)).length,
    };
    const proposal = {
      emailIngestion: {
        accounts: [account(["email_filter_checkout"])],
        filters: [filter("email_filter_checkout", "checkout")],
      },
    };

    expect((await app.inject({
      method: "POST",
      url: "/api/email-ingestion/filters/dry-run",
      headers: portalHeaders("operator"),
      payload: proposal,
    })).statusCode).toBe(403);

    const response = await app.inject({
      method: "POST",
      url: "/api/email-ingestion/filters/dry-run",
      headers: portalHeaders("tenant-admin"),
      payload: proposal,
    });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.totals).toEqual({
      evaluated: 4,
      matched: 1,
      caught: 1,
      suppressed: 1,
      unmatched: 1,
      targetsChanged: 2,
    });
    const outcomes = Object.fromEntries(result.items.map((item: { intakeId: string; outcome: string }) =>
      [item.intakeId, item.outcome]));
    expect(outcomes).toEqual({
      email_intake_a: "suppressed",
      email_intake_b: "caught",
      email_intake_c: "unmatched",
      email_intake_d: "matched",
    });
    expect(result).toMatchObject({ truncated: false, window: { days: 7, maximumIntakes: 500 } });

    // No assessment, audit, or configuration change was saved.
    expect(JSON.stringify(await store.listEmailIntakes(DEFAULT_ORGANIZATION_ID, 500))).toBe(before.intakes);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID, 2_000)).length).toBe(before.audits);
    expect((await store.listEmailConfiguration(DEFAULT_ORGANIZATION_ID)).filters.map((item) => item.id))
      .toEqual(["email_filter_refund"]);

    for (const payload of [
      {},
      { emailIngestion: { accounts: [account(["email_filter_missing"])], filters: [] } },
      { emailIngestion: { accounts: [], filters: [filter("email_filter_bad", "(a+)+(")] } },
      { ...proposal, save: true },
    ]) {
      expect((await app.inject({
        method: "POST",
        url: "/api/email-ingestion/filters/dry-run",
        headers: portalHeaders("tenant-admin"),
        payload,
      })).statusCode, JSON.stringify(payload)).toBe(400);
    }
  });
});

describe("GET /api/jobs/:id/activity?sync=1", () => {
  it("requests one rate-limited T3 sync without changing the plain read", async () => {
    const { app, store } = await harness(registerWorkRoutes);
    const station = await activeDeveloperStation(store);
    const incident = (await store.recordError(observedError())).incident;
    const job = (await store.createJob(incident.id, DEFAULT_ORGANIZATION_ID))!;
    await store.updateJob(job.id, {
      state: "complete",
      engineId: "t3",
      engineSessionId: "thread_once",
      t3ThreadId: "thread_once",
      engineWorkspace: {
        status: "retained",
        stationId: station.id,
        retainedAt: "2026-07-27T12:00:00.000Z",
      },
    });
    const syncCommands = async () => (await store.listCommands(DEFAULT_ORGANIZATION_ID))
      .filter((command) => command.envelope.type === "developer.investigation.sync-session");

    const plain = await app.inject({ method: "GET", url: `/api/jobs/${job.id}/activity`, headers: portalHeaders("viewer") });
    expect(plain.statusCode).toBe(200);
    expect(plain.json()).not.toHaveProperty("t3Sync");
    expect(await syncCommands()).toHaveLength(0);

    const synced = await app.inject({ method: "GET", url: `/api/jobs/${job.id}/activity?sync=1`, headers: portalHeaders("viewer") });
    expect(synced.statusCode).toBe(200);
    expect(synced.json().t3Sync).toMatchObject({ status: "requested" });
    expect(await syncCommands()).toEqual([
      expect.objectContaining({
        envelope: expect.objectContaining({ target: { kind: "agent", agentId: station.id } }),
      }),
    ]);

    const throttled = await app.inject({ method: "GET", url: `/api/jobs/${job.id}/activity?sync=1`, headers: portalHeaders("viewer") });
    expect(throttled.json().t3Sync).toMatchObject({ status: "throttled" });
    expect(await syncCommands()).toHaveLength(1);

    expect((await app.inject({ method: "GET", url: `/api/jobs/${job.id}/activity?sync=yes`, headers: portalHeaders("viewer") })).statusCode)
      .toBe(400);
    expect((await app.inject({
      method: "GET",
      url: `/api/jobs/${job.id}/activity?sync=1`,
      headers: portalHeaders("tenant-admin", { "x-test-organization": OTHER_ORGANIZATION_ID }),
    })).statusCode).toBe(404);
    expect(await syncCommands()).toHaveLength(1);
  });
});
