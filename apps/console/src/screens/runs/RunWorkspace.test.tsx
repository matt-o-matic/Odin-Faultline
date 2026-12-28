import type {
  Incident,
  InvestigationJob,
  RunDetail,
} from "@faultline/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  RunWorkspace,
  VERIFICATION_REPAIR_FOLLOW_UP,
  requestVerificationRepair,
  verificationRepairFollowUp,
  t3DestinationLabel,
} from "./RunWorkspace.js";

describe("run workspace verification recovery", () => {
  it("queues a retained-task repair before opening the Codex tab", async () => {
    const calls: string[] = [];
    const run = detail("npm run ci failed").job;
    run.verification!.commandResults = [{
      command: ["npm", "run", "ci"],
      startedAt: "2026-07-28T12:09:00.000Z",
      completedAt: "2026-07-28T12:10:00.000Z",
      passed: false,
      stdout: "1054 tests passed\n",
      stderr: "Typecheck failed in RunWorkspace.tsx:137\n",
      failure: "Command exited with status 2.",
    }];
    const followUp = vi.fn(async (message: string) => {
      calls.push(`follow-up:${message}`);
    });
    const selectTab = vi.fn((tab: string) => {
      calls.push(`tab:${tab}`);
    });

    await requestVerificationRepair(run, followUp, selectTab);

    const message = verificationRepairFollowUp(run);
    expect(followUp).toHaveBeenCalledWith(message);
    expect(message).toContain(VERIFICATION_REPAIR_FOLLOW_UP);
    expect(message).toContain('Command: ["npm","run","ci"]');
    expect(message).toContain("stdout (tail):\n1054 tests passed");
    expect(message).toContain(
      "stderr (tail):\nTypecheck failed in RunWorkspace.tsx:137",
    );
    expect(message.length).toBeLessThanOrEqual(4_000);
    expect(selectTab).toHaveBeenCalledWith("codex");
    expect(calls).toEqual([
      `follow-up:${message}`,
      "tab:codex",
    ]);
  });

  it("does not leave the failure screen when repair queueing fails", async () => {
    const failure = new Error("Retained task unavailable");
    const selectTab = vi.fn();

    await expect(requestVerificationRepair(
      detail("npm run ci failed").job,
      vi.fn().mockRejectedValue(failure),
      selectTab,
    )).rejects.toThrow(failure);

    expect(selectTab).not.toHaveBeenCalled();
  });

  it("keeps unavailable revalidation discoverable with its reason", () => {
    const reason =
      "This workspace predates retained-baseline recovery.";
    const run = detail(reason);
    run.job.verification!.commandResults = [{
      command: ["npm", "test"], startedAt: "2026-07-28T12:00:00Z", completedAt: "2026-07-28T12:01:00Z",
      passed: false, stdout: "<script>untrusted()</script>", stderr: "z".repeat(2_000) + "failure tail",
    }];
    const html = renderToStaticMarkup(
      <MemoryRouter><RunWorkspace
        detail={run}
        loading={false}
        activeTab="verification"
        onAction={vi.fn()}
        onApprovalDecision={vi.fn()}
        onCleanup={vi.fn()}
        onDuplicateDecision={vi.fn()}
        onPriority={vi.fn()}
        onSteer={vi.fn()}
        onFollowUp={vi.fn()}
        onRevalidate={vi.fn()}
        onAcceptVerification={vi.fn()}
        onSubmitCurrentWork={vi.fn()}
        onWorkspaceCleanup={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
        onTab={vi.fn()}
        onRetryLoad={vi.fn()}
      /></MemoryRouter>,
    );

    // The banner is the action surface: when recovery is unavailable it
    // shows the server's reason instead of a dead button, and the
    // verification tab repeats the same reason.
    expect(html).toContain('data-mode="failed"');
    expect(html).toContain("Verification recovery unavailable");
    expect(html).toContain("&lt;script&gt;untrusted()&lt;/script&gt;");
    expect(html).toContain("earlier output truncated");
    expect(html).toContain("failure tail");
    expect(html).not.toContain("z".repeat(2_000));
    expect(html).not.toContain("Re-run verification");
    const occurrences = html.split(reason).length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);
  });

  it("shows a completed resumed verification as passed while publication remains pending", () => {
    const run = detail("Revalidation is available after a verification failure.");
    run.mode = "decision-approval";
    run.job.state = "awaiting-publication-approval";
    run.job.verification = {
      ...run.job.verification!,
      passed: true,
      summary: "Trusted verification passed.",
    };
    run.job.pendingVerificationResume = {
      id: "revalidate_fixture",
      requestedBy: "oidc:fixture",
      requestedAt: "2026-07-28T12:08:00.000Z",
      stationId: "dev_fixture",
      mode: "run",
    };
    run.job.verificationAttempts = [{
      id: "verify_fixture",
      source: "manual-revalidation",
      status: "passed",
      stationId: "dev_fixture",
      requestedBy: "oidc:fixture",
      requestedAt: "2026-07-28T12:08:00.000Z",
      startedAt: "2026-07-28T12:09:00.000Z",
      completedAt: "2026-07-28T12:10:00.000Z",
      result: run.job.verification,
    }];
    const html = renderToStaticMarkup(
      <MemoryRouter><RunWorkspace
        detail={run}
        loading={false}
        activeTab="verification"
        onAction={vi.fn()}
        onApprovalDecision={vi.fn()}
        onCleanup={vi.fn()}
        onDuplicateDecision={vi.fn()}
        onPriority={vi.fn()}
        onSteer={vi.fn()}
        onFollowUp={vi.fn()}
        onRevalidate={vi.fn()}
        onAcceptVerification={vi.fn()}
        onSubmitCurrentWork={vi.fn()}
        onWorkspaceCleanup={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
        onTab={vi.fn()}
        onRetryLoad={vi.fn()}
      /></MemoryRouter>,
    );

    expect(html).not.toContain("Verification queued");
    expect(html).toContain("Trusted verification passed.");
  });

  it("offers explicit recurrence choices for a resolved GitHub issue", () => {
    const run = detail("Not relevant.");
    run.job.state = "possible-duplicate";
    run.mode = "legacy-duplicate-review";
    run.actions.resolveLegacyDuplicate = {
      allowed: true,
      reason: "Review the possible tracker matches and decide.",
    };
    run.job.duplicateCandidates = [{
      organizationId: run.job.organizationId,
      adapterId: "github",
      kind: "issue",
      externalId: "42",
      url: "https://github.com/acme/api/issues/42",
      status: "CLOSED",
      title: "Previously resolved failure",
    }];
    const html = renderToStaticMarkup(
      <MemoryRouter><RunWorkspace
        detail={run}
        loading={false}
        activeTab="overview"
        onAction={vi.fn()}
        onApprovalDecision={vi.fn()}
        onCleanup={vi.fn()}
        onDuplicateDecision={vi.fn()}
        onPriority={vi.fn()}
        onSteer={vi.fn()}
        onFollowUp={vi.fn()}
        onRevalidate={vi.fn()}
        onAcceptVerification={vi.fn()}
        onSubmitCurrentWork={vi.fn()}
        onWorkspaceCleanup={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
        onTab={vi.fn()}
        onRetryLoad={vi.fn()}
      /></MemoryRouter>,
    );

    expect(html).toContain("Reopen and investigate");
    expect(html).toContain("Investigate with new issue");
    expect(html).not.toContain(">This is it<");
  });

  it("does not infer Codex when a run has no engine metadata", () => {
    const run = detail("Not relevant.");
    run.job.engineId = undefined;
    run.job.t3ThreadId = undefined;
    run.job.codexThreadId = "codex_stale_thread";
    const html = renderToStaticMarkup(
      <MemoryRouter><RunWorkspace
        detail={run}
        loading={false}
        activeTab="codex"
        onAction={vi.fn()}
        onApprovalDecision={vi.fn()}
        onCleanup={vi.fn()}
        onDuplicateDecision={vi.fn()}
        onPriority={vi.fn()}
        onSteer={vi.fn()}
        onFollowUp={vi.fn()}
        onRevalidate={vi.fn()}
        onAcceptVerification={vi.fn()}
        onSubmitCurrentWork={vi.fn()}
        onWorkspaceCleanup={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
        onTab={vi.fn()}
        onRetryLoad={vi.fn()}
      /></MemoryRouter>,
    );
    expect(html).toContain("Engine task activity");
    expect(html).toContain(">Engine<");
    expect(html).not.toContain("Codex task activity");
    expect(html).not.toContain("T3 task activity");
    expect(html).toContain("pause Engine automation");
    expect(html).toContain('aria-label="This run advances automatically until you pause Engine automation."');
    expect(html).not.toContain("pause Codex automation");
    expect(html).not.toContain("T3 automation");
    expect(html).not.toContain("pause T3 automation");
  });
});

function detail(reason: string): RunDetail {
  const job = {
    id: "job_fixture",
    organizationId: "org_default",
    correlationId: "cor_fixture",
    traceId: "trace_fixture",
    incidentId: "inc_fixture",
    state: "failed",
    createdAt: "2026-07-28T12:00:00.000Z",
    updatedAt: "2026-07-28T12:10:00.000Z",
    attempts: 1,
    message: "Full-suite verification failed.",
    engineWorkspace: {
      status: "retained",
      stationId: "dev_fixture",
      retainedAt: "2026-07-28T12:09:00.000Z",
    },
    verification: {
      tier: "full-suite",
      commands: [["npm", "run", "ci"]],
      commandResults: [],
      startedAt: "2026-07-28T12:09:00.000Z",
      completedAt: "2026-07-28T12:10:00.000Z",
      passed: false,
      summary: "npm run ci failed",
    },
    providerReferences: [],
    duplicateCandidates: [],
  } satisfies InvestigationJob;
  const incident = {
    id: "inc_fixture",
    organizationId: "org_default",
    fingerprint: "fingerprint_fixture",
    status: "failed",
    severity: "warning",
    firstSeenAt: "2026-07-28T12:00:00.000Z",
    lastSeenAt: "2026-07-28T12:00:00.000Z",
    occurrences: 1,
    error: {
      service: "dialog-drive-api",
      message: "Scheduler failed",
      occurredAt: "2026-07-28T12:00:00.000Z",
      repository: { slug: "acme/notifications" },
    },
  } as Incident;
  return {
    job,
    incident,
    stationReadiness: [],
    mode: "failed",
    control: "automatic",
    actions: {
      cancel: { allowed: false, reason: "Run finished." },
      retry: { allowed: true, reason: "Restart the investigation." },
      revalidate: { allowed: false, reason },
      cleanup: { allowed: false, reason: "Run was claimed." },
      workspaceCleanup: {
        allowed: true,
        reason: "Remove the retained workspace.",
      },
      archive: { allowed: true, reason: "Archive the run." },
      restore: { allowed: false, reason: "The run is not archived." },
      delete: { allowed: false, reason: "Archive the run first." },
    },
  };
}

it("labels local T3 endpoints without implying remote reachability", () => {
  expect(t3DestinationLabel("http://127.0.0.1:3773")).toBe("Local T3 on the owning device");
  expect(t3DestinationLabel("http://[::1]:3773")).toBe("Local T3 on the owning device");
  expect(t3DestinationLabel("https://t3.example.test")).toBe("Configured T3 endpoint");
  expect(t3DestinationLabel()).toBe("Link unavailable");
});
