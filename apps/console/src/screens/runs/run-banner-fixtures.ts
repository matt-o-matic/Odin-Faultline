/**
 * The run-banner fixture states: one representative RunDetail per
 * RunMode. Shared by the static visual gallery and the mode-coverage
 * DOM assertions so the two can never drift apart.
 */
import type {
  ApprovalRecord,
  Incident,
  InvestigationJob,
  RunDetail,
  RunMode,
} from "@faultline/contracts";

function job(overrides: Partial<InvestigationJob>): InvestigationJob {
  return {
    id: "job_preview",
    organizationId: "org_default",
    correlationId: "cor_preview",
    traceId: "trace_preview",
    incidentId: "inc_preview",
    state: "running-engine",
    createdAt: "2026-08-01T12:00:00.000Z",
    updatedAt: "2026-08-01T12:10:00.000Z",
    attempts: 1,
    message: "gpt-5.6-sol is investigating the null cart dereference.",
    providerReferences: [],
    duplicateCandidates: [],
    ...overrides,
  } as InvestigationJob;
}

const incident = {
  id: "inc_preview",
  organizationId: "org_default",
  fingerprint: "fp_preview",
  status: "investigating",
  severity: "critical",
  firstSeenAt: "2026-08-01T11:00:00.000Z",
  lastSeenAt: "2026-08-01T12:00:00.000Z",
  occurrences: 12,
  error: {
    service: "checkout-api",
    message: "Object reference not set to an instance of an object",
    occurredAt: "2026-08-01T12:00:00.000Z",
    repository: { slug: "acme/payments" },
  },
} as Incident;

const allow = (reason: string) => ({ allowed: true, reason });
const deny = (reason: string) => ({ allowed: false, reason });

function detail(
  mode: RunMode,
  overrides: Partial<RunDetail>,
): RunDetail {
  return {
    job: job({}),
    incident,
    stationReadiness: [],
    mode,
    control: "automatic",
    actions: {
      cancel: deny("A complete investigation cannot be cancelled."),
      retry: deny("Only blocked, cancelled, or failed investigations can be retried."),
      revalidate: deny("Revalidation is available after a verification failure."),
      cleanup: deny("Only unclaimed queued work can be removed."),
      workspaceCleanup: deny("The workspace can only be removed after the run finishes."),
      archive: deny("A running investigation cannot be archived."),
      restore: deny("This investigation is not archived."),
      delete: deny("Archive this investigation before deleting it."),
    },
    ...overrides,
  } as RunDetail;
}

const approval = {
  id: "apr_preview",
  organizationId: "org_default",
  jobId: "job_preview",
  incidentId: "inc_preview",
  repositorySlug: "acme/payments",
  type: "change-request-publication",
  status: "pending",
  requestedBy: "dev_station",
  requestedAt: "2026-08-01T12:09:00.000Z",
  summary: "Publish the verified 2-file change for the checkout null dereference.",
} as ApprovalRecord;

export const runBannerFixtureStates: Array<{ label: string; detail: RunDetail }> = [
  {
    label: "Working — automatic",
    detail: detail("working", {
      actions: {
        ...detail("working", {}).actions,
        cancel: allow("Ask the assigned station to stop this investigation safely."),
        steer: allow("Fold guidance into the running engine turn."),
      },
    }),
  },
  {
    label: "Operator hold — submit current work",
    detail: detail("decision-operator", {
      control: "operator",
      job: job({
        state: "awaiting-operator-submission",
        control: "operator",
        message: "Verification passed; automatic submission is paused while you steer this run.",
      }),
      actions: {
        ...detail("decision-operator", {}).actions,
        cancel: allow("Cancel this parked investigation."),
        submitCurrentWork: allow("Verify the workspace as it stands and continue toward publication."),
        followUp: allow("Queue a Codex follow-up on the retained task."),
      },
    }),
  },
  {
    label: "Approval needed",
    detail: detail("decision-approval", {
      job: job({
        state: "awaiting-publication-approval",
        message: "Fix verified; waiting for approval to create the pull request.",
      }),
      approval,
      actions: {
        ...detail("decision-approval", {}).actions,
        cancel: allow("Ask the assigned station to stop this investigation safely."),
        approve: allow("Authorize Faultline to open the pull request."),
        reject: allow("Reject this publication."),
      },
    }),
  },
  {
    label: "Recurrence decision (GitHub — reopen available)",
    detail: detail("decision-recurrence", {
      job: job({
        state: "awaiting-recurrence-decision",
        control: "automatic",
        message: "This failure matches closed issue #42.",
        recurrenceContext: {
          reference: {
            organizationId: "org_default",
            adapterId: "github",
            kind: "issue",
            externalId: "42",
            url: "https://github.com/acme/payments/issues/42",
            status: "closed",
            title: "Checkout totals crash on empty cart",
          },
          canReopen: true,
          detectedAt: "2026-08-01T12:00:00.000Z",
        },
      }),
      recurrence: {
        reference: {
          organizationId: "org_default",
          adapterId: "github",
          kind: "issue",
          externalId: "42",
          url: "https://github.com/acme/payments/issues/42",
          status: "closed",
          title: "Checkout totals crash on empty cart",
        },
        canReopen: true,
        detectedAt: "2026-08-01T12:00:00.000Z",
      },
      actions: {
        ...detail("decision-recurrence", {}).actions,
        recurrenceReopen: allow("Reopen the matched tracker item."),
        recurrenceCreateNew: allow("Create a new tracker issue."),
      },
    }),
  },
  {
    label: "Failed — recoverable verification",
    detail: detail("failed", {
      job: job({
        state: "failed",
        message: "npm run ci failed on the retained workspace.",
        engineSessionId: "00000000-0000-7000-8000-000000000001",
        engineSessionResumable: true,
        engineWorkspace: {
          status: "retained",
          stationId: "dev_station",
          retainedAt: "2026-08-01T12:09:00.000Z",
          baselineRevision: "a".repeat(40),
        },
        verification: {
          tier: "full-suite",
          commands: [["npm", "run", "ci"]],
          commandResults: [{
            command: ["npm", "run", "ci"],
            startedAt: "2026-08-01T12:09:00.000Z",
            completedAt: "2026-08-01T12:10:00.000Z",
            passed: false,
            stdout: "1054 tests passed.\n",
            stderr:
              "Typecheck failed in apps/console/src/screens/runs/RunWorkspace.tsx:137.\n",
            failure: "Command exited with status 2.",
          }],
          startedAt: "2026-08-01T12:09:00.000Z",
          completedAt: "2026-08-01T12:10:00.000Z",
          passed: false,
          summary: "full-suite verification failed at command 1 of 1.",
        },
      }),
      actions: {
        ...detail("failed", {}).actions,
        retry: allow("Requeue this investigation."),
        revalidate: allow("Run the trusted verification commands against the retained workspace."),
        acceptVerification: allow("Accept the retained verification evidence."),
        followUp: allow("Queue a Codex follow-up on the retained task."),
        workspaceCleanup: allow("Remove the retained isolated worktree."),
        archive: allow("Archive this finished investigation."),
      },
    }),
  },
  {
    label: "Blocked",
    detail: detail("blocked", {
      job: job({
        state: "blocked",
        message: "No enrolled developer station can reach acme/payments; the investigation stays durable.",
      }),
      actions: {
        ...detail("blocked", {}).actions,
        retry: allow("Requeue this investigation."),
        cancel: allow("Cancel this blocked investigation."),
        archive: allow("Archive this investigation."),
      },
    }),
  },
  {
    label: "Legacy duplicate review",
    detail: detail("legacy-duplicate-review", {
      job: job({
        state: "possible-duplicate",
        message: "Possible duplicate requires user review before engine work.",
        duplicateCandidates: [{
          organizationId: "org_default",
          adapterId: "github",
          kind: "issue",
          externalId: "42",
          url: "https://github.com/acme/payments/issues/42",
          status: "OPEN",
          title: "Checkout totals crash on empty cart",
        }],
      }),
      actions: {
        ...detail("legacy-duplicate-review", {}).actions,
        cancel: allow("Cancel this parked investigation."),
        resolveLegacyDuplicate: allow("Review the possible tracker matches and decide."),
      },
    }),
  },
  {
    label: "Done",
    detail: detail("done", {
      job: job({
        state: "complete",
        message: "Pull request opened and provider audit passed.",
        providerReferences: [{
          organizationId: "org_initial", adapterId: "github", kind: "pull-request",
          externalId: "8", url: "https://github.com/acme/payments/pull/8", status: "OPEN",
        }],
        engineId: "t3",
        engineSessionId: "faultline_preview_thread",
        engineSessionResumable: true,
        engineWorkspace: {
          status: "retained",
          stationId: "dev_station",
          retainedAt: "2026-08-01T12:10:00.000Z",
        },
        engineActivity: [{
          id: "eng_evt_prompt_preview",
          occurredAt: "2026-08-01T12:00:00.000Z",
          kind: "user",
          summary: "Fix the failed trusted verification.",
          threadId: "faultline_preview_thread",
        }, {
          id: "eng_evt_assistant_preview_1",
          occurredAt: "2026-08-01T12:00:05.000Z",
          kind: "assistant",
          summary: "I’ll inspect the retained dependency state first.",
          threadId: "faultline_preview_thread",
          turnId: "turn_preview",
        }, {
          id: "eng_evt_command_preview",
          occurredAt: "2026-08-01T12:00:10.000Z",
          kind: "command",
          summary: "Ran command\nnpm ci && npm test\n306 tests passed",
          threadId: "faultline_preview_thread",
          turnId: "turn_preview",
        }, {
          id: "eng_evt_assistant_preview_2",
          occurredAt: "2026-08-01T12:01:00.000Z",
          kind: "assistant",
          summary: "The clean install and exact configured test command passed.",
          threadId: "faultline_preview_thread",
          turnId: "turn_preview",
        }, {
          id: "eng_evt_turn_preview",
          occurredAt: "2026-08-01T12:01:05.000Z",
          kind: "turn",
          summary: "T3 turn completed.",
          threadId: "faultline_preview_thread",
          turnId: "turn_preview",
          turnStatus: "completed",
          durationMs: 65_000,
        }, {
          id: "eng_evt_legacy_preview",
          occurredAt: "2026-08-01T12:01:06.000Z",
          kind: "tool",
          summary: "thread.activity-appended",
          threadId: "faultline_preview_thread",
        }],
        t3Environment: {
          environmentId: "environment_preview",
          endpoint: "http://127.0.0.1:3773",
          capabilities: { repositoryIdentity: true },
          status: "available",
          observedAt: "2026-08-01T12:10:00.000Z",
        },
        t3ThreadId: "faultline_preview_thread",
      }),
      actions: {
        ...detail("done", {}).actions,
        followUp: allow("Continue the retained thread on the owning station."),
        archive: allow("Archive this finished investigation."),
      },
    }),
  },
];

export const prBabysittingFixtureStates: Array<{ label: string; detail: RunDetail }> = (
  ["watching", "repairing", "clean", "attention", "off"] as const
).map((phase) => {
  const fixture = structuredClone(runBannerFixtureStates.find(({ detail }) => detail.mode === "done")!.detail);
  const messages = {
    watching: "Checking the latest review of this PR's current commit.",
    repairing: "Addressing medium-or-higher findings in the retained thread. Switching off lets this turn finish.",
    clean: "The latest review has no medium-or-higher findings. PR babysitting stopped.",
    attention: "The owning station could not request another review. PR babysitting stopped; retry when the station is available.",
    off: "The PR is closed. PR babysitting stopped.",
  };
  fixture.job.prBabysitting = {
    enabled: phase === "watching" || phase === "repairing",
    generation: `preview_${phase}`,
    referenceUrl: fixture.job.providerReferences[0]!.url,
    phase,
    message: messages[phase],
    requestedBy: "preview_operator",
    updatedAt: "2026-09-22T12:00:00.000Z",
    nextCheckAt: "2026-09-22T12:01:00.000Z",
  };
  if (phase === "repairing") {
    fixture.mode = "working";
    fixture.job.state = "running-engine";
    fixture.actions.followUp = deny("An engine turn is running.");
  }
  if (phase === "off") fixture.job.providerReferences[0]!.status = "CLOSED";
  return { label: `PR babysitting — ${phase}`, detail: fixture };
});
