import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  fingerprintError,
  type Incident,
  type ObservedError,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { emptyData } from "./store-data.js";
import { ensureJob } from "./store-investigation-promotion.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("Azure cancellation deduplication regression", () => {
  it("collapses the 23 distinct legacy fingerprints and all 46 occurrences into one incident", async () => {
    const errors = CANCELLATIONS.map((evidence, index) =>
      observedError(evidence, index));

    expect(new Set(CANCELLATIONS.map((evidence) =>
      evidence.fingerprint)).size).toBe(23);
    expect(new Set(errors.map(fingerprintError)).size).toBe(1);

    const incidents = errors.map((error, index) => incident(error, index));
    incidents[0]!.clusterAssessment = {
      verdict: "unique",
      rationale: "The semantic classifier incorrectly treated this as distinct.",
      failOpen: false,
      classifiedAt: incidents[0]!.lastSeenAt,
    };
    const establishedPrimary = incidents[19]!;
    for (const linked of incidents.slice(20, 22)) {
      linked.duplicateOfIncidentId = establishedPrimary.id;
    }
    establishedPrimary.fingerprintAliases = incidents.slice(20, 22)
      .map((linked) => linked.fingerprint);
    establishedPrimary.variants = incidents.slice(20, 22).map((linked) => ({
      fingerprint: linked.fingerprint,
      occurrences: linked.occurrences,
      firstSeenAt: linked.firstSeenAt,
      lastSeenAt: linked.lastSeenAt,
      error: linked.error,
    }));

    const data = emptyData();
    data.incidents = incidents;
    const childJobs = incidents
      .filter((candidate) => candidate.id !== establishedPrimary.id)
      .map((candidate) => ensureJob(data, candidate, "recurrence"));
    const directory = await mkdtemp(join(tmpdir(), "faultline-sample-dedup-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    await writeFile(path, JSON.stringify(data), "utf8");

    const store = new BrokerStore(path);
    await store.initialize();
    const result = await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 100,
      sort: "newest",
    });

    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: establishedPrimary.id,
      aggregateOccurrences: 46,
      linkedDuplicateCount: 22,
      clusterAssessment: {
        failOpen: false,
        verdict: "unique",
      },
    });
    expect(result.items[0]).not.toHaveProperty("linkedDuplicates");
    expect(result.items[0]?.fingerprintAliases).toHaveLength(22);
    expect(result.items[0]?.variants).toHaveLength(22);
    expect(result.items[0]?.variants?.reduce((sum, variant) =>
      sum + variant.occurrences, 0)).toBe(44);
    const firstPage = await store.listIncidentLinkedDuplicates(
      DEFAULT_ORGANIZATION_ID,
      establishedPrimary.id,
      1,
      10,
    );
    expect(firstPage).toMatchObject({ page: 1, pageSize: 10, total: 22 });
    expect(firstPage?.items).toHaveLength(10);
    expect(firstPage?.items.find((candidate) =>
      candidate.id === incidents[0]!.id)?.clusterAssessment).toMatchObject({
      verdict: "likely-duplicate",
      failOpen: false,
    });
    const finalPage = await store.listIncidentLinkedDuplicates(
      DEFAULT_ORGANIZATION_ID,
      establishedPrimary.id,
      3,
      10,
    );
    expect(finalPage?.items).toHaveLength(2);
    expect((await Promise.all(childJobs.map((job) => store.getJob(job.id))))
      .every((job) => job?.state === "duplicate"
        && !job.engineSessionId
        && !job.t3ThreadId)).toBe(true);

    const repeated = new BrokerStore(path);
    await repeated.initialize();
    const afterRestart = await repeated.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 100,
      sort: "newest",
    });
    expect(afterRestart.items[0]?.linkedDuplicateCount).toBe(22);
    expect(afterRestart.items[0]).not.toHaveProperty("linkedDuplicates");
    expect(afterRestart.items[0]?.aggregateOccurrences).toBe(46);
  });

  it("preserves an operator separation even when the canonical fingerprints match", async () => {
    const errors = CANCELLATIONS.slice(0, 2).map((evidence, index) =>
      observedError(evidence, index));
    const incidents = errors.map((error, index) => incident(error, index));
    incidents[1]!.corrections = [{
      id: "correction_separate",
      kind: "separate",
      actor: "user:test",
      at: incidents[1]!.lastSeenAt,
      otherIncidentId: incidents[0]!.id,
    }];
    const data = emptyData();
    data.incidents = incidents;
    const directory = await mkdtemp(join(tmpdir(), "faultline-sample-separate-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    await writeFile(path, JSON.stringify(data), "utf8");

    const store = new BrokerStore(path);
    await store.initialize();
    expect((await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 100,
      sort: "newest",
    })).total).toBe(2);
  });
});

type SeverityPlacement = "prefix" | "after-id" | "suffix" | "none";

interface CancellationEvidence {
  fingerprint: string;
  eventId: string;
  invocationId: string;
  exceptionIds: [string, string, string];
  severity: SeverityPlacement;
}

const placements = ["prefix", "after-id", "suffix", "none"] as const;
const CANCELLATIONS: CancellationEvidence[] = Array.from({ length: 23 }, (_, index) => ({
  fingerprint: (index + 1).toString(16).padStart(16, "0"),
  eventId: (index + 1).toString(16).padStart(32, "0"),
  invocationId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  exceptionIds: [String(100000 + index), String(200000 + index), String(300000 + index)],
  severity: placements[index % placements.length]!,
}));

function observedError(
  evidenceRecord: CancellationEvidence,
  index: number,
): ObservedError {
  const occurredAt = new Date(Date.UTC(2026, 7, 7, 23, index * 3))
    .toISOString();
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "app-insights",
    service: "sample-pub-api",
    environment: "production",
    severity: "error",
    message: "Exception while executing function: Functions.getSettings",
    stack: azureCancellationStack(evidenceRecord),
    occurredAt,
    repository: { slug: "acme/sample-api" },
    attributes: {
      azureEventId: evidenceRecord.eventId,
      azureTable: "PrimaryResult",
      sourceId: "src_example",
    },
  };
}

function azureCancellationStack(evidenceRecord: CancellationEvidence): string {
  const [invocationExceptionId, cancellationExceptionId, taskExceptionId]
    = evidenceRecord.exceptionIds;
  return JSON.stringify([
    exceptionRecord(evidenceRecord.severity, {
      outerId: "0",
      message: "Exception while executing function: Functions.getSettings",
      type: "Microsoft.Azure.WebJobs.Host.FunctionInvocationException",
      id: invocationExceptionId,
      parsedStack: [
        frame("System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw", 0),
        frame("Microsoft.Azure.WebJobs.Host.Executors.FunctionExecutor+<TryExecuteAsync>d__19.MoveNext", 113),
      ],
    }),
    exceptionRecord(evidenceRecord.severity, {
      outerId: invocationExceptionId,
      message: `The invocation request with Id '${evidenceRecord.invocationId}' was canceled.`,
      type: "Microsoft.Azure.WebJobs.Host.FunctionInvocationCanceledException",
      id: cancellationExceptionId,
      parsedStack: [
        frame("Microsoft.Azure.WebJobs.Script.Description.WorkerFunctionInvoker+<InvokeCore>d__9.MoveNext", 108),
        frame("Microsoft.Azure.WebJobs.Host.Executors.FunctionExecutor+<ExecuteWithLoggingAsync>d__27.MoveNext", 315),
      ],
    }),
    exceptionRecord(evidenceRecord.severity, {
      outerId: cancellationExceptionId,
      message: "A task was canceled.",
      type: "System.Threading.Tasks.TaskCanceledException",
      id: taskExceptionId,
      parsedStack: [
        frame("System.Runtime.CompilerServices.TaskAwaiter.ThrowForNonSuccess", 0),
        frame("Microsoft.Azure.WebJobs.Script.Description.WorkerFunctionInvoker+<InvokeCore>d__9.MoveNext", 103),
      ],
    }),
  ]);
}

function exceptionRecord(
  placement: SeverityPlacement,
  record: Record<string, unknown>,
): Record<string, unknown> {
  if (placement === "prefix") return { severityLevel: "Error", ...record };
  if (placement === "after-id") {
    const { parsedStack, ...beforeStack } = record;
    return { ...beforeStack, severityLevel: "Error", parsedStack };
  }
  if (placement === "suffix") return { ...record, severityLevel: "Error" };
  return record;
}

function frame(method: string, line: number): Record<string, unknown> {
  return {
    assembly: "Microsoft.Azure.WebJobs.Host, Version=3.0.46.0",
    method,
    level: 0,
    line,
    fileName: "/_/src/Microsoft.Azure.WebJobs.Host/Executors/FunctionExecutor.cs",
  };
}

function incident(error: ObservedError, index: number): Incident {
  const lastSeenAt = new Date(Date.parse(error.occurredAt) + 1).toISOString();
  return {
    id: `inc_sample_${index}`,
    organizationId: error.organizationId,
    correlationId: `cor_sample_${index}`,
    traceId: `trace_sample_${index}`,
    fingerprint: CANCELLATIONS[index]!.fingerprint,
    state: "open",
    status: "known",
    severity: "error",
    title: error.message,
    error,
    occurrences: 2,
    firstSeenAt: error.occurredAt,
    lastSeenAt,
    timeline: [],
    recurrence: {
      durationMinutes: 24 * 60,
      startedAt: error.occurredAt,
      lastOccurrenceAt: lastSeenAt,
      occurrences: 2,
      qualifiedAt: lastSeenAt,
      recentOccurrences: [error.occurredAt, lastSeenAt],
    },
    clusterAssessment: {
      verdict: "unique",
      rationale: "Engine codex does not support duplicate classification.",
      failOpen: true,
      classifiedAt: lastSeenAt,
    },
  };
}
