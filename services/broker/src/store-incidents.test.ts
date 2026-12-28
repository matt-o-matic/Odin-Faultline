import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type CommandEnvelope,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateTransactionScope } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import { IncidentLifecycleStore } from "./store-incident-lifecycle.js";
import { StoreContext } from "./store-context.js";
import { ensureJob } from "./store-investigation-promotion.js";
import { normalizeIncident } from "./incident-state-normalization.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("incident operations", () => {
  it("suppresses only the normalized event signature while retaining counted telemetry", async () => {
    const store = await temporaryStore();
    const first = await store.recordError(observedError({
      message: "Settlement timed out requestId=abc-123",
      stack: "TimeoutError: Settlement timed out\n  at settle (src/payments.ts:42:18)",
    }));
    const preview = await store.previewEventSignatureSuppression(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
    );
    expect(preview).toMatchObject({
      incidentId: first.incident.id,
      matchingIncidents: 1,
      matchingOccurrences: 1,
      signature: {
        source: "flat-file",
        service: "payments",
        normalizedMessage: "settlement timed out",
      },
    });

    const created = await store.suppressEventSignature(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
      {
        signature: preview!.signature.signature,
        reason: "Provider timeout is non-actionable during migration",
        owner: "Payments platform",
      },
      "oidc:test:admin",
    );
    expect(created?.incident.timeline[0]?.label)
      .toBe("Event signature suppressed");
    expect(created?.incident).toMatchObject({
      state: "closed",
      closure: {
        code: "irrelevant",
        closedBy: "oidc:test:admin",
      },
    });
    expect((await store.getTriageTask(first.triageTask!.id))?.state)
      .toBe("failed");

    const delivery = {
      deliveryId: "evt_suppressed-recurrence",
      error: observedError({
        message: "Settlement timed out requestId=xyz-789",
        stack: "TimeoutError: Settlement timed out\n  at settle (src/payments.ts:99:2)",
        occurredAt: "2026-07-24T18:05:00.000Z",
      }),
    };
    const recurrence = await store.recordErrorBatch(
      DEFAULT_ORGANIZATION_ID,
      [delivery],
    );
    expect(recurrence.results[0]).toMatchObject({
      created: false,
      incident: { id: first.incident.id, occurrences: 2 },
      suppressedBy: {
        id: created?.suppression.id,
        matchingOccurrences: 1,
      },
    });
    expect((await store.recordErrorBatch(
      DEFAULT_ORGANIZATION_ID,
      [delivery],
    )).results).toEqual([]);
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items).toHaveLength(0);

    const different = await store.recordError(observedError({
      message: "RangeError: payment total exceeded safe integer",
      stack: "RangeError: payment total exceeded safe integer\n  at settle (src/payments.ts:42:18)",
      occurredAt: "2026-07-24T18:06:00.000Z",
    }));
    expect(different).toMatchObject({ created: true });
    expect(different.incident.id).not.toBe(first.incident.id);
    expect(different.suppressedBy).toBeUndefined();

    const audits = await store.listAudits(DEFAULT_ORGANIZATION_ID);
    expect(audits).toContainEqual(expect.objectContaining({
      action: "incident.signature-suppression.create",
      actor: "oidc:test:admin",
      targetId: first.incident.id,
      reason: expect.stringContaining("Payments platform"),
    }));
  });

  it("reverses suppression with an audit and resumes normal triage", async () => {
    const store = await temporaryStore();
    const first = await store.recordError(observedError({
      message: "Settlement timed out requestId=abc-123",
    }));
    const preview = await store.previewEventSignatureSuppression(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
    );
    const created = await store.suppressEventSignature(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
      {
        signature: preview!.signature.signature,
        reason: "Known non-actionable timeout",
        owner: "Payments platform",
      },
      "oidc:test:admin",
    );
    const reversed = await store.revokeEventSignatureSuppression(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
      created!.suppression.id,
      "Provider migration completed",
      "oidc:test:admin",
    );
    expect(reversed?.suppression).toMatchObject({
      revokedBy: "oidc:test:admin",
      revocationReason: "Provider migration completed",
    });
    expect(reversed?.incident).toMatchObject({ state: "open" });
    expect(reversed?.incident.closure).toBeUndefined();

    const recurrence = await store.recordError(observedError({
      message: "Settlement timed out requestId=xyz-789",
      occurredAt: "2026-07-24T18:05:00.000Z",
    }));
    expect(recurrence.suppressedBy).toBeUndefined();
    expect(recurrence.triageTask).toBeTruthy();
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)))
      .toContainEqual(expect.objectContaining({
        action: "incident.signature-suppression.revoke",
        reason: "Provider migration completed",
      }));
  });

  it("closes incidents that already have an active legacy suppression", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const suppression = {
      id: "sup_legacy",
      signature: (await store.previewEventSignatureSuppression(
        DEFAULT_ORGANIZATION_ID,
        recorded.incident.id,
      ))!.signature,
      reason: "Legacy non-actionable signal",
      owner: "Platform",
      createdAt: "2026-07-24T18:00:00.000Z",
      createdBy: "oidc:test:admin",
      matchingOccurrences: 0,
    };
    const normalized = normalizeIncident({
      ...recorded.incident,
      state: "open",
      closure: undefined,
      suppressions: [suppression],
    }, DEFAULT_ORGANIZATION_ID);

    expect(normalized).toMatchObject({
      state: "closed",
      closure: {
        code: "irrelevant",
        closedAt: suppression.createdAt,
        closedBy: suppression.createdBy,
      },
    });
  });

  it("omits absent closure metadata during incident normalization", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const normalized = normalizeIncident(
      { ...recorded.incident, closure: undefined },
      DEFAULT_ORGANIZATION_ID,
    );

    expect(Object.hasOwn(normalized, "closure")).toBe(false);
  });

  it("counts a suppressed recurrence without escalating existing work", async () => {
    const store = await temporaryStore();
    const first = await store.recordError(observedError({
      message: "Settlement timed out requestId=abc-123",
    }));
    const task = await store.claimNextTriageTask(
      "triage-worker",
      DEFAULT_ORGANIZATION_ID,
    );
    const promoted = await store.updateTriageTask(task!.id, {
      state: "complete",
      claimAttempt: task!.attempts,
      result: {
        engine: { adapterId: "codex", accountId: "acct_test" },
        nano: {
          classification: "fatal",
          confidence: 0.99,
          rationale: "Test promotion",
          resolvedModel: "test-nano",
        },
        mini: {
          severity: "error",
          recovery: "unhandled",
          userImpact: "moderate",
          confidence: 0.95,
          rationale: "Test triage",
          resolvedModel: "test-mini",
        },
      },
    });
    const preview = await store.previewEventSignatureSuppression(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
    );
    await store.suppressEventSignature(
      DEFAULT_ORGANIZATION_ID,
      first.incident.id,
      {
        signature: preview!.signature.signature,
        reason: "Known provider timeout",
        owner: "Payments platform",
      },
      "oidc:test:admin",
    );
    const jobsBefore = (await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items.length;

    const recurrence = await store.recordError(observedError({
      message: "Settlement timed out requestId=xyz-789",
      occurredAt: "2026-07-24T18:05:00.000Z",
    }));
    expect(recurrence.suppressedBy).toBeTruthy();
    expect(recurrence.incident.priority).toEqual(promoted?.incident?.priority);
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items).toHaveLength(jobsBefore);
  });

  it("acknowledges through the scoped incident hot path", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const write = store.backend.write.bind(store.backend);
    let scope: StateTransactionScope | undefined;
    store.backend.write = async (document, nextScope) => {
      scope = nextScope;
      await write(document, nextScope);
    };

    await store.acknowledgeIncident(
      DEFAULT_ORGANIZATION_ID,
      recorded.incident.id,
      "oidc:test:admin",
    );

    expect(scope).toEqual({
      organizationId: DEFAULT_ORGANIZATION_ID,
      collections: ["incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "incidents", ids: [recorded.incident.id] }],
    });
  });

  it("closes an incident authoritatively and prevents all later agent work", async () => {
    const store = await temporaryStore();
    const enrollment = await store.createEnrollmentToken({
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentType: "developer",
      actor: "oidc:test:admin",
    });
    const { publicKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Cancellation test station",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
    });
    const agent = await store.setAgentStatus(
      DEFAULT_ORGANIZATION_ID,
      enrolled.id,
      "active",
      "oidc:test:admin",
    );
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const claimed = await store.claimNextJob(
      agent!.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    expect(claimed?.id).toBe(job?.id);

    const closed = await store.closeIncident(
      DEFAULT_ORGANIZATION_ID,
      recorded.incident.id,
      { code: "not-an-issue", note: "Expected provider behavior" },
      "oidc:test:admin",
    );
    expect(closed).toMatchObject({
      state: "closed",
      status: "investigating",
      closure: {
        code: "not-an-issue",
        note: "Expected provider behavior",
        closedBy: "oidc:test:admin",
      },
    });
    expect(await store.getJob(job!.id, DEFAULT_ORGANIZATION_ID)).toMatchObject({
      state: claimed!.state,
      cancellationRequestedAt: expect.any(String),
      claimedBy: agent!.id,
    });
    expect((await store.getJob(job!.id, DEFAULT_ORGANIZATION_ID))?.cancellationCompletedAt)
      .toBeUndefined();
    expect((await store.listCommands(DEFAULT_ORGANIZATION_ID))).toContainEqual(
      expect.objectContaining({
        envelope: expect.objectContaining({
          target: { kind: "agent", agentId: agent!.id },
          type: "developer.investigation.cancel",
          payload: {
            type: "developer.investigation.cancel",
            data: { runId: job!.id },
          },
        }),
      }),
    );
    expect((await store.getTriageTask(recorded.triageTask!.id))?.state)
      .toBe("failed");
    expect(await store.getIncidentDetail(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      manualStart: { allowed: false, code: "incident-closed" },
    });
    expect(await store.retryJob(
      DEFAULT_ORGANIZATION_ID,
      job!.id,
      "oidc:test:admin",
    )).toBeUndefined();
    expect(await store.claimNextJob(
      "dev_other",
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).toBeUndefined();

    const recurrence = await store.recordError(observedError({
      occurredAt: "2026-07-24T18:05:00.000Z",
    }));
    // Closing ends grouping: the recurrence opens a new incident linked to
    // the closed one, which keeps its closure and occurrence count.
    expect(recurrence).toMatchObject({
      created: true,
      incident: { state: "open", status: "new", occurrences: 1 },
    });
    expect(recurrence.incident.id).not.toBe(recorded.incident.id);
    expect(recurrence.incident.timeline).toContainEqual(expect.objectContaining({
      label: "Recurrence of a closed incident",
      detail: recorded.incident.id,
    }));
    expect(recurrence.triageTask).toBeDefined();
    expect(await store.getIncident(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({ state: "closed", occurrences: 1 });
    expect(await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toBeUndefined();
    expect((await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items.map((item) => item.id)).toEqual([recurrence.incident.id]);
    expect((await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      states: ["closed"],
      sort: "newest",
    })).items).toMatchObject([{
      id: recorded.incident.id,
      closure: { code: "not-an-issue" },
    }]);
    expect(await store.createEmailLaunch({
      organizationId: DEFAULT_ORGANIZATION_ID,
      incidentId: recorded.incident.id,
      actor: "oidc:test:admin",
      operationKey: "closed-email-launch",
      objectKey: "closed-email-launch.json",
      contentType: "application/json",
      byteLength: 2,
      sha256: "a".repeat(64),
      expiresAt: "2099-08-31T23:59:59.999Z",
    })).toBeUndefined();
    expect(await store.listAudits(DEFAULT_ORGANIZATION_ID)).toContainEqual(
      expect.objectContaining({
        action: "incident.close",
        targetId: recorded.incident.id,
        reason: "not-an-issue · Expected provider behavior",
      }),
    );
  });

  it("deletes linked duplicates and their work when the primary closes", async () => {
    const store = await temporaryStore();
    const primary = await store.recordError(observedError({
      service: "cluster-primary",
      message: "Primary false positive",
    }));
    const duplicate = await store.recordError(observedError({
      service: "cluster-duplicate",
      message: "Duplicate false positive",
    }));
    const duplicateJob = await store.createJob(
      duplicate.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID,
      duplicate.incident.id,
      primary.incident.id,
      "oidc:test:admin",
      "mark-duplicate",
    );

    await store.closeIncident(
      DEFAULT_ORGANIZATION_ID,
      primary.incident.id,
      { code: "not-an-issue", note: "Cluster is a false positive" },
      "oidc:test:admin",
    );

    expect(await store.getIncident(
      duplicate.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toBeUndefined();
    expect(await store.getTriageTask(duplicate.triageTask!.id)).toBeUndefined();
    expect(await store.getJob(
      duplicateJob!.id,
      DEFAULT_ORGANIZATION_ID,
    )).toBeUndefined();
  });

  it("bulk edits exact incidents while keeping state and status independent", async () => {
    const store = await temporaryStore();
    const first = await store.recordError(observedError({
      service: "bulk-first",
      message: "First bulk incident",
    }));
    const second = await store.recordError(observedError({
      service: "bulk-second",
      message: "Second bulk incident",
    }));
    const untouched = await store.recordError(observedError({
      service: "bulk-untouched",
      message: "Untouched incident",
    }));

    const result = await store.bulkUpdateIncidents(
      DEFAULT_ORGANIZATION_ID,
      {
        incidentIds: [first.incident.id, second.incident.id],
        state: "closed",
        status: "triaged",
        closure: { code: "irrelevant", note: "Bulk review" },
      },
      "oidc:test:admin",
    );

    expect(result).toMatchObject({
      updated: [
        { id: first.incident.id, state: "closed", status: "triaged" },
        { id: second.incident.id, state: "closed", status: "triaged" },
      ],
      missingIds: [],
    });
    expect(await store.getIncident(
      untouched.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({ state: "open", status: "new" });

    const reopened = await store.bulkUpdateIncidents(
      DEFAULT_ORGANIZATION_ID,
      {
        incidentIds: [first.incident.id, "inc_missing"],
        state: "open",
        status: "acknowledged",
      },
      "oidc:test:admin",
    );
    expect(reopened).toMatchObject({
      updated: [{
        id: first.incident.id,
        state: "open",
        status: "acknowledged",
      }],
      missingIds: ["inc_missing"],
    });
    expect((await store.getIncident(
      first.incident.id,
      DEFAULT_ORGANIZATION_ID,
    ))?.closure).toBeUndefined();
  });

  it("queues claimed-run cancellations in one command batch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-bulk-close-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    const store = new BrokerStore(path);
    await store.initialize();
    const first = await store.recordError(observedError({
      service: "bulk-claimed-first",
      message: "First claimed incident",
    }));
    const second = await store.recordError(observedError({
      service: "bulk-claimed-second",
      message: "Second claimed incident",
    }));
    const context = new StoreContext(path);
    await context.initialize();
    await context.mutateAll((data) => {
      for (const incidentId of [first.incident.id, second.incident.id]) {
        const incident = data.incidents.find((candidate) =>
          candidate.id === incidentId)!;
        const job = ensureJob(data, incident, "manual");
        job.state = "running-engine";
        job.claimedBy = "dev_bulk";
      }
    });
    const createCommands = vi.fn(async (_commands: CommandEnvelope[]) => []);
    const lifecycle = new IncidentLifecycleStore(context, createCommands);

    await lifecycle.bulkUpdateIncidents(
      DEFAULT_ORGANIZATION_ID,
      {
        incidentIds: [first.incident.id, second.incident.id],
        state: "closed",
        closure: { code: "irrelevant" },
      },
      "oidc:test:admin",
    );

    expect(createCommands).toHaveBeenCalledTimes(1);
    expect(createCommands.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it("preserves failures without cancelling a rolled-back workset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-bulk-rollback-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    const store = new BrokerStore(path);
    await store.initialize();
    const first = await store.recordError(observedError({
      service: "bulk-commit-before-rollback",
      message: "Committed incident close",
    }));
    const second = await store.recordError(observedError({
      service: "bulk-rollback",
      message: "Rolled-back incident close",
    }));
    const context = new StoreContext(path);
    await context.initialize();
    await context.mutateAll((data) => {
      for (const incidentId of [first.incident.id, second.incident.id]) {
        const incident = data.incidents.find((candidate) =>
          candidate.id === incidentId)!;
        const job = ensureJob(data, incident, "manual");
        job.state = "running-engine";
        job.claimedBy = `dev_${incidentId}`;
      }
    });
    const mutateIncidentWorkset = context.mutateIncidentWorkset.bind(context);
    let mutationCount = 0;
    vi.spyOn(context, "mutateIncidentWorkset").mockImplementation(
      async (organizationId, incidentId, operation) => {
        mutationCount += 1;
        if (mutationCount === 1) {
          return mutateIncidentWorkset(organizationId, incidentId, operation);
        }
        operation(structuredClone(await context.readAll()));
        throw new Error("transaction commit failed");
      },
    );
    const createCommands = vi.fn(async (_commands: CommandEnvelope[]) => {
      throw new Error("command enqueue failed");
    });
    const lifecycle = new IncidentLifecycleStore(context, createCommands);

    const failure = await lifecycle.bulkUpdateIncidents(
      DEFAULT_ORGANIZATION_ID,
      {
        incidentIds: [first.incident.id, second.incident.id],
        state: "closed",
        closure: { code: "irrelevant" },
      },
      "oidc:test:admin",
    ).then(() => undefined, (caught: unknown) => caught);

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      expect.objectContaining({ message: "transaction commit failed" }),
      expect.objectContaining({ message: "command enqueue failed" }),
    ]);
    expect(createCommands).toHaveBeenCalledTimes(1);
    expect(createCommands.mock.calls[0]?.[0]).toHaveLength(1);
  });

  it("keeps the newest investigation attempt after an older run is updated", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError({
      service: "attempt-ordering",
      message: "Attempt ordering regression",
    }));
    const first = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(first!.id, {
      state: "failed",
      message: "Initial attempt failed",
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(second!.id, {
      state: "duplicate",
      message: "Replacement matched a tracker item",
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await store.updateJob(first!.id, {
      state: "failed",
      message: "Late cleanup updated the historical attempt",
    });

    expect((await store.getIncidentDetail(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    ))?.investigation).toMatchObject({
      id: second!.id,
      state: "duplicate",
    });
  });

  it("projects queue eligibility and preserves workflow state when acknowledged", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const initial = await store.getIncidentDetail(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    expect(initial?.manualStart).toMatchObject({
      allowed: true,
      code: "eligible",
    });
    expect(initial?.verification.fullSuiteConfigured).toBe(false);

    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    expect(job?.state).toBe("queued");
    const beforeTimeline = recorded.incident.timeline.length;
    const acknowledged = await store.acknowledgeIncident(
      DEFAULT_ORGANIZATION_ID,
      recorded.incident.id,
      "oidc:test:admin",
    );
    expect(acknowledged).toMatchObject({
      status: "queued",
      acknowledgedBy: "oidc:test:admin",
    });
    expect(acknowledged?.acknowledgedAt).toBeTruthy();
    expect(acknowledged?.timeline).toHaveLength(beforeTimeline + 2);

    const repeated = await store.acknowledgeIncident(
      DEFAULT_ORGANIZATION_ID,
      recorded.incident.id,
      "oidc:test:admin",
    );
    expect(repeated?.timeline).toHaveLength(acknowledged!.timeline.length);
    expect(await store.getIncidentDetail(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      investigation: { id: job?.id, state: "queued" },
      manualStart: {
        allowed: false,
        code: "investigation-exists",
      },
    });
  });

  it("does not create unclaimable manual work for unmapped or ineligible incidents", async () => {
    const store = await temporaryStore();
    const unmapped = await store.recordError(observedError({
      repository: undefined,
    }));
    const development = await store.recordError(observedError({
      service: "development-api",
      message: "Development-only failure",
      environment: "development",
    }));

    expect(await store.getIncidentDetail(
      unmapped.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      manualStart: {
        allowed: false,
        code: "repository-unmapped",
      },
    });
    expect(await store.getIncidentDetail(
      development.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      manualStart: {
        allowed: false,
        code: "environment-ineligible",
      },
    });
    await expect(store.createJob(
      unmapped.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toBeUndefined();
    await expect(store.createJob(
      development.incident.id,
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toBeUndefined();
  });

  it("sorts promoted incidents by manual priority before computed priority", async () => {
    const store = await temporaryStore();
    const lower = await store.recordError(observedError({
      service: "lower-priority",
      message: "Lower-priority failure",
    }));
    const higher = await store.recordError(observedError({
      service: "higher-priority",
      message: "Higher-priority failure",
    }));
    const lowerJob = await store.createJob(
      lower.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const higherJob = await store.createJob(
      higher.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.setJobPriority(
      DEFAULT_ORGANIZATION_ID,
      lowerJob!.id,
      10,
      "oidc:test:admin",
    );
    await store.setJobPriority(
      DEFAULT_ORGANIZATION_ID,
      higherJob!.id,
      90,
      "oidc:test:admin",
    );

    const sorted = await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "priority",
    });
    expect(sorted.items.map((incident) => incident.id)).toEqual([
      higher.incident.id,
      lower.incident.id,
    ]);
  });
});

describe("incident run ownership", () => {
  it("keeps a recoverable run as the owner of its open incident", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-run-owner-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    const store = new BrokerStore(path);
    await store.initialize();
    const recorded = await store.recordError(observedError());
    const context = new StoreContext(path);
    await context.initialize();
    await context.mutateAll((data) => {
      const incident = data.incidents.find((candidate) =>
        candidate.id === recorded.incident.id)!;
      const owner = ensureJob(data, incident, "crash-like");
      const workspace = {
        status: "retained" as const,
        stationId: "dev_owner",
        retainedAt: "2026-10-02T20:30:00.000Z",
      };

      // Settled with a change request or a no-change finding: recurrences
      // enrich the incident and leave the finished run untouched.
      for (const state of ["complete", "blocked", "cancelled", "duplicate"] as const) {
        owner.state = state;
        const before = structuredClone(owner);
        expect(ensureJob(data, incident, "crash-like")).toBe(owner);
        expect(owner).toEqual(before);
      }

      // A failure that kept its workspace can still be recovered.
      owner.state = "failed";
      owner.engineWorkspace = workspace;
      expect(ensureJob(data, incident, "crash-like")).toBe(owner);

      // Once nothing is left to recover, a recurrence may start a new run.
      owner.engineWorkspace = { ...workspace, status: "removed" };
      const replacement = ensureJob(data, incident, "crash-like");
      expect(replacement).not.toBe(owner);
      expect(replacement.state).toBe("queued");
      expect(data.jobs.filter((job) => job.incidentId === incident.id))
        .toHaveLength(2);
    });
  });

  it("lets an explicit manual launch replace a settled run", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-run-manual-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    const store = new BrokerStore(path);
    await store.initialize();
    const recorded = await store.recordError(observedError());
    const context = new StoreContext(path);
    await context.initialize();
    await context.mutateAll((data) => {
      const incident = data.incidents.find((candidate) =>
        candidate.id === recorded.incident.id)!;
      const owner = ensureJob(data, incident, "crash-like");
      owner.state = "complete";
      const manual = ensureJob(
        data,
        incident,
        "manual",
        Number.MAX_SAFE_INTEGER,
        true,
      );
      expect(manual).not.toBe(owner);
      expect(manual.state).toBe("queued");
    });
  });

  it("keeps grouping recurrences into an open incident whose run finished", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    expect(job).toBeDefined();
    const recurrence = await store.recordError(observedError({
      occurredAt: "2026-07-24T18:05:00.000Z",
    }));
    expect(recurrence).toMatchObject({
      created: false,
      incident: { id: recorded.incident.id, occurrences: 2 },
    });
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-incidents-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  const base: ObservedError = {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
  };
  return {
    ...base,
    ...overrides,
    ...(overrides.repository === undefined
      && Object.prototype.hasOwnProperty.call(overrides, "repository")
      ? { repository: undefined }
      : {}),
  };
}
