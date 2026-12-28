import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EmailIssueCandidate, TriageTask } from "@faultline/contracts";
import { projectEmailIncidents } from "./email-intake/email-incidents.js";
import { BrokerStore } from "./store.js";
import { applyDuplicateClassification } from "./store-duplicate-classification.js";
import type { BrokerData } from "./store-data.js";

const organizationId = "org_alpha";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-combined-"));
  directories.push(directory);
  const store = new BrokerStore(join(directory, "state.json"));
  await store.initialize();
  return store;
}

const intake = {
  id: "email_intake_split",
  organizationId,
  accountId: "email_account_one",
  receiptId: "email_receipt_split",
  conversationId: "email_conversation_split",
  sender: "reporter@example.com",
  subject: "Three things are broken",
} as const;

function issue(id: string, title: string): EmailIssueCandidate {
  return {
    id,
    category: "bug-backend",
    confidence: 0.95,
    rationale: `${title} reproduced`,
    title,
    summary: `${title} for support users`,
    targetId: "acme/app",
    sourceSpans: [{ start: 0, end: 5 }],
    attachments: [],
  } as EmailIssueCandidate;
}

async function splitEmail(store: BrokerStore, titles: string[]) {
  const incidents = [];
  for (const [index, title] of titles.entries()) {
    const projected = projectEmailIncidents({
      intake,
      receipt: { id: intake.receiptId },
      issue: issue(`email_issue_${index + 1}`, title),
      repositorySlug: "acme/app",
      occurredAt: `2026-08-10T00:0${index}:00.000Z`,
    });
    incidents.push((await store.createEmailIncident(projected)).incident);
  }
  return incidents;
}

function launchInput(incidentId: string, combinedIncidentIds: string[]) {
  return {
    organizationId,
    incidentId,
    actor: "oidc:test:admin",
    operationKey: `email-launch:${intake.id}:email_issue_1`,
    objectKey: "org_alpha/snapshot-combined",
    contentType: "application/json",
    byteLength: 10,
    sha256: "a".repeat(64),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    combinedIncidentIds,
  };
}

describe("combined email incident investigations", () => {
  it("detaches a settled combined child when promoting its own email investigation", async () => {
    const store = await temporaryStore();
    const [primary, child] = await splitEmail(store, ["Primary", "Child"]);
    const shared = await store.createEmailLaunch(launchInput(primary!.id, [child!.id]));
    await store.updateJob(shared!.job.id, { state: "failed" });
    const independent = await store.createEmailLaunch({ ...launchInput(child!.id, []), operationKey: "email-launch:child" });
    expect(independent?.job).toMatchObject({ incidentId: child!.id, state: "queued" });
    expect((await store.getIncident(child!.id, organizationId))?.combinedInvestigation).toBeUndefined();
    await store.retryJob(organizationId, shared!.job.id, "operator");
    expect((await store.getIncidentDetail(child!.id, organizationId))?.investigation?.id).toBe(independent!.job.id);
  });

  it.each(["blocked", "cancelled", "duplicate"] as const)("starts independent work after a combined run without reviving an old %s job", async (state) => {
    const store = await temporaryStore();
    const [primary, child] = await splitEmail(store, ["Primary", "Previously investigated child"]);
    const oldOwnRun = await store.createJob(child!.id, organizationId);
    await store.updateJob(oldOwnRun!.id, { state });
    const shared = await store.createEmailLaunch(launchInput(primary!.id, [child!.id]));
    await store.updateJob(shared!.job.id, { state: "failed" });
    const independent = await store.createJob(child!.id, organizationId);
    expect(independent?.state).toBe("queued");
    expect(independent?.id).not.toBe(oldOwnRun!.id);
    expect((await store.getIncident(child!.id, organizationId))?.combinedInvestigation).toBeUndefined();
    const retry = await store.retryJob(organizationId, shared!.job.id, "operator");
    expect(retry?.id).toBe(shared!.job.id);
    expect((await store.getIncidentDetail(child!.id, organizationId))?.investigation?.id).toBe(independent!.id);
  });

  it("combines another source into an email primary and retains click order, evidence, and lifecycle", async () => {
    const store = await temporaryStore();
    const provider = await store.saveProviderRegistration({ adapterId: "github", label: "GitHub", baseUrl: "https://github.com", enabled: true }, "operator", organizationId);
    const registrationId = provider.configuration.providerRegistrations[0]!.id;
    await store.saveRepositoryPolicy({ slug: "acme/app", defaultBranch: "main", testCommands: [],
      scm: { adapterId: "github", registrationId }, tracker: { adapterId: "github", registrationId },
      associations: { services: [], processes: [], logPaths: [] },
    }, "operator", organizationId);
    const [primary, email] = await splitEmail(store, ["Email primary", "Email detail"]);
    const telemetry = (await store.recordError({
      organizationId, source: "flat-file", service: "cross-source", environment: "production",
      severity: "error", message: "Cross-source failure evidence", occurredAt: "2026-09-25T00:00:00.000Z",
      repository: { slug: "acme/app" }, attributes: {},
    })).incident;
    const job = await store.createJob(primary!.id, organizationId, undefined, {
      actor: "operator", combinedIncidentIds: [telemetry.id, email!.id],
    });
    expect(job).toMatchObject({ incidentId: primary!.id, combinedIncidentIds: [telemetry.id, email!.id] });
    const list = await store.listIncidents({ organizationId, page: 1, pageSize: 1, sort: "newest" });
    expect(list).toMatchObject({ total: 1, items: [{ id: primary!.id, combinedIncidentCount: 2 }] });
    const task = await store.claimNextTriageTask("dev_station", organizationId);
    expect(task?.incidentId).toBe(telemetry.id);
    const triaged = await store.updateTriageTask(task!.id, {
      state: "complete", claimAttempt: task!.attempts, result: {
        engine: { adapterId: "codex", accountId: "acct_test" },
        nano: { classification: "fatal", confidence: 1, rationale: "Fatal test failure", resolvedModel: "test" },
        mini: { severity: "error", recovery: "unhandled", userImpact: "moderate", confidence: 1, rationale: "Test triage", resolvedModel: "test" },
      },
    });
    expect(triaged?.job).toBeUndefined();
    expect((await store.getIncidentDetail(telemetry.id, organizationId))?.investigation?.id).toBe(job!.id);
    const claim = await store.claimNextJob("dev_station", new Set(["acme/app"]), organizationId, 60);
    expect(claim?.combinedIncidents?.map((incident) => incident.id)).toEqual([telemetry.id, email!.id]);
    expect(claim?.combinedIncidents?.[0]?.error.message).toBe("Cross-source failure evidence");
    expect((await store.getIncident(telemetry.id, organizationId))?.status).toBe("investigating");
    expect((await store.listIncidentLinkedDuplicates(organizationId, primary!.id, 2, 1, "combined"))?.items).toHaveLength(1);
    expect(await store.listIncidentLinkedDuplicates("org_other", primary!.id, 1, 10, "combined")).toBeUndefined();
    await store.updateJob(job!.id, { state: "blocked" });
    expect((await store.listIncidents({ organizationId, page: 1, pageSize: 1, sort: "attention", attention: true })).total).toBe(1);
  });

  it("does not let pending duplicate classification collapse a combined primary", async () => {
    const store = await temporaryStore();
    const [primary, child] = await splitEmail(store, ["Primary", "Combined child"]);
    const shared = await store.createEmailLaunch(launchInput(primary!.id, [child!.id]));
    const attached = (await store.getIncident(child!.id, organizationId))!;
    const other = { ...primary!, id: "inc_other" };
    const data = { incidents: [primary!, attached, other], jobs: [shared!.job] } as BrokerData;
    const task = { createdAt: "2026-09-25T00:00:00.000Z", duplicateCandidates: [{ incidentId: other.id }] } as TriageTask;
    applyDuplicateClassification(data, task, primary!, {
      verdict: "likely-duplicate", candidateIncidentId: other.id, causalEvidence: "Same failure", rationale: "Test classification",
      failOpen: false, classifiedAt: "2026-09-25T01:00:00.000Z",
    }, "2026-09-25T01:00:00.000Z");
    expect(primary!.duplicateOfIncidentId).toBeUndefined();
    expect(primary!.duplicateSuggestion?.incidentId).toBe(other.id);
  });

  it.each(["queued", "archived"])("detaches combined children when their %s run is deleted", async (mode) => {
    const store = await temporaryStore();
    const [primary, child] = await splitEmail(store, ["Primary", "Child"]);
    const launch = await store.createEmailLaunch(launchInput(primary!.id, [child!.id]));
    if (mode === "queued") {
      await store.removeQueuedJobs(organizationId, "operator", { scope: "selected", jobIds: [launch!.job.id] });
    } else {
      await store.updateJob(launch!.job.id, { state: "failed" });
      await store.setJobArchived(organizationId, launch!.job.id, "operator", true);
      await store.deleteArchivedJob(organizationId, launch!.job.id, "operator");
    }
    expect((await store.getIncident(child!.id, organizationId))?.combinedInvestigation).toBeUndefined();
    expect((await store.listIncidents({ organizationId, page: 1, pageSize: 10, sort: "newest" })).total).toBe(2);
  });

  it("keeps computed priority on manual launch and preserves an explicit override on relaunch", async () => {
    const store = await temporaryStore();
    const [incident] = await splitEmail(store, ["Login fails"]);
    const job = await store.createJob(incident!.id, organizationId);
    expect(job?.priority?.manual).toBeUndefined();
    expect(job?.priority?.computed).toBe(incident!.priority?.computed);
    await store.setJobPriority(organizationId, job!.id, 42, "oidc:test:admin");
    await store.updateJob(job!.id, { state: "failed" });
    const relaunched = await store.createJob(incident!.id, organizationId);
    expect(relaunched?.priority?.manual).toBe(42);
  });

  it("lists siblings from the same email with a combinable verdict", async () => {
    const store = await temporaryStore();
    const [primary, second, third] = await splitEmail(store, [
      "Login fails",
      "Export times out",
      "Invoice totals wrong",
    ]);
    const other = projectEmailIncidents({
      intake: { ...intake, id: "email_intake_other", receiptId: "email_receipt_other" },
      receipt: { id: "email_receipt_other" },
      issue: issue("email_issue_other", "Unrelated email"),
      repositorySlug: "acme/app",
    });
    await store.createEmailIncident(other);

    const siblings = await store.listIncidentEmailSiblings(organizationId, primary!.id);
    expect(siblings?.intakeId).toBe(intake.id);
    expect(siblings?.subject).toBe(intake.subject);
    expect(siblings?.items.map((item) => item.id)).toEqual([second!.id, third!.id]);
    expect(siblings?.items.every((item) => item.combinable)).toBe(true);
    expect(await store.listIncidentEmailSiblings(organizationId, "inc_missing")).toBeUndefined();

    const telemetry = await store.recordError({
      organizationId,
      source: "flat-file",
      service: "payments",
      environment: "production",
      severity: "error",
      message: "Settlement timed out",
      occurredAt: "2026-08-10T00:00:00.000Z",
      repository: { slug: "acme/app" },
      attributes: {},
    });
    expect(await store.listIncidentEmailSiblings(organizationId, telemetry.incident.id))
      .toEqual({ items: [] });
  });

  it("folds selected siblings into one run and mirrors that run's lifecycle onto them", async () => {
    const store = await temporaryStore();
    const [primary, second, third] = await splitEmail(store, [
      "Login fails",
      "Export times out",
      "Invoice totals wrong",
    ]);

    const launch = await store.createEmailLaunch(
      launchInput(primary!.id, [second!.id, third!.id]),
    );
    expect(launch?.created).toBe(true);
    expect(launch?.job.combinedIncidentIds).toEqual([second!.id, third!.id]);
    expect(launch?.job.priority?.manual).toBeUndefined();

    const combinedDetail = await store.getIncidentDetail(second!.id, organizationId);
    expect(combinedDetail?.incident.combinedInvestigation).toMatchObject({
      jobId: launch!.job.id,
      primaryIncidentId: primary!.id,
      combinedBy: "oidc:test:admin",
    });
    expect(combinedDetail?.incident).toMatchObject({ state: "open", status: "queued" });
    expect(combinedDetail?.incident.priority?.manual).toBeUndefined();
    expect(combinedDetail?.investigation?.id).toBe(launch!.job.id);
    expect(combinedDetail?.manualStart).toMatchObject({
      allowed: false,
      code: "combined-investigation",
    });

    const afterLaunch = await store.listIncidentEmailSiblings(organizationId, primary!.id);
    expect(afterLaunch?.items.map((item) => [item.id, item.combinable])).toEqual([
      [second!.id, false],
      [third!.id, false],
    ]);
    expect(afterLaunch?.items[0]?.combinableReason).toMatch(/already combined/i);

    const claim = await store.claimNextJob(
      "dev_station",
      new Set(["acme/app"]),
      organizationId,
      60,
    );
    expect(claim?.id).toBe(launch!.job.id);
    expect(claim?.combinedIncidents?.map((incident) => incident.id))
      .toEqual([second!.id, third!.id]);
    expect((await store.getIncident(third!.id, organizationId)))
      .toMatchObject({ state: "active", status: "investigating" });

    const ownership = {
      organizationId,
      workerId: "dev_station",
      claimAttempt: claim!.attempts,
    };
    await store.updateJob(launch!.job.id, { state: "preparing-worktree" }, ownership);
    await store.updateJob(launch!.job.id, { state: "running-engine" }, ownership);
    const timelines = () => Promise.all([primary, second, third].map(async (incident) =>
      (await store.getIncident(incident!.id, organizationId))!.timeline));
    const beforeProgress = await timelines();
    for (let report = 0; report < 3; report += 1) {
      await store.updateJob(launch!.job.id, { state: "running-engine" }, ownership);
    }
    expect(await timelines()).toEqual(beforeProgress);
    await store.updateJob(launch!.job.id, { state: "verifying" }, ownership);
    await store.updateJob(launch!.job.id, {
      state: "complete",
      message: "Opened one pull request for all three issues.",
      providerReferences: [{
        organizationId,
        adapterId: "github",
        kind: "pull-request",
        externalId: "7",
        url: "https://github.com/acme/app/pull/7",
        status: "OPEN",
        title: "Fix three support issues",
      }],
    }, ownership);

    for (const id of [primary!.id, second!.id, third!.id]) {
      const incident = await store.getIncident(id, organizationId);
      expect(incident).toMatchObject({
        state: "active",
        status: "triaged",
        pullRequestUrl: "https://github.com/acme/app/pull/7",
      });
    }
    await store.updateJob(launch!.job.id, {
      state: "complete",
      message: "Pull request merged.",
      providerReferences: [{
        organizationId,
        adapterId: "github",
        kind: "pull-request",
        externalId: "7",
        url: "https://github.com/acme/app/pull/7",
        status: "MERGED",
        title: "Fix three support issues",
      }],
    });
    for (const id of [primary!.id, second!.id, third!.id]) {
      expect(await store.getIncident(id, organizationId)).toMatchObject({
        state: "closed",
        status: "resolved",
        closure: { code: "already-addressed", closedBy: "system:pr-merge" },
      });
    }
    const secondTimeline = (await store.getIncident(second!.id, organizationId))!.timeline;
    expect(secondTimeline.map((event) => event.label)).toEqual(expect.arrayContaining([
      "Combined into investigation",
      "Developer worker claimed combined incident",
    ]));
  });

  it("re-promotes a settled run as a fresh sequenced launch and stays idempotent while queued", async () => {
    const store = await temporaryStore();
    const [primary, second, third] = await splitEmail(store, [
      "Login fails",
      "Export times out",
      "Invoice totals wrong",
    ]);
    const launch = await store.createEmailLaunch(
      launchInput(primary!.id, [second!.id, third!.id]),
    );
    const claim = await store.claimNextJob("dev_station", new Set(["acme/app"]), organizationId, 60);
    const ownership = { organizationId, workerId: "dev_station", claimAttempt: claim!.attempts };
    for (const state of ["preparing-worktree", "running-engine", "verifying", "complete"] as const) {
      await store.updateJob(launch!.job.id, { state }, ownership);
    }
    expect((await store.getIncident(second!.id, organizationId))?.state).toBe("active");

    // The first run settled without a change, so promoting again starts a
    // fresh launch under a sequenced key and folds the siblings into it.
    const again = await store.createEmailLaunch({
      ...launchInput(primary!.id, [second!.id, third!.id]),
      objectKey: "org_alpha/snapshot-combined-2",
      sha256: "b".repeat(64),
    });
    expect(again?.created).toBe(true);
    expect(again?.job.id).not.toBe(launch!.job.id);
    expect(again?.artifact.operationKey).toBe(`email-launch:${intake.id}:email_issue_1#2`);
    expect(again?.job.combinedIncidentIds).toEqual([second!.id, third!.id]);
    expect((await store.getIncident(second!.id, organizationId))?.combinedInvestigation?.jobId)
      .toBe(again!.job.id);
    // A byte-identical resubmission while that new run is queued is the
    // idempotent retry case and returns the same launch.
    const retry = await store.createEmailLaunch({
      ...launchInput(primary!.id, [second!.id, third!.id]),
      objectKey: "org_alpha/snapshot-combined-3",
      sha256: "b".repeat(64),
    });
    expect(retry).toMatchObject({ created: false, job: { id: again!.job.id } });
  });

  it("rejects siblings from another email, closed siblings, and self-combination", async () => {
    const store = await temporaryStore();
    const [primary, second] = await splitEmail(store, ["Login fails", "Export times out"]);
    const other = (await store.createEmailIncident(projectEmailIncidents({
      intake: { ...intake, id: "email_intake_other", receiptId: "email_receipt_other" },
      receipt: { id: "email_receipt_other" },
      issue: issue("email_issue_other", "Unrelated email"),
      repositorySlug: "acme/app",
    }))).incident;

    await expect(store.createEmailLaunch(launchInput(primary!.id, [other.id])))
      .rejects.toThrow(/same email/i);
    await expect(store.createEmailLaunch(launchInput(primary!.id, [primary!.id])))
      .rejects.toThrow(/itself/i);

    await store.closeIncident(
      organizationId,
      second!.id,
      { code: "not-an-issue" },
      "oidc:test:admin",
    );
    await expect(store.createEmailLaunch(launchInput(primary!.id, [second!.id])))
      .rejects.toThrow(/closed/i);
    expect((await store.getIncidentDetail(primary!.id, organizationId))?.investigation)
      .toBeUndefined();
  });
});
