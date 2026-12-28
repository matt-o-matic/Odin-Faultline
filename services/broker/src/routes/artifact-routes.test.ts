import Fastify, {
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { createHash } from "node:crypto";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { reconstructT3Archive, registerArtifactRoutes } from "./artifact-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

describe("artifact download security", () => {
  it("serves agent-controlled content as an inert attachment", async () => {
    const get = vi.fn(async () =>
      Buffer.from("<script>top.location='https://attacker.invalid'</script>"));
    const getArtifact = vi.fn(async () => ({
      id: "art_test",
      organizationId: "org_alpha",
      category: "patch" as const,
      objectKey: "org_alpha/artifacts/test",
      contentType: "text/html; charset=utf-8",
      byteLength: 57,
      sha256: "a".repeat(64),
      createdAt: "2026-07-24T12:00:00.000Z",
      expiresAt: "2026-08-23T12:00:00.000Z",
    }));
    const app = harness({ getArtifact, get });

    const response = await app.inject({
      method: "GET",
      url: "/api/artifacts/art_test/content",
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="faultline-patch-art_test.patch"',
    );
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toBe("sandbox");
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body).toContain("<script>");
    expect(getArtifact).toHaveBeenCalledWith("org_alpha", "art_test");
    expect(get).toHaveBeenCalledWith("org_alpha/artifacts/test");
  });

  it("does not read object storage for an absent tenant-scoped artifact", async () => {
    const get = vi.fn();
    const app = harness({
      getArtifact: vi.fn(async () => undefined),
      get,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/artifacts/art_other/content",
    });

    expect(response.statusCode).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });

  it("requires an authenticated leased claimant for email evidence", async () => {
    const unauthenticated = evidenceHarness({ agent: undefined });
    expect((await unauthenticated.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(401);

    const wrongTenant = evidenceHarness({ job: { organizationId: "org_beta" } });
    expect((await wrongTenant.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(404);

    const wrongClaimant = evidenceHarness({ job: { claimedBy: "dev_other" } });
    expect((await wrongClaimant.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(404);

    const expired = evidenceHarness({ job: { leaseExpiresAt: "2020-01-01T00:00:00.000Z" } });
    expect((await expired.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(404);
    for (const state of ["blocked", "cancelled", "failed", "complete", "duplicate", "possible-duplicate"]) {
      const terminal = evidenceHarness({ job: { state } });
      expect((await terminal.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(404);
    }
  });

  it("verifies the immutable snapshot bytes before parsing and returns valid evidence", async () => {
    const tampered = evidenceHarness({ tamperSnapshot: true });
    const tamperedResponse = await tampered.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" });
    expect(tamperedResponse.statusCode).toBe(409);

    const valid = evidenceHarness();
    const response = await valid.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ snapshot: { intakeId: "email_intake_one" }, attachments: [] });

    const wrongOperation = evidenceHarness({ operationKey: "email-launch:other:issue" });
    expect((await wrongOperation.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(409);

    const repromoted = evidenceHarness({ operationKey: "email-launch:email_intake_one:email_issue_one#2" });
    expect((await repromoted.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(200);
    const malformedSequence = evidenceHarness({ operationKey: "email-launch:email_intake_one:email_issue_one#x" });
    expect((await malformedSequence.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" })).statusCode).toBe(409);
  });

  it("serves a station-compatible snapshot whose hash covers exactly what is served", async () => {
    // Stations verify sha256(JSON.stringify(snapshot)) against snapshotSha256
    // after a strict parse. A snapshot written with combined sibling ids must
    // reach an older station without that key, and the hash must still hold.
    const legacy = evidenceHarness({ combinedIncidentIds: ["inc_two", "inc_three"] });
    const legacyResponse = await legacy.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" });
    expect(legacyResponse.statusCode).toBe(200);
    const served = legacyResponse.json();
    expect(served.snapshot).not.toHaveProperty("combinedIncidentIds");
    expect(served.snapshot).toMatchObject({ intakeId: "email_intake_one", issueId: "email_issue_one" });
    expect(createHash("sha256").update(JSON.stringify(served.snapshot), "utf8").digest("hex")).toBe(served.snapshotSha256);

    const plain = evidenceHarness();
    const plainResponse = await plain.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" });
    const plainServed = plainResponse.json();
    expect(createHash("sha256").update(JSON.stringify(plainServed.snapshot), "utf8").digest("hex")).toBe(plainServed.snapshotSha256);
  });

  it("returns selected clean evidence for a claimed primary through a child lineage", async () => {
    const app = evidenceHarness({
      sourceIncidentId: "inc_child",
      selectedAttachment: true,
      job: { incidentId: "inc_primary" },
    });
    const response = await app.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" });
    expect(response.statusCode).toBe(200);
    expect(response.json().attachments).toMatchObject([{
      attachmentId: "email_attachment_one",
      filename: "report.pdf",
      contentBase64: Buffer.from("clean attachment").toString("base64"),
    }]);
  });

  it("caps decoded evidence transferred to the worker at 200k bytes", async () => {
    const app = evidenceHarness({ selectedAttachment: true, selectedAttachmentCount: 3, decodedTextBytes: 150_000 });
    const response = await app.inject({ method: "GET", url: "/api/agent/jobs/job_email_one/email-evidence" });
    expect(response.statusCode).toBe(200);
    const decodedTexts = response.json().attachments.map((attachment: { decodedText?: string }) => attachment.decodedText ?? "");
    expect(decodedTexts.map((text: string) => text.length)).toEqual([100_000, 100_000, 0]);
    expect(decodedTexts.reduce((total: number, text: string) => total + Buffer.byteLength(text), 0)).toBe(200_000);
  });

  it("rejects email artifact categories from the generic agent writer", async () => {
    const app = harness({
      getArtifact: vi.fn(),
      get: vi.fn(),
      authenticatedAgent: vi.fn(async () => ({ id: "agent_one", organizationId: "org_alpha" })),
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/agent/artifacts",
      payload: { category: "email-attachment", operationKey: "email-attachment:one", contentBase64: "YQ==" },
    });
    expect(response.statusCode).toBe(403);
  });

  it("reconstructs every ordered T3 chunk without returning a cumulative retry payload", async () => {
    const objects = new Map([
      ["org_alpha/t3/0", `{"_faultlineT3Chunk":1,"chunkIndex":0,"startSequence":1,"endSequence":2}\n{"sequence":1}\n{"sequence":2}\n`],
      ["org_alpha/t3/1", `{"_faultlineT3Chunk":1,"chunkIndex":1,"startSequence":3,"endSequence":4}\n{"sequence":3}\n{"sequence":4}\n`],
      ["org_alpha/t3/events", `{"_faultlineT3Chunk":1,"chunkIndex":0,"startSequence":1,"endSequence":1}\n{"type":"thread.message-sent","sequence":1}\n`],
    ]);
    const app = harness({
      getArtifact: vi.fn(),
      listArtifacts: vi.fn(async () => [
        {
          id: "art_t3_0",
          category: "t3-transcript" as const,
          objectKey: "org_alpha/t3/0",
          contentType: "application/x-ndjson",
          createdAt: "2026-08-04T16:00:00.000Z",
        },
        {
          id: "art_t3_1",
          category: "t3-transcript" as const,
          objectKey: "org_alpha/t3/1",
          contentType: "application/x-ndjson",
          createdAt: "2026-08-04T16:01:00.000Z",
        },
        {
          id: "art_t3_events",
          category: "t3-orchestration-events" as const,
          objectKey: "org_alpha/t3/events",
          contentType: "application/x-ndjson",
          createdAt: "2026-08-04T16:00:00.000Z",
        },
      ]),
      get: vi.fn(async (objectKey: string) => Buffer.from(objects.get(objectKey)!)),
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/artifacts/t3/job_t3/reconstruct",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().archive["t3-transcript"].content).toBe(
      '{"sequence":1}\n{"sequence":2}\n{"sequence":3}\n{"sequence":4}\n',
    );
    expect(response.json().archive["t3-transcript"].chunks).toBe(2);
    expect(response.json().archive["t3-orchestration-events"].content).toContain("thread.message-sent");
  });

  it("keeps resumed-turn and route-session generations distinct while superseding only one generation", async () => {
    const records = [
      ["old", "2026-08-04T16:00:00.000Z", "thread_same", "session_a", "generation_one", 0, 1, 1],
      ["new", "2026-08-04T16:01:00.000Z", "thread_same", "session_a", "generation_one", 0, 1, 2],
      ["resume", "2026-08-04T16:02:00.000Z", "thread_same", "session_a", "generation_two", 0, 3, 3],
      ["route", "2026-08-04T16:03:00.000Z", "thread_route", "session_b", "generation_one", 0, 8, 8],
      ["same-thread-other-session", "2026-08-04T16:04:00.000Z", "thread_same", "session_b", "generation_one", 0, 4, 4],
    ] as const;
    const objects = new Map<string, string>(records.map(([label, , threadId, sessionId, captureGeneration, chunkIndex, startSequence, endSequence]) => [
      label,
      `${JSON.stringify({
        _faultlineT3Chunk: 1,
        threadId,
        sessionId,
        captureGeneration,
        chunkIndex,
        startSequence,
        endSequence,
      })}\n{"label":"${label}","sequence":${endSequence}}\n`,
    ]));
    const app = harness({
      getArtifact: vi.fn(),
      listArtifacts: vi.fn(async () => records.map(([label, createdAt]) => ({
        id: `art_${label}`,
        category: "t3-transcript" as const,
        objectKey: label,
        contentType: "application/x-ndjson",
        createdAt,
      }))),
      get: vi.fn(async (objectKey: string) => Buffer.from(objects.get(objectKey)!)),
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/artifacts/t3/job_t3/reconstruct",
    });
    expect(response.statusCode).toBe(200);
    const archive = response.json().archive["t3-transcript"];
    expect(archive.content).toContain('"label":"new"');
    expect(archive.content).not.toContain('"label":"old"');
    expect(archive.content).toContain('"label":"resume"');
    expect(archive.content).toContain('"label":"route"');
    expect(archive.groups).toHaveLength(4);
    expect(archive.chunks).toBe(4);
    expect(archive.groups.map((group: { sessionId?: string }) => group.sessionId)).toEqual([
      "session_a", "session_a", "session_b", "session_b",
    ]);

    const selected = await app.inject({
      method: "GET",
      url: "/api/artifacts/t3/job_t3/reconstruct?sessionId=session_b",
    });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().archive["t3-transcript"].groups).toHaveLength(2);
    expect(selected.json().archive["t3-transcript"].groups.every(
      (group: { sessionId?: string }) => group.sessionId === "session_b",
    )).toBe(true);
  });

  it("reconstructs multiple session and generation rollups as a valid JSON array", async () => {
    const records = [
      ["rollup_a", "2026-08-04T16:00:00.000Z", "thread_same", "session_a", "generation_one", 0, 1],
      ["rollup_resume", "2026-08-04T16:01:00.000Z", "thread_same", "session_a", "generation_two", 0, 2],
      ["rollup_route", "2026-08-04T16:02:00.000Z", "thread_route", "session_b", "generation_one", 0, 3],
    ] as const;
    const objects = new Map<string, string>(records.map(([label, , threadId, sessionId, captureGeneration, chunkIndex, sequence]) => [
      label,
      `${JSON.stringify({
        _faultlineT3Chunk: 1,
        threadId,
        sessionId,
        captureGeneration,
        chunkIndex,
        startSequence: sequence,
        endSequence: sequence,
      })}\n${JSON.stringify({ label, sessionId, sequence })}\n`,
    ]));
    const app = harness({
      getArtifact: vi.fn(),
      listArtifacts: vi.fn(async () => records.map(([label, createdAt]) => ({
        id: `art_${label}`,
        category: "t3-session-rollup" as const,
        objectKey: label,
        contentType: "application/json",
        createdAt,
      }))),
      get: vi.fn(async (objectKey: string) => Buffer.from(objects.get(objectKey)!)),
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/artifacts/t3/job_t3/reconstruct",
    });
    expect(response.statusCode).toBe(200);
    const archive = response.json().archive["t3-session-rollup"];
    expect(archive.contentType).toBe("application/json");
    expect(JSON.parse(archive.content)).toEqual([
      { label: "rollup_a", sessionId: "session_a", sequence: 1 },
      { label: "rollup_resume", sessionId: "session_a", sequence: 2 },
      { label: "rollup_route", sessionId: "session_b", sequence: 3 },
    ]);
    for (const group of archive.groups ?? []) {
      expect(() => JSON.parse(group.content)).not.toThrow();
    }
    expect(archive.groups.map((group: { sessionId?: string; captureGeneration?: string }) => [
      group.sessionId,
      group.captureGeneration,
    ])).toEqual([
      ["session_a", "generation_one"],
      ["session_a", "generation_two"],
      ["session_b", "generation_one"],
    ]);
  });

  it("selects cumulative winners independent of reverse or randomized storage order", async () => {
    const categories = [
      ["t3-transcript", "application/x-ndjson"],
      ["t3-orchestration-events", "application/x-ndjson"],
      ["t3-session-rollup", "application/json"],
    ] as const;
    const candidates = [
      ["stale", "2026-08-04T16:02:00.000Z", 0, 1, 3],
      ["greatest", "2026-08-04T16:01:00.000Z", 0, 1, 5],
      ["equal-old", "2026-08-04T16:04:00.000Z", 1, 10, 7],
      ["equal-new", "2026-08-04T16:05:00.000Z", 1, 10, 7],
      ["equal-tie-a", "2026-08-04T16:06:00.000Z", 1, 10, 7],
      ["equal-tie-b", "2026-08-04T16:06:00.000Z", 1, 10, 7],
    ] as const;
    const objects = new Map<string, string>();
    const records: Array<{
      category: typeof categories[number][0];
      objectKey: string;
      contentType: string;
      createdAt: string;
    }> = [];
    for (const [category, contentType] of categories) {
      for (const [label, createdAt, chunkIndex, startSequence, endSequence] of candidates) {
        const objectKey = `${category}/${label}`;
        objects.set(objectKey, `${JSON.stringify({
          _faultlineT3Chunk: 1,
          threadId: "thread_order",
          sessionId: "session_order",
          captureGeneration: "generation_order",
          chunkIndex,
          startSequence,
          endSequence,
        })}\n${JSON.stringify({ label, endSequence })}\n`);
        records.push({ category, objectKey, contentType, createdAt });
      }
    }
    const orderings = [
      records.slice().reverse(),
      seededShuffle(records, 0x51a7e),
      seededShuffle(records, 0xc30a6d9),
      ...categories.map(([category], index) => [
        ...seededShuffle(
          records.filter((record) => record.category === category),
          0x7000 + index,
        ),
        ...records.filter((record) => record.category !== category),
      ]),
    ];
    const baseline = await reconstructT3Archive(
      records,
      async (objectKey) => Buffer.from(objects.get(objectKey)!),
    );
    const baselineSnapshot = archiveSnapshot(baseline, categories);

    for (const ordered of orderings) {
      const archive = await reconstructT3Archive(
        ordered,
        async (objectKey) => Buffer.from(objects.get(objectKey)!),
      );
      expect(archiveSnapshot(archive, categories)).toBe(baselineSnapshot);
      for (const [category] of categories) {
        const projection = archive[category]!;
        expect(projection.content).toContain('"label":"greatest"');
        expect(projection.content).toContain('"label":"equal-tie-b"');
        expect(projection.content).not.toContain('"label":"stale"');
        expect(projection.content).not.toContain('"label":"equal-old"');
        expect(projection.chunks).toBe(2);
        if (category === "t3-session-rollup") {
          expect(() => JSON.parse(projection.content)).not.toThrow();
          expect(projection.groups).toHaveLength(1);
          expect(() => JSON.parse(projection.groups?.[0]?.content ?? "")).not.toThrow();
        }
      }
    }
  });

  it("orders multi-session and multi-generation groups from canonical metadata", async () => {
    const records = [
      ["generation-one-late", "2026-08-04T16:10:00.000Z", "thread_same", "session_a", "generation_one", 1, 2, 2],
      ["generation-one-early", "2026-08-04T16:00:00.000Z", "thread_same", "session_a", "generation_one", 0, 1, 1],
      ["generation-two", "2026-08-04T16:05:00.000Z", "thread_same", "session_a", "generation_two", 0, 3, 3],
      ["route-session", "2026-08-04T16:07:00.000Z", "thread_route", "session_b", "generation_one", 0, 4, 4],
    ] as const;
    const objects = new Map<string, string>(records.map(([label, , threadId, sessionId, captureGeneration, chunkIndex, startSequence, endSequence]) => [
      label,
      `${JSON.stringify({
        _faultlineT3Chunk: 1,
        threadId,
        sessionId,
        captureGeneration,
        chunkIndex,
        startSequence,
        endSequence,
      })}\n{"label":"${label}"}\n`,
    ]));
    const inputs = records.map(([label, createdAt]) => ({
      category: "t3-transcript" as const,
      objectKey: label,
      contentType: "application/x-ndjson",
      createdAt,
    }));
    const archiveFor = (ordered: typeof inputs) => reconstructT3Archive(
      ordered,
      async (objectKey) => Buffer.from(objects.get(objectKey)!),
    );
    const baseline = await archiveFor(inputs);
    const baselineSnapshot = archiveSnapshot(baseline, [["t3-transcript", "application/x-ndjson"]]);
    for (const ordered of [
      inputs.slice().reverse(),
      seededShuffle(inputs, 0x12345678),
      seededShuffle(inputs, 0x87654321),
    ]) {
      const archive = await archiveFor(ordered);
      expect(archiveSnapshot(archive, [["t3-transcript", "application/x-ndjson"]]))
        .toBe(baselineSnapshot);
      expect(archive["t3-transcript"]?.groups?.map((group) => [
        group.sessionId,
        group.captureGeneration,
      ])).toEqual([
        ["session_a", "generation_one"],
        ["session_a", "generation_two"],
        ["session_b", "generation_one"],
      ]);
    }
  });
});

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const shuffled = [...items];
  let state = seed >>> 0;
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const swapIndex = state % (index + 1);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex]!, shuffled[index]!];
  }
  return shuffled;
}

function archiveSnapshot(
  archive: Record<string, {
    content: string;
    contentType: string;
    chunks: number;
    groups?: Array<Record<string, unknown>>;
  }>,
  categories: readonly (readonly [string, string])[],
): string {
  return JSON.stringify(categories.map(([category]) => {
    const projection = archive[category]!;
    return {
      category,
      content: projection.content,
      contentType: projection.contentType,
      chunks: projection.chunks,
      groups: projection.groups,
    };
  }));
}

function harness(options: {
  getArtifact: ReturnType<typeof vi.fn>;
  listArtifacts?: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  authenticatedAgent?: ReturnType<typeof vi.fn>;
}) {
  const app = Fastify({ logger: false });
  const allow = () =>
    async (_request: FastifyRequest, _reply: FastifyReply) => undefined;
  registerArtifactRoutes({
    app,
    store: {
      getArtifact: options.getArtifact,
      listArtifacts: options.listArtifacts ?? vi.fn(async () => []),
    },
    artifactStorage: {
      get: options.get,
    },
    authenticatedAgent: options.authenticatedAgent ?? vi.fn(async () => undefined),
    requirePortalPermission: allow,
    portalOrganization: () => "org_alpha",
    safeError: () => "Artifact metadata was rejected",
  } as unknown as BrokerRouteContext);
  applications.push(app);
  return app;
}

function evidenceHarness(options: {
  agent?: { id: string; organizationId: string; type: "developer" };
  job?: Record<string, unknown>;
  tamperSnapshot?: boolean;
  operationKey?: string;
  sourceIncidentId?: string;
  combinedIncidentIds?: string[];
  selectedAttachment?: boolean;
  selectedAttachmentCount?: number;
  decodedTextBytes?: number;
} = {}) {
  const app = Fastify({ logger: false });
  const selectedAttachment = options.selectedAttachment === true;
  const selectedAttachmentCount = selectedAttachment ? Math.max(1, options.selectedAttachmentCount ?? 1) : 0;
  const attachmentIds = Array.from({ length: selectedAttachmentCount }, (_, index) => index === 0 ? "email_attachment_one" : `email_attachment_${index + 1}`);
  const attachmentBytesById = new Map(attachmentIds.map((id) => [id, Buffer.from("clean attachment")]));
  const attachmentSha256ById = new Map([...attachmentBytesById].map(([id, bytes]) => [id, createHash("sha256").update(bytes).digest("hex")]));
  const attachmentArtifactIds = new Map(attachmentIds.map((id, index) => [id, index === 0 ? "art_attachment_one" : `art_${id}`]));
  const decodedArtifactIds = new Map(attachmentIds.map((id, index) => [id, index === 0 ? "art_decoded_one" : `art_decoded_${id}`]));
  const decodedBytesById = options.decodedTextBytes
    ? new Map(attachmentIds.map((id) => [id, Buffer.alloc(options.decodedTextBytes!, "x")]))
    : new Map<string, Buffer>();
  const snapshot = {
    intakeId: "email_intake_one",
    issueId: "email_issue_one",
    prompt: "Investigate the issue.",
    ...(options.sourceIncidentId ? { sourceIncidentId: options.sourceIncidentId } : {}),
    ...(options.combinedIncidentIds ? { combinedIncidentIds: options.combinedIncidentIds } : {}),
    selectedAttachmentIds: attachmentIds,
    selectedAttachmentHashes: attachmentIds.map((id) => attachmentSha256ById.get(id)),
    selectedAttachmentArtifacts: attachmentIds.map((id) => ({
      attachmentId: id,
      artifactId: attachmentArtifactIds.get(id),
      ...(decodedBytesById.has(id) ? { decodedArtifactId: decodedArtifactIds.get(id) } : {}),
    })),
    createdAt: "2026-08-11T00:00:00.000Z",
    createdBy: "portal:operator",
  };
  const snapshotBytes = Buffer.from(JSON.stringify(snapshot), "utf8");
  const objectBytes = options.tamperSnapshot
    ? Buffer.from(`${snapshotBytes.toString("utf8")}tampered`, "utf8")
    : snapshotBytes;
  const agent = Object.prototype.hasOwnProperty.call(options, "agent")
    ? options.agent
    : { id: "dev_one", organizationId: "org_alpha", type: "developer" as const };
  const job = {
    id: "job_email_one",
    organizationId: "org_alpha",
    claimedBy: "dev_one",
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    state: "running-engine",
    incidentId: "inc_one",
    emailLaunchEvidenceSnapshotArtifactId: "art_snapshot_one",
    ...options.job,
  };
  const primaryIncidentId = String(job.incidentId);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const snapshotArtifact = {
    id: "art_snapshot_one",
    organizationId: "org_alpha",
    category: "email-decoded-evidence" as const,
    incidentId: primaryIncidentId,
    operationKey: options.operationKey ?? "email-launch:email_intake_one:email_issue_one",
    objectKey: "org_alpha/snapshot",
    contentType: "application/json",
    byteLength: objectBytes.byteLength,
    sha256: createHash("sha256").update(snapshotBytes).digest("hex"),
    createdAt: "2026-08-11T00:00:00.000Z",
    expiresAt,
  };
  registerArtifactRoutes({
    app,
    store: {
      getJob: vi.fn(async () => job),
      getArtifact: vi.fn(async (_organizationId: string, id: string) => {
        if (id === snapshotArtifact.id) return snapshotArtifact;
        for (const [attachmentId, artifactId] of attachmentArtifactIds) {
          if (id === artifactId) return {
            id,
            organizationId: "org_alpha",
            category: "email-attachment" as const,
            operationKey: `email-attachment:${attachmentId}`,
            objectKey: `org_alpha/${attachmentId}`,
            contentType: "application/pdf",
            byteLength: attachmentBytesById.get(attachmentId)!.byteLength,
            sha256: attachmentSha256ById.get(attachmentId)!,
            createdAt: "2026-08-11T00:00:00.000Z",
            expiresAt,
          };
        }
        for (const [attachmentId, decodedArtifactId] of decodedArtifactIds) {
          if (id === decodedArtifactId) return {
            id,
            organizationId: "org_alpha",
            category: "email-decoded-evidence" as const,
            operationKey: `email-decoded:${attachmentId}`,
            objectKey: `org_alpha/${attachmentId}-decoded`,
            contentType: "text/plain",
            byteLength: decodedBytesById.get(attachmentId)!.byteLength,
            sha256: createHash("sha256").update(decodedBytesById.get(attachmentId)!).digest("hex"),
            createdAt: "2026-08-11T00:00:00.000Z",
            expiresAt,
          };
        }
        return undefined;
      }),
      listArtifacts: vi.fn(async () => []),
      backend: {
        read: vi.fn(async () => ({
          emailIntakes: [{ id: "email_intake_one", organizationId: "org_alpha", receiptId: "email_receipt_one", attachmentIds, issueIds: ["email_issue_one"], incidentIds: selectedAttachment ? [options.sourceIncidentId ?? primaryIncidentId] : [primaryIncidentId], issueIncidentIds: selectedAttachment && options.sourceIncidentId ? { email_issue_one: [options.sourceIncidentId] } : undefined }],
          emailAttachments: attachmentIds.map((id, index) => ({ id, organizationId: "org_alpha", receiptId: "email_receipt_one", filename: index === 0 ? "report.pdf" : `report-${index + 1}.pdf`, scanState: "clean", sha256: attachmentSha256ById.get(id)!, artifactId: attachmentArtifactIds.get(id), ...(decodedBytesById.has(id) ? { decodedArtifactId: decodedArtifactIds.get(id) } : {}) })),
          incidents: [
            { id: primaryIncidentId, organizationId: "org_alpha" },
            ...(options.sourceIncidentId ? [{ id: options.sourceIncidentId, organizationId: "org_alpha", duplicateOfIncidentId: primaryIncidentId }] : []),
          ],
        })),
      },
    },
    artifactStorage: { get: vi.fn(async (objectKey: string) => {
      if (objectKey === "org_alpha/snapshot") return objectBytes;
      for (const [attachmentId, bytes] of attachmentBytesById) {
        if (objectKey === `org_alpha/${attachmentId}`) return bytes;
      }
      for (const [attachmentId, bytes] of decodedBytesById) {
        if (objectKey === `org_alpha/${attachmentId}-decoded`) return bytes;
      }
      return objectBytes;
    }) },
    authenticatedAgent: vi.fn(async () => agent),
    authenticatedDeveloper: vi.fn(async (_request, reply) => {
      if (!agent) {
        await reply.code(401).send({ error: "A valid agent access token is required" });
        return undefined;
      }
      return agent;
    }),
    requirePortalPermission: () => async () => undefined,
    portalOrganization: () => "org_alpha",
    safeError: () => "safe error",
  } as unknown as BrokerRouteContext);
  applications.push(app);
  return app;
}
