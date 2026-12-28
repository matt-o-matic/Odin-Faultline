import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  agentTokenProof,
  agentDeviceKeyRotationProof,
  RepositoryDesiredStateSchema,
  type AgentInventory,
  type CommandEnvelope,
  type MonitorSourceDefinition,
  type ObservedError,
  type ProviderRegistration,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import {
  emptyData,
  normalizeData,
  type AgentRecord,
} from "./store-data.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("BrokerStore", () => {
  it("persists mutation idempotency reservations and completed responses", async () => {
    const store = await temporaryStore();
    const input = { organizationId: DEFAULT_ORGANIZATION_ID, key: "request-key-123", operation: "POST:/api/test", requestHash: "hash", actor: "oidc:test" };
    expect(await store.reserveMutation(input)).toEqual({ state: "reserved" });
    expect(await store.reserveMutation(input)).toEqual({ state: "in-progress" });
    await store.completeMutation(input.organizationId, input.key, { statusCode: 201, contentType: "application/json", payload: "{\"ok\":true}" });
    expect(await store.reserveMutation(input)).toMatchObject({ state: "complete", statusCode: 201, payload: "{\"ok\":true}" });
    expect(await store.reserveMutation({ ...input, requestHash: "other" })).toEqual({ state: "conflict" });
  });

  it("groups repeated errors before any developer job is created", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-store-"));
    temporaryDirectories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();

    const error: ObservedError = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      source: "flat-file",
      service: "payments",
      environment: "production",
      severity: "critical",
      message: "Error: settlement timed out",
      occurredAt: "2026-07-21T20:00:00.000Z",
      repository: { slug: "acme/payments" },
      attributes: {},
    };

    const first = await store.recordError(error);
    const second = await store.recordError({ ...error, occurredAt: "2026-07-21T20:01:00.000Z" });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.incident.id).toBe(first.incident.id);
    expect(second.incident.occurrences).toBe(2);
  });

  it("acknowledges retried monitor batches without counting an occurrence twice", async () => {
    const store = await temporaryStore();
    const delivery = { deliveryId: "evt_retry-safe", error: observedError() };
    const first = await store.recordErrorBatch(DEFAULT_ORGANIZATION_ID, [delivery]);
    const retry = await store.recordErrorBatch(DEFAULT_ORGANIZATION_ID, [delivery]);

    expect(first.acknowledged).toEqual([delivery.deliveryId]);
    expect(retry.acknowledged).toEqual([delivery.deliveryId]);
    expect(retry.results).toEqual([]);
    expect((await store.listIncidents({ page: 1, pageSize: 10, sort: "newest", organizationId: DEFAULT_ORGANIZATION_ID })).items[0]?.occurrences).toBe(1);
  });

  it("recovers an aged ambiguous mutation without exposing its idempotency key in audit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"));
    const store = await temporaryStore();
    const key = "test-key-001";
    expect(await store.reserveMutation({ organizationId: "org_mutation", key, operation: "POST:/api/test", requestHash: "hash", actor: "user:one" })).toEqual({ state: "reserved" });
    await expect(store.releaseAmbiguousMutation("org_mutation", key, "user:admin", "retry after lost response")).rejects.toThrow(/one minute/i);

    vi.setSystemTime(new Date("2026-07-22T12:01:01.000Z"));
    expect(await store.releaseAmbiguousMutation("org_mutation", key, "user:admin", "retry after lost response")).toBe(true);
    expect(await store.listMutationReceipts("org_mutation")).toEqual([]);
    const audit = (await store.listAudits("org_mutation")).find((event) => event.action === "mutation-receipt.release");
    expect(audit?.targetId).not.toContain(key);
    expect(audit?.reason).toBe("retry after lost response");
  });

  it("preserves pre-tenancy deduplication while normalizing a legacy fingerprint", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-store-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    const store = new BrokerStore(path);
    await store.initialize();
    const error = observedError();
    await store.recordError(error);

    const persisted = JSON.parse(await readFile(path, "utf8")) as { incidents: Array<Record<string, unknown>> };
    persisted.incidents[0]!.fingerprint = "legacy-pre-tenancy-fingerprint";
    delete persisted.incidents[0]!.organizationId;
    const storedError = persisted.incidents[0]!.error as Record<string, unknown>;
    delete storedError.organizationId;
    await writeFile(path, JSON.stringify(persisted), "utf8");

    const migrated = new BrokerStore(path);
    await migrated.initialize();
    const duplicate = await migrated.recordError({ ...error, occurredAt: "2026-07-21T20:02:00.000Z" });

    expect(duplicate.created).toBe(false);
    expect(duplicate.incident.occurrences).toBe(2);
  });

  it("backfills one explicitly unbound Device per legacy Agent without inferring shared hardware", async () => {
    const store = await temporaryStore();
    const developer = await activeTestAgent(store, "developer");
    const monitor = await activeTestAgent(store, "monitor");

    const devices = await store.listDevices(DEFAULT_ORGANIZATION_ID);

    expect(devices).toHaveLength(2);
    expect(new Set(devices.flatMap((device) => device.endpointIds))).toEqual(new Set([developer.id, monitor.id]));
    expect(devices.every((device) =>
      device.identityState === "legacy_unbound"
      && device.assuranceProvider === "legacy_unbound"
      && !device.bindingKey)).toBe(true);
  });

  it("repairs partial legacy backfill idempotently without losing endpoint state", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const agent: AgentRecord = {
      id: "dev_legacy_partial",
      organizationId: DEFAULT_ORGANIZATION_ID,
      type: "developer",
      displayName: "Legacy development station",
      platform: {
        os: "windows",
        architecture: "x64",
        version: "11",
      },
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION, 1],
      status: "active",
      enrolledAt: "2026-07-20T12:00:00.000Z",
      lastHeartbeatAt: "2026-07-24T12:00:00.000Z",
      publicKeyJwk: publicKey.export({ format: "jwk" }),
    };
    const source = emptyData();
    source.agents.push(agent);
    const first = normalizeData(source);
    const deviceId = first.agents[0]!.deviceId!;

    expect(first.devices).toHaveLength(1);
    expect(first.deviceEndpoints).toHaveLength(1);
    expect(first.devices[0]).toMatchObject({
      deviceId,
      identityState: "legacy_unbound",
      endpointIds: [agent.id],
    });

    const partial = structuredClone(first);
    partial.deviceEndpoints = [];
    partial.devices[0]!.endpointIds = [];
    partial.agents[0]!.lifecycleState = "decommission_pending";
    partial.agents[0]!.healthState = "degraded";
    partial.agents[0]!.readinessState = "not_ready";
    partial.agents[0]!.installedVersion = "0.0.9-legacy";
    const repaired = normalizeData(partial);

    expect(repaired.devices).toHaveLength(1);
    expect(repaired.devices[0]!.endpointIds).toEqual([agent.id]);
    expect(repaired.deviceEndpoints).toEqual([
      expect.objectContaining({
        endpointId: agent.id,
        deviceId,
        lifecycleState: "decommission_pending",
        healthState: "degraded",
        readinessState: "not_ready",
        installedVersion: "0.0.9-legacy",
      }),
    ]);
    const repeated = normalizeData(structuredClone(repaired));
    expect(repeated.devices).toHaveLength(1);
    expect(repeated.deviceEndpoints).toHaveLength(1);
    expect(repeated.agents[0]).toMatchObject({
      deviceId,
      lifecycleState: "decommission_pending",
      healthState: "degraded",
      readinessState: "not_ready",
      installedVersion: "0.0.9-legacy",
    });
  });

  it("migrates registration-less GitHub policies to a central registration", () => {
    const source = emptyData();
    source.repositoryDesiredStates = [RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      organizationId: DEFAULT_ORGANIZATION_ID,
      revisionId: "rev_legacy_provider",
      authoredAt: "2026-07-20T12:00:00.000Z",
      authoredBy: "system:legacy",
      configuration: {
        repositories: [{ slug: "acme/payments" }],
      },
    })];

    const migrated = normalizeData(source);
    const configuration = migrated.repositoryDesiredStates[0]!.configuration;
    expect(configuration.providerRegistrations).toEqual([
      expect.objectContaining({
        adapterId: "github",
        organizationId: DEFAULT_ORGANIZATION_ID,
        baseUrl: "https://github.com",
        enabled: true,
      }),
    ]);
    const registrationId = configuration.providerRegistrations[0]!.id;
    expect(configuration.repositories[0]).toMatchObject({
      scm: { adapterId: "github", registrationId },
      tracker: { adapterId: "github", registrationId },
    });

    const repeated = normalizeData(structuredClone(migrated));
    expect(repeated.repositoryDesiredStates[0]!.configuration)
      .toEqual(configuration);
  });

  it("enrolls a device with a single-use token and authenticates signed short-lived sessions", async () => {
    const store = await temporaryStore();
    const enrollment = await store.createEnrollmentToken({
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentType: "developer",
      actor: "portal:Admin",
    });
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const agent = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Developer station",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "windows", architecture: "x64", version: "11" },
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION, 1],
    });
    await expect(store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Replay",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "windows", architecture: "x64", version: "11" },
      capabilities: [],
      supportedContractVersions: [CONTRACT_VERSION],
    })).rejects.toThrow(/already used/i);
    await expect(mintAgentToken(store, agent, privateKey)).rejects.toThrow(/not active/i);
    await store.setAgentStatus(DEFAULT_ORGANIZATION_ID, agent.id, "active", "portal:Admin");
    const signed = {
      ...signedTokenRequest(agent, privateKey, "unique-nonce-value"),
      contractVersion: CONTRACT_VERSION,
    };
    const token = await store.mintAgentAccessToken(signed);
    expect(token.agent.supportedContractVersions).toEqual([CONTRACT_VERSION, 1]);
    expect((await store.authenticateAgent(token.accessToken))?.id).toBe(agent.id);
    await expect(store.mintAgentAccessToken(signed)).rejects.toThrow(/already used/i);
    await store.setAgentStatus(DEFAULT_ORGANIZATION_ID, agent.id, "revoked", "portal:Admin");
    expect(await store.authenticateAgent(token.accessToken)).toBeUndefined();
  });

  it("leases typed commands idempotently and enforces the command state machine", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const command: CommandEnvelope = {
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_first",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: { kind: "pool", agentType: "developer", requiredCapabilities: ["developer.status"] },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "portal:Admin",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "status-refresh-1",
      correlationId: "cor_test",
      traceId: "trace_test",
      approvalIds: [],
    };

    const first = await store.createCommand(command);
    const replay = await store.createCommand({ ...command, commandId: "cmd_replay" });
    expect(replay.envelope.commandId).toBe(first.envelope.commandId);
    const leased = await store.leaseNextCommand(agent, 60);
    expect(leased?.state).toBe("leased");
    expect(leased?.leasedBy).toBe(agent.id);
    const acknowledged = await store.updateCommand(agent, command.commandId, "acknowledged");
    expect((await store.updateCommand(agent, command.commandId, "acknowledged"))?.state).toBe("acknowledged");
    expect(acknowledged?.state).toBe("acknowledged");
    const running = await store.updateCommand(agent, command.commandId, "running");
    expect((await store.updateCommand(agent, command.commandId, "acknowledged"))?.state).toBe("running");
    expect((await store.updateCommand(agent, command.commandId, "running"))?.state).toBe("running");
    expect(running?.state).toBe("running");
    const completed = await store.updateCommand(agent, command.commandId, "succeeded", "Status reported");
    expect(completed?.state).toBe("succeeded");
    expect(await store.updateCommand(
      agent,
      command.commandId,
      "succeeded",
      "Locally replayed terminal result",
    )).toEqual(completed);
    expect((await store.listCommandAttempts(DEFAULT_ORGANIZATION_ID, command.commandId)).map((attempt) => attempt.state)).toEqual([
      "leased", "acknowledged", "running", "succeeded",
    ]);
    expect(await store.listCommandAttempts("org_other", command.commandId)).toEqual([]);
    await expect(store.updateCommand(agent, command.commandId, "running")).rejects.toThrow(/invalid command transition/i);
  });

  it("routes group commands only to centrally assigned members with enabled capabilities", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    await store.saveStationPolicy({
      stationId: agent.id,
      displayName: "Payments station",
      logicalGroups: ["other"],
      enabledCapabilities: ["developer.status"],
    }, "portal:Admin", DEFAULT_ORGANIZATION_ID);
    await store.createCommand({
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_group_route",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: { kind: "group", group: "payments", agentType: "developer", requiredCapabilities: ["developer.status"] },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "portal:Admin",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "group-route-request",
      correlationId: "cor_group_route",
      traceId: "trace_group_route",
      approvalIds: [],
    });
    expect(await store.leaseNextCommand(agent, 60)).toBeUndefined();
    await store.saveStationPolicy({
      stationId: agent.id,
      displayName: "Payments station",
      logicalGroups: ["payments"],
      enabledCapabilities: ["developer.status"],
    }, "portal:Admin", DEFAULT_ORGANIZATION_ID);
    expect((await store.leaseNextCommand(agent, 60))?.leasedBy).toBe(agent.id);
    expect((await store.listAgents(DEFAULT_ORGANIZATION_ID)).find((candidate) => candidate.id === agent.id)?.displayName).toBe("Payments station");
  });

  it("rotates a device key with new-key proof and preserves a bounded old-key token-mint overlap", async () => {
    const store = await temporaryStore();
    const enrollment = await store.createEnrollmentToken({ organizationId: DEFAULT_ORGANIZATION_ID, agentType: "developer", actor: "portal:Admin" });
    const oldKey = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Rotating station",
      publicKeyJwk: oldKey.publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [],
      supportedContractVersions: [CONTRACT_VERSION],
    });
    const agent = (await store.setAgentStatus(DEFAULT_ORGANIZATION_ID, enrolled.id, "active", "portal:Admin"))!;
    const newKey = generateKeyPairSync("ed25519");
    const newPublicKeyJwk = newKey.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const timestamp = new Date().toISOString();
    const nonce = "device-key-rotation-nonce";
    await store.rotateAgentDeviceKey(agent, {
      agentId: agent.id,
      timestamp,
      nonce,
      newPublicKeyJwk,
      newKeySignature: sign(null, Buffer.from(agentDeviceKeyRotationProof(agent.id, timestamp, nonce, newPublicKeyJwk)), newKey.privateKey).toString("base64url"),
    });
    expect((await store.mintAgentAccessToken(signedTokenRequest(agent, oldKey.privateKey, "old-key-overlap-nonce"))).agent.id).toBe(agent.id);
    expect((await store.mintAgentAccessToken(signedTokenRequest(agent, newKey.privateKey, "new-key-active-nonce"))).agent.id).toBe(agent.id);
  });

  it("supersedes an undelivered configuration revision for the same agent", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const make = (revisionId: string, commandId: string): CommandEnvelope => ({ schemaVersion: CONTRACT_VERSION, commandId, organizationId: DEFAULT_ORGANIZATION_ID, target: { kind: "agent", agentId: agent.id }, type: "developer.configuration.apply", payload: { type: "developer.configuration.apply", data: { revisionId } }, requestedBy: "oidc:test", requestedAt: new Date().toISOString(), idempotencyKey: `${revisionId}-${agent.id}`, correlationId: `cor_${revisionId}`, traceId: `trace_${revisionId}`, policyRevisionId: revisionId, approvalIds: [] });
    await store.createCommand(make("rev_one", "cmd_config-one"));
    await store.createCommand(make("rev_two", "cmd_config-two"));
    const commands = await store.listCommands(DEFAULT_ORGANIZATION_ID);
    expect(commands.find((command) => command.envelope.commandId === "cmd_config-one")?.state).toBe("expired");
    expect(commands.find((command) => command.envelope.commandId === "cmd_config-two")?.state).toBe("queued");
  });

  it("keeps incident queries and desired-state revisions isolated by organization", async () => {
    const store = await temporaryStore();
    await store.recordError({ ...observedError(), organizationId: "org_alpha" });
    await store.recordError({ ...observedError(), organizationId: "org_beta" });
    const alphaGitHub = await registerGitHub(store, "org_alpha", "alpha");
    const betaGitHub = await registerGitHub(store, "org_beta", "beta");
    await store.saveRepositoryPolicy(repositoryPolicy("alpha/service", "api", alphaGitHub.id), "oidc:alpha:admin", "org_alpha");
    await store.saveRepositoryPolicy(repositoryPolicy("beta/service", "api", betaGitHub.id), "oidc:beta:admin", "org_beta");

    const alphaIncidents = await store.listIncidents({ organizationId: "org_alpha", page: 1, pageSize: 20, sort: "newest" });
    const betaIncidents = await store.listIncidents({ organizationId: "org_beta", page: 1, pageSize: 20, sort: "newest" });
    expect(alphaIncidents.items).toHaveLength(1);
    expect(betaIncidents.items).toHaveLength(1);
    expect(alphaIncidents.items[0]?.organizationId).toBe("org_alpha");
    expect((await store.getRepositoryDesiredState("org_alpha")).configuration.repositories[0]?.slug).toBe("alpha/service");
    expect((await store.getRepositoryDesiredState("org_beta")).configuration.repositories[0]?.slug).toBe("beta/service");
  });

  it("isolates agent inventory, command claiming, artifacts, mobile devices, audits, and administrative mutations", async () => {
    const store = await temporaryStore();
    const alpha = await activeTestAgent(store, "developer", "org_alpha");
    const beta = await activeTestAgent(store, "developer", "org_beta");
    const command = (organizationId: string, agentId: string, suffix: string): CommandEnvelope => ({
      schemaVersion: CONTRACT_VERSION, commandId: `cmd_${suffix}`, organizationId,
      target: { kind: "agent", agentId: agentId as `dev_${string}` }, type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} }, requestedBy: `oidc:${organizationId}:admin`,
      requestedAt: new Date().toISOString(), idempotencyKey: `isolation-${suffix}`, correlationId: `cor_${suffix}`, traceId: `trace_${suffix}`, approvalIds: [],
    });
    await store.createCommand(command("org_alpha", alpha.id, "alpha"));
    await store.createCommand(command("org_beta", beta.id, "beta"));
    await expect(store.createCommand(command("org_alpha", beta.id, "cross"))).rejects.toThrow(/this organization/i);
    expect((await store.leaseNextCommand(alpha))?.organizationId).toBe("org_alpha");
    expect((await store.listCommands("org_alpha")).every((item) => item.organizationId === "org_alpha")).toBe(true);
    expect((await store.listAgents("org_alpha")).map((item) => item.id)).toEqual([alpha.id]);

    await store.createArtifact({ organizationId: "org_alpha", actor: alpha.id, category: "patch", objectKey: "org_alpha/a", contentType: "text/plain", byteLength: 1, sha256: "a".repeat(64), expiresAt: "2027-07-22T00:00:00.000Z" });
    expect(await store.listArtifacts("org_beta")).toEqual([]);
    const mobile = await store.registerMobileDevice("org_alpha", "user:alpha", { installationId: "mdi_00000000-0000-4000-8000-000000000004", platform: "ios", pushToken: "ExponentPushToken[alpha-token-long-enough]" }, "user:alpha");
    expect(await store.listMobileDevices("org_beta")).toEqual([]);
    expect(await store.removeMobileDevice("org_beta", mobile.id, "user:alpha", "user:alpha", true)).toBe(false);
    expect((await store.listAudits("org_beta")).every((item) => item.organizationId === "org_beta")).toBe(true);
  });

  it("supports tenant-scoped priority, cancellation, retry, and queue cleanup", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const task = await store.claimNextTriageTask("triage-worker", DEFAULT_ORGANIZATION_ID);
    const promoted = await store.updateTriageTask(task!.id, triageUpdate(task!, triageResult("fatal")));
    const jobId = promoted!.job!.id;
    expect(promoted!.job).not.toHaveProperty("preSteeringInstructions");

    const prioritized = await store.setJobPriority(DEFAULT_ORGANIZATION_ID, jobId, 75, "oidc:test:admin");
    expect(prioritized?.priority?.manual).toBe(75);
    expect(await store.setJobPriority("org_other", jobId, 100, "oidc:other:admin")).toBeUndefined();

    const cancelled = await store.cancelJob(DEFAULT_ORGANIZATION_ID, jobId, "oidc:test:admin");
    expect(cancelled?.state).toBe("cancelled");
    const retried = await store.retryJob(DEFAULT_ORGANIZATION_ID, jobId, "oidc:test:admin");
    expect(retried?.state).toBe("queued");

    expect(await store.removeQueuedJobs(
      "org_other",
      "oidc:other:admin",
      { scope: "all" },
    )).toEqual({ removed: 0 });
    expect(await store.removeQueuedJobs(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      { scope: "selected", jobIds: [jobId] },
    )).toEqual({ removed: 1 });
    expect(await store.getJob(jobId)).toBeUndefined();
    expect((await store.getIncident(promoted!.incident!.id))?.status).toBe("triaged");
  });

  it("holds uncertain tracker matches until an audited tenant decision", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const task = await store.claimNextTriageTask("triage-worker", DEFAULT_ORGANIZATION_ID);
    const promoted = await store.updateTriageTask(task!.id, triageUpdate(task!, triageResult("fatal")));
    const jobId = promoted!.job!.id;
    const candidate = { organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github" as const, kind: "issue" as const, externalId: "42", url: "https://github.com/acme/payments/issues/42", status: "OPEN", title: "Maybe related" };
    await store.updateJob(jobId, { state: "possible-duplicate", duplicateCandidates: [candidate] });

    const resolved = await store.resolvePossibleDuplicate(DEFAULT_ORGANIZATION_ID, jobId, { decision: "novel" }, "oidc:test:operator");
    expect(resolved?.state).toBe("queued");
    expect(resolved?.duplicateResolution?.decision).toBe("novel");
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((event) => event.action === "investigation.duplicate.novel")).toBe(true);
  });

  it("does not create parallel work when a later occurrence reaches a held investigation", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const initialTask = await store.claimNextTriageTask("triage-worker", DEFAULT_ORGANIZATION_ID);
    const promoted = await store.updateTriageTask(initialTask!.id, triageUpdate(initialTask!, triageResult("fatal")));
    await store.updateJob(promoted!.job!.id, { state: "possible-duplicate", message: "Operator review required" });

    await store.recordError({ ...observedError(), occurredAt: "2026-07-21T20:01:00.000Z" });
    const recurrenceTask = await store.claimNextTriageTask("triage-worker", DEFAULT_ORGANIZATION_ID);
    const recurrence = await store.updateTriageTask(recurrenceTask!.id, triageUpdate(recurrenceTask!, nanoOnlyResult("fatal")));
    const jobs = await store.listJobs({ page: 1, pageSize: 10, sort: "newest", organizationId: DEFAULT_ORGANIZATION_ID });

    expect(recurrence?.job?.id).toBe(promoted?.job?.id);
    expect(recurrence?.job?.state).toBe("possible-duplicate");
    expect(await store.getJob(promoted!.job!.id)).toMatchObject({
      id: promoted!.job!.id,
      state: "possible-duplicate",
    });
    expect(jobs.total).toBe(0);
  });

  it("recovers an abandoned investigation lease and preserves at-least-once assignment", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const task = await store.claimNextTriageTask("triage-worker", DEFAULT_ORGANIZATION_ID);
    await store.updateTriageTask(task!.id, triageUpdate(task!, triageResult("fatal")));

    const first = await store.claimNextJob("dev_first", new Set(["acme/payments"]), DEFAULT_ORGANIZATION_ID, -1);
    expect(first?.attempts).toBe(1);
    const recovered = await store.claimNextJob("dev_second", new Set(["acme/payments"]), DEFAULT_ORGANIZATION_ID, 60);
    expect(recovered?.id).toBe(first?.id);
    expect(recovered?.claimedBy).toBe("dev_second");
    expect(recovered?.attempts).toBe(2);
    expect(recovered?.leaseExpiresAt).toBeTruthy();
  });

  it("atomically enforces per-station investigation capacity", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    await promoteError(store, observedError());
    await promoteError(store, {
      ...observedError(),
      message: "Error: a distinct settlement failure",
      occurredAt: "2026-07-21T20:02:00.000Z",
    });

    const claims = await Promise.all([
      store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId, 60, 1),
      store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId, 60, 1),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId, 60, 1)).toBeUndefined();
    expect(await store.claimNextJob("dev_other", new Set(["acme/payments"]), agent.organizationId, 60, 1)).toBeTruthy();
  });

  it("rejects obsolete claim updates and renewals after reassignment", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    await promoteError(store, observedError());
    const first = await store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId, -1, 1);
    const recovered = await store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId, 60, 1);
    expect(recovered?.attempts).toBe(2);

    expect(await store.updateJob(first!.id, { state: "running-engine" }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: first!.attempts,
    })).toBeUndefined();
    await expect(store.updateJob(recovered!.id, { state: "complete" }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: recovered!.attempts,
    })).rejects.toThrow(/invalid investigation transition/i);
    expect((await store.updateJob(recovered!.id, { state: "checking-duplicates" }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: recovered!.attempts,
    }))?.state).toBe("checking-duplicates");
    const renewal = await store.renewJobLeases(agent, [
      { jobId: recovered!.id, claimAttempt: first!.attempts },
      { jobId: recovered!.id, claimAttempt: recovered!.attempts },
    ]);
    expect(renewal.rejected).toEqual([{ jobId: recovered!.id, claimAttempt: 1 }]);
    expect(renewal.renewed[0]).toMatchObject({ jobId: recovered!.id, claimAttempt: 2 });
  });

  it("allows a verification failure to hand the same claimed run back to an engine", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    await promoteError(store, observedError());
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      60,
      1,
    );
    const claim = {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    };
    for (const state of [
      "checking-duplicates",
      "preparing-worktree",
      "running-engine",
      "verifying",
      "running-engine",
    ] as const) {
      expect((await store.updateJob(claimed!.id, { state }, claim))?.state)
        .toBe(state);
    }
  });

  it("records requested, accepted, and completed cancellation stages", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    await promoteError(store, observedError());
    const claimed = await store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId, 60, 1);
    const requested = await store.cancelJob(agent.organizationId, claimed!.id, "oidc:test:operator");
    expect(requested?.cancellationRequestedAt).toBeTruthy();
    const accepted = await store.acceptJobCancellation(agent, {
      jobId: claimed!.id,
      claimAttempt: claimed!.attempts,
    });
    expect(accepted?.cancellationAcceptedAt).toBeTruthy();
    const completed = await store.updateJob(claimed!.id, {
      state: "cancelled",
      message: "Cancelled by operator.",
    }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    });
    expect(completed?.cancellationCompletedAt).toBeTruthy();
    expect(completed?.state).toBe("cancelled");
  });

  it("recovers an abandoned lightweight-triage lease", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const first = await store.claimNextTriageTask("dev_first", DEFAULT_ORGANIZATION_ID, -1);
    expect(first?.attempts).toBe(1);
    const recovered = await store.claimNextTriageTask("dev_second", DEFAULT_ORGANIZATION_ID, 60);
    expect(recovered?.id).toBe(first?.id);
    expect(recovered?.claimedBy).toBe("dev_second");
    expect(recovered?.attempts).toBe(2);
  });

  it("enforces detailed and high-level retention without crossing tenant boundaries", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const artifact = await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "dev_test",
      category: "patch",
      operationKey: "retention:patch:1",
      objectKey: "org_local/test.patch",
      contentType: "text/x-diff",
      byteLength: 10,
      sha256: "a".repeat(64),
      incidentId: recorded.incident.id,
      expiresAt: "2026-07-22T00:00:00.000Z",
    });
    const replayedArtifact = await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "dev_test",
      category: "patch",
      operationKey: "retention:patch:1",
      objectKey: "org_local/retried.patch",
      contentType: "text/x-diff",
      byteLength: 10,
      sha256: "a".repeat(64),
      incidentId: recorded.incident.id,
      expiresAt: "2026-07-22T00:00:00.000Z",
    });
    expect(replayedArtifact.id).toBe(artifact.id);
    await store.recordError({ ...observedError(), organizationId: "org_other" });

    const detailed = await store.runRetentionSweep(new Date("2026-08-22T00:00:00.000Z"));
    expect(detailed.queuedArtifactDeletions).toBe(1);
    expect(await store.getArtifact(DEFAULT_ORGANIZATION_ID, artifact.id)).toBeUndefined();
    expect(await store.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID)).toEqual(expect.arrayContaining([
      expect.objectContaining({ artifactId: artifact.id, state: "queued" }),
    ]));
    expect((await store.getIncident(recorded.incident.id))?.error.attributes).toEqual({});
    expect((await store.listIncidents({ organizationId: "org_other", page: 1, pageSize: 10, sort: "newest" })).items).toHaveLength(1);

    const highLevel = await store.runRetentionSweep(new Date("2027-08-22T00:00:00.000Z"));
    expect(highLevel.highLevelRecordsDeleted).toBeGreaterThanOrEqual(2);
    expect(await store.getIncident(recorded.incident.id)).toBeUndefined();
  });

  it("versions provider registrations and monitor sources as tenant-authoritative desired state", async () => {
    const store = await temporaryStore();
    const monitor = await activeTestAgent(store, "monitor");
    const providerRevision = await store.saveProviderRegistration({
      adapterId: "jira",
      label: "Acme Jira",
      baseUrl: "https://acme.atlassian.net",
      organizationOrProject: "OPS",
      enabled: true,
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const registration = providerRevision.configuration.providerRegistrations[0]!;
    const github = await registerGitHub(store, DEFAULT_ORGANIZATION_ID, "acme");
    expect(registration.id).toMatch(/^prg_/);

    await store.saveRepositoryPolicy({
      ...repositoryPolicy("acme/payments", "payments"),
      scm: { adapterId: "github", registrationId: github.id },
      tracker: { adapterId: "jira", registrationId: registration.id, projectKey: "OPS" },
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const expectedSourceRevision = (
      await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID)
    ).revisionId;
    const sourceInput = {
      id: "src_payments_logs",
      label: "Payments production log",
      adapterId: "flat-file",
      environment: "production",
      enabled: true,
      paths: ["/var/log/payments.log"],
      repositorySlug: "acme/payments",
      monitorAgentIds: [monitor.id],
    } satisfies MonitorSourceDefinition;
    const sourceRevision = await store.saveMonitorSource(
      sourceInput,
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      expectedSourceRevision,
    );
    expect(sourceRevision.configuration.monitorSources).toHaveLength(1);
    await expect(
      store.saveMonitorSource(
        { ...sourceInput, label: "Stale edit" },
        "oidc:test:admin",
        DEFAULT_ORGANIZATION_ID,
        expectedSourceRevision,
      ),
    ).rejects.toMatchObject({
      currentRevisionId: sourceRevision.revisionId,
    });
    await expect(store.removeProviderRegistration(registration.id, "oidc:test:admin", DEFAULT_ORGANIZATION_ID)).rejects.toThrow(/referenced/i);
    expect((await store.getRepositoryDesiredState("org_other")).configuration.providerRegistrations).toHaveLength(0);
  });

  it("allows only explicitly configured local compatibility monitor targets", async () => {
    const localMonitorId = "mon_local";
    const compatibilityStore = await temporaryStore({
      compatibilityMonitorAgentIds: [localMonitorId],
    });
    const saved = await compatibilityStore.saveMonitorSource(
      {
        id: "src_local_pm2",
        label: "Local PM2",
        adapterId: "pm2",
        environment: "production",
        enabled: true,
        processNames: [],
        monitorAgentIds: [localMonitorId],
      },
      "portal:Admin",
      DEFAULT_ORGANIZATION_ID,
    );
    expect(saved.configuration.monitorSources[0]?.monitorAgentIds).toEqual([
      localMonitorId,
    ]);
    await expect(
      compatibilityStore.validateRepositoryConfiguration(
        saved.configuration,
        DEFAULT_ORGANIZATION_ID,
      ),
    ).resolves.toMatchObject({ monitorSources: [{ id: "src_local_pm2" }] });

    const fabricStore = await temporaryStore();
    await expect(
      fabricStore.saveMonitorSource(
        saved.configuration.monitorSources[0]!,
        "portal:Admin",
        DEFAULT_ORGANIZATION_ID,
      ),
    ).rejects.toThrow(/unavailable|cross-tenant/i);
  });

  it("promotes an agent release to stable only after the designated canary reports healthy", async () => {
    const store = await temporaryStore();
    const canary = await activeTestAgent(store);
    const stable = await activeTestAgent(store);
    await store.saveStationPolicy({ stationId: canary.id, displayName: "Canary", sourceFolders: [], maxConcurrentInvestigations: 1, requestedVersion: "0.2.0", updatePolicy: "drain", rolloutRing: "canary" }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    await expect(store.saveStationPolicy({ stationId: stable.id, displayName: "Stable", sourceFolders: [], maxConcurrentInvestigations: 1, requestedVersion: "0.2.0", updatePolicy: "drain", rolloutRing: "stable" }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID)).rejects.toThrow(/canary reports healthy/i);
    await store.updateObservedState(canary, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: canary.id,
      observedAt: new Date().toISOString(),
      activeCommands: [],
      update: { currentVersion: "0.2.0", requestedVersion: "0.2.0", state: "healthy", lastCheckedAt: new Date().toISOString() },
    });
    const promoted = await store.saveStationPolicy({ stationId: stable.id, displayName: "Stable", sourceFolders: [], maxConcurrentInvestigations: 1, requestedVersion: "0.2.0", updatePolicy: "drain", rolloutRing: "stable" }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    expect(promoted.configuration.stations.find((station) => station.stationId === stable.id)?.requestedVersion).toBe("0.2.0");
  });

  it("stages a tenant canary, promotes the release to every active agent, and applies it to later activations", async () => {
    const store = await temporaryStore();
    const canary = await activeTestAgent(store);
    const stableDeveloper = await activeTestAgent(store);
    const stableMonitor = await activeTestAgent(store, "monitor");
    const staged = await store.stageAgentRelease({
      version: "0.3.0",
      canaryAgentId: canary.id,
      minimumVersion: "0.2.0",
      updatePolicy: "drain",
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    expect(staged.configuration.agentRelease).toMatchObject({ version: "0.3.0", phase: "canary", canaryAgentId: canary.id });
    expect(staged.configuration.stations.find((station) => station.stationId === canary.id)).toMatchObject({ rolloutRing: "canary", requestedVersion: "0.3.0" });
    expect(staged.configuration.stations.find((station) => station.stationId === stableDeveloper.id)?.requestedVersion).toBeUndefined();
    await expect(store.promoteAgentRelease({ version: "0.3.0" }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID)).rejects.toThrow(/canary reports healthy/i);

    await store.updateObservedState(canary, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: canary.id,
      observedAt: new Date().toISOString(),
      activeCommands: [],
      update: { currentVersion: "0.3.0", requestedVersion: "0.3.0", state: "healthy", lastCheckedAt: new Date().toISOString() },
    });
    const promoted = await store.promoteAgentRelease({ version: "0.3.0" }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    expect(promoted.configuration.agentRelease?.phase).toBe("stable");
    expect(promoted.configuration.stations.find((station) => station.stationId === stableDeveloper.id)).toMatchObject({ rolloutRing: "stable", requestedVersion: "0.3.0", minimumVersion: "0.2.0" });
    expect(promoted.configuration.stations.find((station) => station.stationId === stableMonitor.id)).toMatchObject({ rolloutRing: "stable", requestedVersion: "0.3.0" });

    const later = await activeTestAgent(store, "monitor");
    const reconciled = await store.ensureActiveAgentReleasePolicy(later.id, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    expect(reconciled?.configuration.stations.find((station) => station.stationId === later.id)).toMatchObject({ rolloutRing: "stable", requestedVersion: "0.3.0" });
  });
});

async function temporaryStore(
  options: ConstructorParameters<typeof BrokerStore>[1] = {},
): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-store-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"), options);
  await store.initialize();
  return store;
}

async function promoteError(store: BrokerStore, error: ObservedError): Promise<void> {
  await store.recordError(error);
  const task = await store.claimNextTriageTask("triage-worker", error.organizationId);
  await store.updateTriageTask(task!.id, {
    state: "complete",
    claimAttempt: task!.attempts,
    result: triageResult("fatal"),
  });
}

function nanoResult(classification: "fatal" | "crash-like" | "non-fatal" | "uncertain") {
  return {
    classification,
    confidence: 0.91,
    rationale: "Test assessment",
    resolvedModel: "test-nano",
  } as const;
}

function triageResult(classification: "fatal" | "crash-like" | "non-fatal" | "uncertain") {
  return {
    engine: { adapterId: "codex", accountId: "acct_test" },
    nano: nanoResult(classification),
    mini: {
      severity: "error" as const,
      recovery: "unhandled" as const,
      userImpact: "moderate" as const,
      confidence: 0.85,
      rationale: "Test triage",
      resolvedModel: "test-mini",
    },
  };
}

function nanoOnlyResult(classification: "fatal" | "crash-like" | "non-fatal" | "uncertain") {
  return {
    engine: { adapterId: "codex", accountId: "acct_test" },
    nano: nanoResult(classification),
  };
}

function triageUpdate<T>(task: { attempts: number }, result: T) {
  return {
    state: "complete" as const,
    claimAttempt: task.attempts,
    result,
  };
}

function repositoryPolicy(
  slug: string,
  service: string,
  registrationId?: string,
) {
  return {
    slug,
    defaultBranch: "main",
    testCommands: [],
    setupDocs: ["AGENTS.md"],
    associations: { services: [service], processes: [], logPaths: [] },
    ...(registrationId ? {
      scm: { adapterId: "github" as const, registrationId },
      tracker: { adapterId: "github" as const, registrationId },
    } : {}),
  };
}

async function registerGitHub(
  store: BrokerStore,
  organizationId = DEFAULT_ORGANIZATION_ID,
  organizationOrProject?: string,
): Promise<ProviderRegistration> {
  const desired = await store.saveProviderRegistration({
    adapterId: "github",
    label: `${organizationId} GitHub`,
    baseUrl: "https://github.com",
    ...(organizationOrProject ? { organizationOrProject } : {}),
    enabled: true,
  }, "oidc:test:admin", organizationId);
  return desired.configuration.providerRegistrations.at(-1)!;
}

function observedError(): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "critical",
    message: "Error: settlement timed out",
    occurredAt: "2026-07-21T20:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
  };
}

async function activeTestAgent(store: BrokerStore, agentType: "developer" | "monitor" = "developer", organizationId = DEFAULT_ORGANIZATION_ID): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId,
    agentType,
    actor: "portal:Admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Developer station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: agentType === "developer"
      ? [
          { id: "developer.status", version: 1 },
          { id: "engine.t3", version: 1 },
          { id: "engine.codex", version: 1 },
          { id: "provider.github", version: 1 },
          { id: "tracker.github", version: 1 },
        ]
      : [
          { id: "monitor.source.flat-file", version: 1 },
        ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(organizationId, agent.id, "active", "portal:Admin"))!;
}

function signedTokenRequest(agent: AgentInventory, privateKey: KeyObject, nonce: string) {
  const timestamp = new Date().toISOString();
  return {
    agentId: agent.id,
    timestamp,
    nonce,
    signature: sign(null, Buffer.from(agentTokenProof(agent.id, timestamp, nonce)), privateKey).toString("base64url"),
  };
}

async function mintAgentToken(store: BrokerStore, agent: AgentInventory, privateKey: KeyObject) {
  return store.mintAgentAccessToken(signedTokenRequest(agent, privateKey, "another-nonce-value"));
}
