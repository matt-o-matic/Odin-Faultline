// @vitest-environment jsdom
import type {
  EngineActivityEvent,
  EngineRouteEvent,
  InvestigationJob,
} from "@faultline/contracts";
import { T3SessionReferenceSchema } from "@faultline/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CodexTaskActivity } from "./CodexTaskActivity.js";

describe("Codex task activity", () => {
  const retainedRun = () => job({
    engineId: "t3",
    state: "failed",
    engineSummary: "## Summary\n\nThree files changed.\n\n## Validation\n\nTests passed.\n\nThe worktree is left uncommitted.",
    t3Sessions: [T3SessionReferenceSchema.parse({
      sessionId: "thread_fixture", threadId: "thread_fixture",
      environmentId: "environment", projectId: "project", adapterId: "t3",
      accountId: "account", modelId: "model", worktreePath: "/tmp/worktree",
      routeSelectionId: "route", status: "completed", active: true, cursor: 30,
      startedAt: "2026-07-27T12:00:00.000Z", endedAt: "2026-07-27T12:01:05.000Z",
    })],
    engineActivity: [
      event("assistant", "Checking files.", "12:00:00"),
      event("command", "npm test\npassed", "12:00:05"),
      event("assistant", "The worktree is left uncommitted.", "12:01:00"),
      { ...event("turn", "T3 turn completed.", "12:01:05"), turnStatus: "completed" },
    ],
  });

  it("restores the full stored answer for a completed T3 session with a retained last chunk", () => {
    const run = retainedRun();
    const container = document.createElement("div");
    container.innerHTML = render(run);
    expect(container.querySelector("h2")?.textContent).toBe("Summary");
    expect(container.querySelector("details.engine-turn-details")?.textContent)
      .not.toContain("Three files changed.");
    expect(container.textContent?.match(/The worktree is left uncommitted\./g)).toHaveLength(1);
    expect(run.engineActivity?.[2]?.summary).toBe("The worktree is left uncommitted.");
  });

  it.each(["running", "other-thread", "later-turn", "different-answer", "stale"])(
    "does not restore an old summary for %s activity", (scenario) => {
      const run = retainedRun();
      if (scenario === "running") run.state = "running-engine";
      if (scenario === "other-thread") run.engineSessionId = "different-thread";
      if (scenario === "later-turn") run.engineActivity![2]!.occurredAt = "2026-07-27T13:00:00.000Z";
      if (scenario === "different-answer") run.engineActivity![2]!.summary = "A new response.";
      if (scenario === "stale") run.t3Sync = {
        status: "current", stationId: "station", cursor: 30, updatedAt: run.updatedAt, verificationStale: true,
      };
      const container = document.createElement("div");
      container.innerHTML = render(run);
      expect(container.querySelector("h2")).toBeNull();
    },
  );

  it("renders GitHub-flavored Markdown in final responses without scripts or javascript: links", () => {
    const container = document.createElement("div");
    container.innerHTML = render(job({
      engineActivity: [event("assistant", [
        "## Validation",
        "",
        "| Check | Result |",
        "| :--- | ---: |",
        "| `npm test` | **1,068 passed** |",
        "",
        "- [x] Tests passed",
        "- [ ] Review ~~old~~ results",
        "  - Nested *detail*",
        "",
        "https://example.com/results",
        "",
        "> A quoted result.[^note]",
        "",
        "[^note]: Verification detail.",
        "",
        "```ts",
        "const passed = true;",
        "```",
        "",
        "[Reference][ref]",
        "",
        "[ref]: https://example.com/reference",
        "",
        "<script>alert('unsafe')</script>",
        "",
        "[Unsafe](javascript:alert%281%29)",
      ].join("\n"), "12:01:00")],
    }));

    expect(container.querySelector("h2")?.textContent).toBe("Validation");
    expect(container.querySelector("tbody td strong")?.textContent).toBe("1,068 passed");
    const footnote = container.querySelector("a[data-footnote-ref]");
    expect(footnote?.getAttribute("target")).toBeNull();
    expect(container.querySelector(footnote!.getAttribute("href")!)).not.toBeNull();
    expect(container.querySelector("pre code.language-ts")?.textContent).toContain("const passed = true;");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("collapses interim messages into turn details and leaves the final response visible", () => {
    const html = render(job({
      state: "complete",
      engineActivity: [
        event("status", "Codex is working.", "12:00:00"),
        event("assistant", "First progress update.", "12:00:05"),
        event("command", "npm test\npassed", "12:00:10"),
        event("assistant", "Final **fixed** response.", "12:01:00"),
        {
          ...event("turn", "Codex turn completed.", "12:01:05"),
          turnStatus: "completed",
          durationMs: 65_000,
        },
      ],
      engineRoutes: [handoff()],
    }));

    expect(html).toContain("Worked for 1m 5s");
    expect(html).toContain("<strong>fixed</strong>");
    expect(html.match(/Final /g)).toHaveLength(1);
    expect(html.indexOf("First progress update."))
      .toBeLessThan(html.indexOf("npm test"));
    expect(html.indexOf("npm test"))
      .toBeLessThan(html.indexOf("Final <strong>fixed</strong> response."));
    expect(html).toContain("<details>");
    expect(html).toContain("<pre>passed</pre>");
    expect(html).toContain("Handoff");
    expect(html).toContain("gpt-5.6-sol");
    expect(html).not.toContain("Engine route");
    expect(html).toContain("Send follow-up");
    const container = document.createElement("div");
    container.innerHTML = html;
    const details = container.querySelector("details.engine-turn-details");
    expect(details?.hasAttribute("open")).toBe(false);
    expect(details?.textContent).toContain("First progress update.");
    expect(details?.textContent).toContain("npm test");
    expect(details?.textContent).not.toContain("Final fixed response.");
  });

  it("hides legacy raw T3 event names instead of presenting dead chevrons", () => {
    const html = render(job({
      engineId: "t3",
      engineActivity: [
        event("tool", "thread.activity-appended", "12:00:00"),
        event("tool", "Tool updated", "12:00:01"),
        event("assistant", "Visible T3 update.", "12:00:05"),
      ],
    }));

    expect(html).not.toContain("thread.activity-appended");
    expect(html).not.toContain("Tool updated");
    expect(html).toContain("Visible T3 update.");
  });

  it("uses canonical T3 sequence when synchronized messages share timestamps", () => {
    const command = {
      ...event("command", "Run npm audit", "12:00:00"),
      sequence: 12,
    };
    const assistant = {
      ...event("assistant", "I will fix the audit.", "12:00:00"),
      sequence: 11,
    };
    const earlier = {
      ...event("assistant", "Earlier turn output.", "11:59:00"),
      sequence: 5,
    };
    const user: EngineActivityEvent = {
      ...event("user", "Fix it please.", "12:00:00"),
      sequence: 10,
      turnId: undefined,
    };
    const html = render(job({
      engineId: "t3",
      state: "running-engine",
      engineActivity: [command, assistant, earlier, user],
    }));

    expect(html.indexOf("Earlier turn output."))
      .toBeLessThan(html.indexOf("Fix it please."));
    expect(html.indexOf("Fix it please."))
      .toBeLessThan(html.indexOf("I will fix the audit."));
    expect(html.indexOf("I will fix the audit."))
      .toBeLessThan(html.indexOf("Run npm audit"));
  });

  it("groups consecutive tool calls while keeping active messages visible", () => {
    const html = render(job({
      state: "running-engine",
      engineActivity: [
        event("status", "Codex is working.", "12:00:00"),
        event("command", "Running npm test", "12:00:10"),
        event("tool", "Read test results", "12:00:11"),
        event("assistant", "The tests passed.", "12:00:12"),
        event("file", "Update documentation", "12:00:13"),
      ],
    }));

    expect(html).toContain("Running npm test");
    expect(html).not.toContain("Worked for");
    expect(html).toContain("Send steering");
    expect(html).toContain("engine-transcript");
    expect(html).toContain("engine-composer");
    const container = document.createElement("div");
    container.innerHTML = html;
    const groups = container.querySelectorAll("details.engine-tool-group");
    expect(groups).toHaveLength(2);
    expect(groups[0]?.querySelector("summary")?.textContent).toBe("2 tool calls");
    expect(groups[1]?.querySelector("summary")?.textContent).toBe("1 tool call");
    expect([...groups].every((group) => !group.hasAttribute("open"))).toBe(true);
    expect(container.querySelector(".assistant")?.closest("details")).toBeNull();
    expect(container.querySelector(".engine-turn-details")).toBeNull();
  });

  it("keeps user, steering, and warning messages outside completed turn details", () => {
    const container = document.createElement("div");
    container.innerHTML = render(job({
      engineActivity: [
        event("user", "Fix the tests.", "12:00:00"),
        event("assistant", "Checking the failure.", "12:00:01"),
        event("steer", "Keep the change small.", "12:00:02"),
        event("warning", "One check is unavailable.", "12:00:03"),
        event("assistant", "Fixed the test.", "12:00:04"),
        { ...event("turn", "Turn completed.", "12:00:05"), turnStatus: "completed" },
      ],
    }));
    for (const kind of ["user", "steer", "warning"]) {
      expect(container.querySelector(`.engine-message-event.${kind}`)?.closest("details"))
        .toBeNull();
    }
    expect(container.querySelector(".engine-turn-details")?.textContent)
      .toContain("Checking the failure.");
  });

  it.each(["failed", "interrupted", "cancelled"] as const)(
    "keeps agent messages visible when a turn is %s without a final response",
    (turnStatus) => {
      const html = render(job({
        engineActivity: [
          event("assistant", "Checking the failure.", "12:00:00"),
          event("command", "npm test", "12:00:01"),
          event("assistant", "Still investigating.", "12:00:02"),
          { ...event("turn", `Turn ${turnStatus}.`, "12:00:03"), turnStatus },
        ],
      }));
      expect(html).not.toContain('class="engine-turn-details"');
      expect(html).toContain("Checking the failure.");
      expect(html).toContain("Still investigating.");
      expect(html).toContain('class="engine-tool-group"');
    },
  );

  it("shows retained T3 synchronization and stale verification state", () => {
    const current = render(job({
      engineId: "t3",
      t3Sync: {
        status: "current",
        stationId: "agt_developer",
        updatedAt: "2026-07-27T12:01:05.000Z",
        lastSyncedAt: "2026-07-27T12:01:05.000Z",
        verificationStale: false,
        detail: "Sync is current. Earlier activity was recovered from a canonical snapshot, so historical event continuity is not guaranteed.",
      },
      t3Automation: {
        mode: "enabled",
        cursor: 42,
        gapDetected: true,
        lastSyncedAt: "2026-07-27T12:01:05.000Z",
        snapshotResetReason: "upstream-snapshot-with-replay-cursor",
      },
    }), "connected");
    expect(current).toContain("Current ·");
    expect(current).toContain("historical event continuity is not guaranteed");
    expect(current).not.toContain("Sync needs attention");

    const stale = render(job({
      engineId: "t3",
      t3Sync: {
        status: "current",
        stationId: "agt_developer",
        updatedAt: "2026-07-27T12:01:05.000Z",
        verificationStale: true,
      },
    }), "connected");
    expect(stale).toContain("Changes need verification");
  });
});

function render(
  run: InvestigationJob,
  syncConnection?: "connecting" | "connected" | "offline",
): string {
  return renderToStaticMarkup(
    <CodexTaskActivity
      run={run}
      syncConnection={syncConnection}
      onSteer={vi.fn()}
      onFollowUp={vi.fn()}
    />,
  );
}

function job(
  overrides: Partial<InvestigationJob>,
): InvestigationJob {
  return {
    id: "job_fixture",
    organizationId: "org_default",
    correlationId: "cor_fixture",
    traceId: "trace_fixture",
    incidentId: "inc_fixture",
    state: "complete",
    createdAt: "2026-07-27T12:00:00.000Z",
    updatedAt: "2026-07-27T12:01:05.000Z",
    attempts: 1,
    engineId: "codex",
    engineSessionId: "thread_fixture",
    engineSessionResumable: true,
    engineWorkspace: {
      status: "retained",
      stationId: "agt_developer",
      retainedAt: "2026-07-27T12:01:05.000Z",
    },
    providerReferences: [],
    duplicateCandidates: [],
    ...overrides,
  };
}

function event(
  kind: EngineActivityEvent["kind"],
  summary: string,
  time: string,
): EngineActivityEvent {
  return {
    id: `eng_evt_${kind}_${time.replaceAll(":", "")}`,
    occurredAt: `2026-07-27T${time}.000Z`,
    kind,
    summary,
    threadId: "thread_fixture",
    turnId: "turn_fixture",
  };
}

function handoff(): EngineRouteEvent {
  return {
    eventId: "routeevt_fixture01",
    occurredAt: "2026-07-27T11:59:59.000Z",
    runId: "job_fixture",
    engineSessionId: "thread_fixture",
    kind: "handoff",
    priorSelectionId: "route_prior001",
    handoffReason: "change-became-broad",
    worktreeState: {
      baselineRevision: "a".repeat(40),
      patchSha256: "b".repeat(64),
    },
    selection: {
      selectionId: "route_current01",
      selectedAt: "2026-07-27T11:59:59.000Z",
      taskKind: "complex-fix",
      adapterId: "codex",
      accountId: "codex:test",
      modelId: "gpt-5.6-sol",
      reasoningEffort: "xhigh",
      requirement: {
        taskKind: "complex-fix",
        requiredInputModalities: ["text"],
        requiredTools: [],
        requiredPlugins: [],
        minimumComplexity: "advanced",
        reason: "The change became broad.",
      },
      advertised: {
        inputModalities: ["text"],
        tools: ["shell", "filesystem"],
        plugins: [],
        maximumComplexity: "advanced",
        automaticTaskKinds: ["complex-fix"],
      },
      reason: "Continue on the advanced route.",
    },
  };
}
