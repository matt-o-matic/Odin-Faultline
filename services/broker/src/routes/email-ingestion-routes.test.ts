import Fastify from "fastify";
import { createHash } from "node:crypto";
import { reclassifiedEmail } from "../email-intake/email-reclassification.fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PortalPermission } from "@faultline/contracts";
import { EmailReviewService } from "../email-intake/email-review-service.js";
import { registerEmailIngestionRoutes } from "./email-ingestion-routes.js";
import type { BrokerRouteContext } from "./route-context.js";
import { ConfigurationRevisionConflictError } from "../store-configuration.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

function register(store: Record<string, unknown>, permissionCalls: string[][] = [], overrides: Record<string, unknown> = {}) {
  const app = Fastify();
  applications.push(app);
  registerEmailIngestionRoutes({
    app,
    store,
    requirePortalPermission: (...permissions: PortalPermission[]) => {
      permissionCalls.push(permissions);
      return async () => undefined;
    },
    requirePortalMutation: (...permissions: PortalPermission[]) => {
      permissionCalls.push(permissions);
      return async () => undefined;
    },
    portalAuthor: () => "oidc:test:tenant-admin",
    portalOrganization: () => "org_test",
    safeError: (error: unknown) => error instanceof Error ? error.message : "safe error",
    broadcast: vi.fn(),
    ...overrides,
  } as unknown as BrokerRouteContext);
  return app;
}

const emailIngestion = {
  accounts: [{
    id: "email_account_one",
    label: "Support",
    enabled: true,
    adapterId: "gmail",
    mailbox: "support@example.com",
    labelId: "INBOX",
    filterIds: ["email_filter_one"],
    pollIntervalSeconds: 60,
  }],
  filters: [{
    id: "email_filter_one",
    label: "Support requests",
    enabled: true,
    senderPatterns: ["*@example.com"],
    recipientPatterns: ["support@*"],
    target: { kind: "repository", repositorySlug: "acme/support" },
  }],
  confidenceThreshold: 0.65,
  attachmentLimits: {
    maxAttachmentBytes: 20 * 1024 * 1024,
    maxMessageBytes: 50 * 1024 * 1024,
    maxMimeParts: 50,
    maxPdfPages: 100,
    maxSpreadsheetCells: 50_000,
    maxDecodedTextBytes: 2 * 1024 * 1024,
  },
};

describe("email ingestion routes", () => {
  it("tests bounded filters against existing tenant targets", async () => {
    const listEmailConfiguration = vi.fn(async () => ({ repositories: [{ slug: "acme/support", associations: { services: ["support"] } }] }));
    const app = register({ listEmailConfiguration });
    const response = await app.inject({ method: "POST", url: "/api/email-ingestion/filters/test", payload: {
      filters: emailIngestion.filters,
      senders: ["Customer <customer@example.com>"],
      recipients: ["other@example.com", "SUPPORT@EXAMPLE.COM"],
      subject: "Login failure",
      body: "The login is broken",
    } });
    expect(response.statusCode).toBe(200);
    expect(response.json().matches).toEqual([{ filterId: "email_filter_one", targetId: "acme/support", label: "acme/support" }]);
  });

  it("rejects unbounded filter sample identities", async () => {
    const app = register({ listEmailConfiguration: vi.fn(async () => ({ repositories: [] })) });
    const response = await app.inject({ method: "POST", url: "/api/email-ingestion/filters/test", payload: {
      filters: emailIngestion.filters,
      senders: ["x".repeat(321)],
      recipients: [],
      subject: "",
      body: "",
    } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/bounded/i);
  });

  it("publishes the tenant configuration with revision conflict handling", async () => {
    const desiredState = {
      revisionId: "rev_next",
      configuration: { emailIngestion },
    };
    const getRepositoryDesiredState = vi.fn(async () => ({ revisionId: "rev_current", configuration: { repositories: [] } }));
    const publishRepositoryConfiguration = vi.fn()
      .mockResolvedValueOnce(desiredState)
      .mockRejectedValueOnce(new ConfigurationRevisionConflictError("rev_newer"));
    const app = register({ getRepositoryDesiredState, publishRepositoryConfiguration });
    const payload = { expectedRevisionId: "rev_current", auditReason: "Configure support intake", emailIngestion };
    const published = await app.inject({ method: "PUT", url: "/api/email-ingestion/configuration", payload });
    expect(published.statusCode).toBe(200);
    expect(publishRepositoryConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevisionId: "rev_current",
      configuration: expect.objectContaining({ emailIngestion }),
    }), "oidc:test:tenant-admin", "org_test");
    const stale = await app.inject({ method: "PUT", url: "/api/email-ingestion/configuration", payload });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ currentRevisionId: "rev_newer" });
  });

  it("accepts write-only credentials and supports audited revocation", async () => {
    const saveEmailCredential = vi.fn(async () => ({ id: "email_credential_one", adapterId: "gmail", identity: "support@example.com", createdAt: "2026-08-10T00:00:00.000Z", updatedAt: "2026-08-10T00:00:00.000Z" }));
    const revokeEmailCredential = vi.fn(async () => ({ id: "email_credential_one", adapterId: "gmail", identity: "support@example.com", createdAt: "2026-08-10T00:00:00.000Z", updatedAt: "2026-08-10T00:00:00.000Z", revokedAt: "2026-08-10T00:01:00.000Z" }));
    const app = register({ saveEmailCredential, revokeEmailCredential });
    const saved = await app.inject({ method: "POST", url: "/api/email-ingestion/credentials", payload: { id: "email_credential_one", adapterId: "gmail", identity: "support@example.com", secret: "refresh-token" } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).not.toHaveProperty("secret");
    expect(saved.json()).not.toHaveProperty("ciphertext");
    expect(saveEmailCredential).toHaveBeenCalledWith({ id: "email_credential_one", adapterId: "gmail", identity: "support@example.com", secret: "refresh-token" }, "org_test", "oidc:test:tenant-admin");
    const revoked = await app.inject({ method: "DELETE", url: "/api/email-ingestion/credentials/email_credential_one" });
    expect(revoked.statusCode).toBe(200);
    expect(revokeEmailCredential).toHaveBeenCalledWith("email_credential_one", "org_test", "oidc:test:tenant-admin");
  });

  it("does not let an override accept an intake held for a scanner retry", async () => {
    const listEmailConfiguration = vi.fn();
    const createEmailIncident = vi.fn();
    const review = new EmailReviewService({
      store: {
        getEmailIntakeDetail: vi.fn(async () => ({
          intake: { id: "email_intake_one", disposition: "actionable", issues: [{ id: "email_issue_one" }], failureReason: "ClamAV scanner unavailable" },
          attachments: [],
        })),
        listEmailConfiguration,
        createEmailIncident,
      } as unknown as ConstructorParameters<typeof EmailReviewService>[0]["store"],
      artifactStorage: {} as ConstructorParameters<typeof EmailReviewService>[0]["artifactStorage"],
      now: () => "2026-08-11T00:00:00.000Z",
      processAccount: vi.fn(),
      semanticDedupe: vi.fn(),
    });
    const app = register({}, [], { reprocessEmailIntake: (input: Parameters<EmailReviewService["createIncidents"]>[0]) => review.createIncidents(input) });
    const response = await app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/override", payload: { action: "accept" } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/scanner failures must be retried/i);
    expect(listEmailConfiguration).not.toHaveBeenCalled();
    expect(createEmailIncident).not.toHaveBeenCalled();
  });

  it("uses the immutable store decision for sequential and concurrent promotion retries", async () => {
    const issue = { id: "email_issue_one", category: "bug-backend", confidence: 0.99, rationale: "Failure reproduced", title: "Login fails", summary: "Login fails for support users", targetId: "acme/support", sourceSpans: [{ start: 0, end: 11 }], attachments: [] };
    const intake = { id: "email_intake_one", organizationId: "org_test", receiptId: "email_receipt_one", accountId: "email_account_one", sender: "sender@example.com", recipients: ["support@example.com"], recipientRole: "to", subject: "Broken login", normalizedBody: "Login fails", authoredContribution: "Login fails", conversationId: "email_conversation_one", disposition: "actionable", status: "classified", issues: [issue], issueIds: [issue.id], incidentIds: ["inc_email_one"], attachmentIds: [], classificationRationale: "bug", classificationModel: "gpt-5.6-luna", createdAt: "2026-08-11T00:00:00.000Z", updatedAt: "2026-08-11T00:00:00.000Z", processingAttempts: 1 };
    const makeHarness = () => {
      let promoted: any;
      let authoritativeHash: string | undefined;
      let authoritativeObjectKey: string | undefined;
      let objectSequence = 0;
      const deleted: string[] = [];
      const createEmailLaunch = vi.fn(async (input: any) => {
        if (authoritativeHash && input.sha256 !== authoritativeHash)
          throw new Error("Email launch snapshot idempotency key was reused for different content.");
        if (!authoritativeHash) {
          authoritativeHash = input.sha256;
          authoritativeObjectKey = input.objectKey;
          promoted = { id: "job_email_one", emailLaunchEvidenceSnapshotArtifactId: "art_snapshot_one" };
        }
        return {
          job: promoted,
          artifact: { id: "art_snapshot_one", organizationId: "org_test", category: "email-decoded-evidence", operationKey: "email-launch:email_intake_one:email_issue_one", objectKey: authoritativeObjectKey, contentType: "application/json", byteLength: input.byteLength, sha256: authoritativeHash, incidentId: "inc_email_one", jobId: promoted.id, createdAt: "2026-08-11T00:00:00.000Z", expiresAt: "2026-11-09T00:00:00.000Z" },
          created: input.objectKey === authoritativeObjectKey,
        };
      });
      const app = register({
        getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
        getIncident: vi.fn(async () => ({ id: "inc_email_one", email: { issueId: issue.id } })),
        getIncidentDetail: vi.fn(async () => ({ manualStart: { allowed: true }, ...(promoted ? { investigation: promoted } : {}) })),
        getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 90 } } })),
        createEmailLaunch,
      }, [], {
        artifactStorage: {
          put: vi.fn(async (_organizationId: string, bytes: Uint8Array) => {
            const objectKey = `org_test/staged-${++objectSequence}`;
            return { objectKey, byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
          }),
          delete: vi.fn(async (objectKey: string) => { deleted.push(objectKey); }),
        },
      });
      return { app, createEmailLaunch, deleted };
    };
    const body = { issueId: issue.id, prompt: "Investigate login failure", selectedAttachmentIds: [] };

    const sequential = makeHarness();
    const first = await sequential.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: body });
    const second = await sequential.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: body });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(sequential.createEmailLaunch).toHaveBeenCalledTimes(2);
    expect(sequential.deleted).toEqual(["org_test/staged-2"]);

    const sequentialDifferent = makeHarness();
    await sequentialDifferent.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: body });
    const different = await sequentialDifferent.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: { ...body, prompt: "Investigate a different issue" } });
    expect(different.statusCode).toBe(409);
    expect(sequentialDifferent.deleted).toEqual(["org_test/staged-2"]);

    const concurrent = makeHarness();
    const sameResults = await Promise.all([
      concurrent.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: body }),
      concurrent.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: body }),
    ]);
    expect(sameResults.map((result) => result.statusCode)).toEqual([202, 202]);
    expect(concurrent.deleted).toHaveLength(1);

    const concurrentDifferent = makeHarness();
    const differentResults = await Promise.all([
      concurrentDifferent.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: body }),
      concurrentDifferent.app.inject({ method: "POST", url: "/api/email-ingestion/intakes/email_intake_one/promote", payload: { ...body, prompt: "Investigate a different issue" } }),
    ]);
    expect(differentResults.map((result) => result.statusCode).sort()).toEqual([202, 409]);
    expect(concurrentDifferent.deleted).toHaveLength(1);
  });

  it("promotes a collapsed email child through its primary without creating a child job", async () => {
    const issue = { id: "email_issue_child", category: "bug-backend", confidence: 0.99, rationale: "Failure reproduced", title: "Login fails", summary: "Login fails for support users", targetId: "acme/support", sourceSpans: [{ start: 0, end: 11 }], attachments: [] };
    const intake = { id: "email_intake_child", organizationId: "org_test", receiptId: "email_receipt_child", accountId: "email_account_one", sender: "sender@example.com", recipients: ["support@example.com"], recipientRole: "to", subject: "Broken login", normalizedBody: "Login fails", authoredContribution: "Login fails", conversationId: "email_conversation_child", disposition: "actionable", status: "classified", issues: [issue], issueIds: [issue.id], issueIncidentIds: { [issue.id]: ["inc_email_child"] }, incidentIds: ["inc_email_child"], attachmentIds: [], classificationRationale: "bug", classificationModel: "gpt-5.6-luna", createdAt: "2026-08-11T00:00:00.000Z", updatedAt: "2026-08-11T00:00:00.000Z", processingAttempts: 1 };
    let launchInput: Record<string, unknown> | undefined;
    let snapshotBytes: Uint8Array | undefined;
    const child = { id: "inc_email_child", organizationId: "org_test", origin: "email", duplicateOfIncidentId: "inc_primary", email: { issueId: issue.id, targetId: issue.targetId }, error: { repository: { slug: issue.targetId } } };
    const primary = { id: "inc_primary", organizationId: "org_test", origin: "telemetry", error: { environment: "production", repository: { slug: issue.targetId } } };
    const app = register({
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
      getIncident: vi.fn(async (id: string) => id === child.id ? child : id === primary.id ? primary : undefined),
      getIncidentDetail: vi.fn(async (id: string) => id === primary.id ? { manualStart: { allowed: true, code: "eligible" } } : { manualStart: { allowed: false, code: "linked-duplicate" } }),
      getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 90 } } })),
      createEmailLaunch: vi.fn(async (input: Record<string, unknown>) => {
        launchInput = input;
        return {
          created: true,
          job: { id: "job_primary", incidentId: primary.id, emailLaunchEvidenceSnapshotArtifactId: "art_snapshot" },
          artifact: { id: "art_snapshot", organizationId: "org_test", category: "email-decoded-evidence", operationKey: `email-launch:${intake.id}:${issue.id}`, objectKey: input.objectKey, contentType: "application/json", byteLength: input.byteLength, sha256: input.sha256, incidentId: primary.id, jobId: "job_primary", createdAt: "2026-08-11T00:00:00.000Z", expiresAt: "2026-11-09T00:00:00.000Z" },
        };
      }),
    }, [], {
      artifactStorage: {
        put: vi.fn(async (_organizationId: string, bytes: Uint8Array) => { snapshotBytes = bytes; return { objectKey: "org_test/child-snapshot", byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") }; }),
        delete: vi.fn(async () => undefined),
      },
    });
    const response = await app.inject({ method: "POST", url: `/api/email-ingestion/intakes/${intake.id}/promote`, payload: { issueId: issue.id, prompt: "Investigate the child evidence", selectedAttachmentIds: [] } });
    expect(response.statusCode).toBe(202);
    expect(launchInput).toMatchObject({ incidentId: primary.id });
    expect(JSON.parse(new TextDecoder().decode(snapshotBytes)).sourceIncidentId).toBe(child.id);
    expect(response.json().job.incidentId).toBe(primary.id);
    expect(response.json().snapshotArtifactId).toBe("art_snapshot");
    expect(launchInput).not.toHaveProperty("childJob");
  });

  it("cleans staged snapshot bytes when the atomic launch transaction fails", async () => {
    const issue = { id: "email_issue_one", category: "bug-backend", confidence: 0.99, rationale: "Failure reproduced", title: "Login fails", summary: "Login fails for support users", targetId: "acme/support", sourceSpans: [{ start: 0, end: 11 }], attachments: [] };
    const intake = { id: "email_intake_one", organizationId: "org_test", receiptId: "email_receipt_one", accountId: "email_account_one", sender: "sender@example.com", recipients: ["support@example.com"], recipientRole: "to", subject: "Broken login", normalizedBody: "Login fails", authoredContribution: "Login fails", conversationId: "email_conversation_one", disposition: "actionable", status: "classified", issues: [issue], issueIds: [issue.id], incidentIds: ["inc_email_one"], attachmentIds: [], classificationRationale: "bug", classificationModel: "gpt-5.6-luna", createdAt: "2026-08-11T00:00:00.000Z", updatedAt: "2026-08-11T00:00:00.000Z", processingAttempts: 1 };
    const deleted: string[] = [];
    const app = register({
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
      getIncident: vi.fn(async () => ({ id: "inc_email_one", email: { issueId: issue.id } })),
      getIncidentDetail: vi.fn(async () => ({ manualStart: { allowed: true } })),
      getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 90 } } })),
      createEmailLaunch: vi.fn(async () => { throw new Error("transaction failed"); }),
    }, [], {
      artifactStorage: {
        put: vi.fn(async () => ({ objectKey: "org_test/staged-snapshot", byteLength: 10, sha256: "a".repeat(64) })),
        delete: vi.fn(async (objectKey: string) => { deleted.push(objectKey); }),
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/email-ingestion/intakes/email_intake_one/promote",
      payload: { issueId: issue.id, prompt: "Investigate login failure", selectedAttachmentIds: [] },
    });
    expect(response.statusCode).toBe(409);
    expect(deleted).toEqual(["org_test/staged-snapshot"]);
  });

  it("does not preview, download, or promote expired attachment artifacts", async () => {
    const attachmentId = "email_attachment_expired";
    const issue = {
      id: "email_issue_one",
      category: "bug-backend",
      confidence: 0.99,
      rationale: "Failure reproduced",
      title: "Login fails",
      summary: "Login fails for support users",
      targetId: "acme/support",
      sourceSpans: [{ start: 0, end: 5 }],
      attachments: [{ attachmentId, relevance: "incident-evidence", selectedByDefault: true }],
    };
    const attachment = {
      id: attachmentId,
      organizationId: "org_test",
      receiptId: "email_receipt_one",
      filename: "trace.pdf",
      declaredMime: "application/pdf",
      sizeBytes: 10,
      sha256: "c".repeat(64),
      scanState: "clean",
      decodeState: "decoded",
      artifactId: "artifact_expired",
      decodedArtifactId: "decoded_expired",
      createdAt: "2026-08-10T00:00:00.000Z",
    };
    const intake = {
      id: "email_intake_one",
      organizationId: "org_test",
      receiptId: "email_receipt_one",
      accountId: "email_account_one",
      sender: "sender@example.com",
      recipients: ["support@example.com"],
      recipientRole: "to",
      subject: "Broken login",
      normalizedBody: "Login fails",
      authoredContribution: "Login fails",
      conversationId: "email_conversation_one",
      disposition: "actionable",
      status: "classified",
      issues: [issue],
      issueIds: [issue.id],
      incidentIds: ["inc_email_one"],
      attachmentIds: [attachmentId],
      createdAt: "2026-08-10T00:00:00.000Z",
      updatedAt: "2026-08-10T00:00:00.000Z",
      processingAttempts: 1,
    };
    const incident = { id: "inc_email_one", email: { intakeId: intake.id, issueId: issue.id } };
    const app = register({
      backend: { read: vi.fn(async () => ({ emailAttachments: [attachment], emailIntakes: [intake] })) },
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [attachment] })),
      getIncident: vi.fn(async () => incident),
      getIncidentDetail: vi.fn(async () => ({ manualStart: { allowed: true } })),
      getArtifact: vi.fn(async () => ({ id: "artifact_expired", organizationId: "org_test", category: "email-attachment", operationKey: `email-attachment:${attachmentId}`, objectKey: "expired", contentType: "application/pdf", byteLength: 10, sha256: attachment.sha256, createdAt: "2026-08-01T00:00:00.000Z", expiresAt: "2026-08-02T00:00:00.000Z" })),
      getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 90 } } })),
      createEmailLaunch: vi.fn(),
    }, [], { artifactStorage: { get: vi.fn(async () => Buffer.from("expired")) } });
    const preview = await app.inject({ method: "GET", url: `/api/email-ingestion/incidents/${incident.id}/issues/${issue.id}/promotion-preview` });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().attachments[0]).not.toHaveProperty("artifactId");
    const download = await app.inject({ method: "GET", url: `/api/email-ingestion/attachments/${attachmentId}` });
    expect(download.statusCode).toBe(404);
    const promote = await app.inject({ method: "POST", url: `/api/email-ingestion/intakes/${intake.id}/promote`, payload: { issueId: issue.id, prompt: "Investigate", selectedAttachmentIds: [attachmentId] } });
    expect(promote.statusCode).toBe(409);
  });

  it("lists and serves only evidence attached to the requested incident", async () => {
    const bytes = Buffer.from("incident evidence");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const attachment = {
      id: "email_attachment_incident",
      organizationId: "org_test",
      receiptId: "email_receipt_one",
      filename: "requirements.txt",
      declaredMime: "text/plain",
      detectedMime: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      scanState: "clean",
      decodeState: "decoded",
      relevance: "incident-evidence",
      artifactId: "artifact_incident",
      createdAt: "2026-08-10T00:00:00.000Z",
    };
    const getEvidence = vi.fn(async (_organizationId: string, incidentId: string) =>
      incidentId === "inc_email_one" ? [attachment] : undefined);
    const app = register({
      getIncidentEmailEvidenceAttachments: getEvidence,
      getArtifact: vi.fn(async () => ({
        id: "artifact_incident",
        organizationId: "org_test",
        category: "email-attachment",
        operationKey: `email-attachment:${attachment.id}`,
        objectKey: "org_test/incident-evidence",
        contentType: "text/plain",
        byteLength: bytes.byteLength,
        sha256,
        createdAt: "2026-08-10T00:00:00.000Z",
        expiresAt: "2099-08-10T00:00:00.000Z",
      })),
    }, [], { artifactStorage: { get: vi.fn(async () => bytes) } });

    const list = await app.inject({
      method: "GET",
      url: "/api/email-ingestion/incidents/inc_email_one/attachments",
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().attachments).toEqual([expect.objectContaining({
      id: attachment.id,
      filename: "requirements.txt",
      relevance: "incident-evidence",
      previewAvailable: true,
      downloadAvailable: true,
    })]);
    expect(list.json().attachments[0]).not.toHaveProperty("artifactId");

    const preview = await app.inject({
      method: "GET",
      url: `/api/email-ingestion/incidents/inc_email_one/attachments/${attachment.id}?preview=1`,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toBe("incident evidence");
    const unrelated = await app.inject({
      method: "GET",
      url: `/api/email-ingestion/incidents/inc_other/attachments/${attachment.id}`,
    });
    expect(unrelated.statusCode).toBe(404);
  });

  it("serves the promotion preview from the incident snapshot when reclassification superseded its issue", async () => {
    const { intake, original: incident } = reclassifiedEmail();
    expect(intake.issueIds).not.toContain(incident.email!.issueId);
    const app = register({
      getIncident: vi.fn(async () => incident),
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
    });
    const response = await app.inject({ method: "GET", url: `/api/email-ingestion/incidents/${incident.id}/issues/${incident.email!.issueId}/promotion-preview` });
    expect(response.statusCode).toBe(200);
    const preview = response.json();
    expect(preview.issue).toMatchObject({
      id: incident.email!.issueId,
      title: incident.title,
      summary: incident.email!.summary,
      category: incident.email!.category,
      targetId: incident.email!.targetId,
    });
  });

  it("promotes an incident whose issue was superseded by reclassification", async () => {
    const { intake, original, reclassified } = reclassifiedEmail();
    const incidents = new Map([[original.id, original], [reclassified.id, reclassified]]);
    const createEmailLaunch = vi.fn(async (input: any) => ({
      job: { id: "job_email_one" },
      artifact: { id: "art_snapshot_one", objectKey: input.objectKey },
      created: true,
    }));
    const app = register({
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
      getIncident: vi.fn(async (id: string) => incidents.get(id)),
      getIncidentDetail: vi.fn(async () => ({ manualStart: { allowed: true } })),
      getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 90 } } })),
      createEmailLaunch,
    }, [], {
      artifactStorage: {
        put: vi.fn(async (_organizationId: string, bytes: Uint8Array) => ({ objectKey: "org_test/staged-1", byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") })),
        delete: vi.fn(),
      },
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/email-ingestion/intakes/${intake.id}/promote`,
      payload: { issueId: original.email!.issueId, prompt: "Investigate the file import failure", selectedAttachmentIds: [] },
    });
    expect(response.statusCode).toBe(202);
    expect(createEmailLaunch).toHaveBeenCalledWith(expect.objectContaining({ incidentId: original.id }));
  });

  it("returns 404 when the requested promotion issue is absent", async () => {
    const issue = { id: "email_issue_one", category: "bug-backend", confidence: 0.99, rationale: "Failure", title: "Login fails", summary: "Login fails", targetId: "acme/support", sourceSpans: [{ start: 0, end: 5 }], attachments: [] };
    const intake = { id: "email_intake_one", organizationId: "org_test", incidentIds: ["inc_email_one"], issues: [issue] };
    const app = register({
      getIncident: vi.fn(async () => ({ id: "inc_email_one", email: { intakeId: intake.id, issueId: issue.id } })),
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
    });
    const response = await app.inject({ method: "GET", url: "/api/email-ingestion/incidents/inc_email_one/issues/email_issue_missing/promotion-preview" });
    expect(response.statusCode).toBe(404);
  });

  it("passes combined sibling incidents into the launch and records them in the snapshot", async () => {
    const issue = { id: "email_issue_one", category: "bug-backend", confidence: 0.99, rationale: "Failure reproduced", title: "Login fails", summary: "Login fails for support users", targetId: "acme/support", sourceSpans: [{ start: 0, end: 11 }], attachments: [] };
    const intake = { id: "email_intake_combined", organizationId: "org_test", receiptId: "email_receipt_combined", accountId: "email_account_one", sender: "sender@example.com", recipients: ["support@example.com"], recipientRole: "to", subject: "Broken login", normalizedBody: "Login fails", authoredContribution: "Login fails", conversationId: "email_conversation_combined", disposition: "actionable", status: "classified", issues: [issue], issueIds: [issue.id], incidentIds: ["inc_email_one", "inc_email_two"], attachmentIds: [], classificationRationale: "bug", classificationModel: "gpt-5.6-luna", createdAt: "2026-08-11T00:00:00.000Z", updatedAt: "2026-08-11T00:00:00.000Z", processingAttempts: 1 };
    const incidents: Record<string, Record<string, unknown>> = {
      inc_email_one: { id: "inc_email_one", organizationId: "org_test", origin: "email", email: { intakeId: intake.id, issueId: issue.id, targetId: issue.targetId }, error: { repository: { slug: issue.targetId } } },
      inc_email_two: { id: "inc_email_two", organizationId: "org_test", origin: "email", email: { intakeId: intake.id, issueId: "email_issue_two", targetId: issue.targetId }, error: { repository: { slug: issue.targetId } } },
      inc_other_email: { id: "inc_other_email", organizationId: "org_test", origin: "email", email: { intakeId: "email_intake_other", issueId: "email_issue_other", targetId: issue.targetId }, error: { repository: { slug: issue.targetId } } },
    };
    let launchInput: Record<string, unknown> | undefined;
    let snapshotBytes: Uint8Array | undefined;
    const app = register({
      getEmailIntakeDetail: vi.fn(async () => ({ intake, attachments: [] })),
      getIncident: vi.fn(async (id: string) => incidents[id]),
      getIncidentDetail: vi.fn(async () => ({ manualStart: { allowed: true, code: "eligible" } })),
      getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 90 } } })),
      createEmailLaunch: vi.fn(async (input: Record<string, unknown>) => {
        launchInput = input;
        return {
          created: true,
          job: { id: "job_combined", incidentId: "inc_email_one", combinedIncidentIds: input.combinedIncidentIds, emailLaunchEvidenceSnapshotArtifactId: "art_snapshot" },
          artifact: { id: "art_snapshot", organizationId: "org_test", category: "email-decoded-evidence", operationKey: `email-launch:${intake.id}:${issue.id}`, objectKey: input.objectKey, contentType: "application/json", byteLength: input.byteLength, sha256: input.sha256, incidentId: "inc_email_one", jobId: "job_combined", createdAt: "2026-08-11T00:00:00.000Z", expiresAt: "2026-11-09T00:00:00.000Z" },
        };
      }),
    }, [], {
      artifactStorage: {
        put: vi.fn(async (_organizationId: string, bytes: Uint8Array) => { snapshotBytes = bytes; return { objectKey: "org_test/combined-snapshot", byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") }; }),
        delete: vi.fn(async () => undefined),
      },
    });
    const url = `/api/email-ingestion/intakes/${intake.id}/promote`;
    const base = { issueId: issue.id, prompt: "Investigate both issues", selectedAttachmentIds: [] };

    const foreign = await app.inject({ method: "POST", url, payload: { ...base, combinedIncidentIds: ["inc_other_email"] } });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json().error).toMatch(/same email/i);

    const self = await app.inject({ method: "POST", url, payload: { ...base, combinedIncidentIds: ["inc_email_one"] } });
    expect(self.statusCode).toBe(400);
    expect(self.json().error).toMatch(/itself/i);

    const malformed = await app.inject({ method: "POST", url, payload: { ...base, combinedIncidentIds: "inc_email_two" } });
    expect(malformed.statusCode).toBe(400);

    const response = await app.inject({ method: "POST", url, payload: { ...base, combinedIncidentIds: ["inc_email_two", "inc_email_two"] } });
    expect(response.statusCode).toBe(202);
    expect(launchInput).toMatchObject({ incidentId: "inc_email_one", combinedIncidentIds: ["inc_email_two"] });
    const snapshot = JSON.parse(new TextDecoder().decode(snapshotBytes));
    expect(snapshot).toMatchObject({ sourceIncidentId: "inc_email_one" });
    // Stations on earlier releases reject unknown snapshot keys, so the
    // combined ids stay on the job and out of the immutable snapshot.
    expect(snapshot).not.toHaveProperty("combinedIncidentIds");
    expect(response.json().job.combinedIncidentIds).toEqual(["inc_email_two"]);
  });
});
