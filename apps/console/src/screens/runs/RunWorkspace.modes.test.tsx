import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { RunDetail } from "@faultline/contracts";
import { RunWorkspace } from "./RunWorkspace.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

const noopAsync = async () => {};
const noop = () => {};

function render(detail: RunDetail): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <RunWorkspace
        detail={detail}
        loading={false}
        activeTab="overview"
        onAction={noop}
        onApprovalDecision={noop}
        onCleanup={noop}
        onDuplicateDecision={noop}
        onPriority={noopAsync}
        onSteer={noopAsync}
        onFollowUp={noopAsync}
        onRevalidate={noopAsync}
        onAcceptVerification={noopAsync}
        onSubmitCurrentWork={noopAsync}
        onWorkspaceCleanup={noop}
        onArchive={noop}
        onDelete={noop}
        onTab={noop}
        onRetryLoad={noop}
      />
    </MemoryRouter>,
  );
}

function primaryCount(html: string): number {
  return (html.match(/class="button primary"/g) ?? []).length;
}

describe("run workspace mode coverage", () => {
  // Every decision verb the banner can render, keyed by the server
  // action that authorizes it. Each fixture asserts presence exactly
  // when the action allows it and absence otherwise — including
  // same-mode denied and omitted actions.
  const VERB_COPY = [
    ["submitCurrentWork", "Submit current work"],
    ["recurrenceReopen", "Reopen and investigate"],
    ["recurrenceCreateNew", "Create new issue and investigate"],
    ["approve", ">Approve<"],
    ["reject", ">Reject<"],
    ["revalidate", "Re-run verification"],
    ["followUp", "Ask Engine to fix"],
    ["resolveLegacyDuplicate", "None match — investigate"],
  ] as const;

  it.each(runBannerFixtureStates.map(({ label, detail }) =>
    [label, detail] as const))(
    "renders %s with at most one primary action and only server-sent verbs",
    (_label, detail) => {
      const html = render(detail);
      expect(primaryCount(html)).toBeLessThanOrEqual(1);
      // The single banner is present with the mode's status chip.
      expect(html).toContain("run-banner");
      for (const [action, copy] of VERB_COPY) {
        const availability = detail.actions[action];
        // Recurrence verbs are omission-gated (the server omits what
        // does not exist); the rest are allowed-gated. The repair follow-up
        // banner verb exists only in the failed mode; everywhere else
        // follow-up remains the engine tab composer.
        // submitCurrentWork is presence-gated (a present-but-denied
        // submission renders disabled with the server's reason).
        const offered = action.startsWith("recurrence")
          || action === "submitCurrentWork"
          ? Boolean(availability)
          : action === "followUp"
            ? availability?.allowed === true && detail.mode === "failed"
            : availability?.allowed === true;
        const rendered = html.includes(
          copy === "None match — investigate"
            ? "None match — investigate"
            : copy,
        );
        expect(
          rendered,
          `${detail.mode}: ${action} ${offered ? "missing" : "leaked"} (${copy})`,
        ).toBe(offered);
      }
    },
  );

  it("labels verified post-verification recovery as pipeline resume", () => {
    const failed = runBannerFixtureStates.find(({ detail }) =>
      detail.mode === "failed")!.detail;
    const html = render({
      ...failed,
      job: {
        ...failed.job,
        verification: {
          ...failed.job.verification!,
          passed: true,
        },
      },
    });

    expect(html).toContain("Resume pipeline");
    expect(html).not.toContain("Re-run verification");
  });

  it("omits decision controls whose server action is absent, even in their home mode", () => {
    const byMode = (mode: RunDetail["mode"]) =>
      runBannerFixtureStates.find(({ detail }) => detail.mode === mode)!.detail;

    const operator = byMode("decision-operator");
    const withoutSubmit: RunDetail = {
      ...operator,
      actions: { ...operator.actions, submitCurrentWork: undefined },
    };
    expect(render(withoutSubmit)).not.toContain("Submit current work");

    const approvalMode = byMode("decision-approval");
    const withoutApproval: RunDetail = {
      ...approvalMode,
      actions: {
        ...approvalMode.actions,
        approve: undefined,
        reject: undefined,
      },
    };
    const approvalHtml = render(withoutApproval);
    expect(approvalHtml).not.toContain(">Approve<");
    expect(approvalHtml).not.toContain(">Reject<");

    const legacy = byMode("legacy-duplicate-review");
    const withoutResolution: RunDetail = {
      ...legacy,
      actions: { ...legacy.actions, resolveLegacyDuplicate: undefined },
    };
    const legacyHtml = render(withoutResolution);
    expect(legacyHtml).not.toContain("None match — investigate");
    expect(legacyHtml).not.toContain("This is it");

    // A provider that cannot reopen omits only that verb.
    const recurrence = byMode("decision-recurrence");
    const withoutReopen: RunDetail = {
      ...recurrence,
      actions: { ...recurrence.actions, recurrenceReopen: undefined },
    };
    const recurrenceHtml = render(withoutReopen);
    expect(recurrenceHtml).not.toContain("Reopen and investigate");
    expect(recurrenceHtml).toContain("Create new issue and investigate");
    expect(primaryCount(recurrenceHtml)).toBeLessThanOrEqual(1);
  });

  it("does not mirror transient engine activity into the working banner", () => {
    const working = runBannerFixtureStates.find(({ detail }) =>
      detail.mode === "working")!.detail;

    const html = render(working);
    expect(working.job.message).toBeTruthy();
    expect(html).not.toContain(working.job.message);
  });

  it("renders a present-but-denied submission as a disabled button", () => {
    const operator = runBannerFixtureStates.find(({ detail }) =>
      detail.mode === "decision-operator")!.detail;
    const denied: RunDetail = {
      ...operator,
      actions: {
        ...operator.actions,
        submitCurrentWork: {
          allowed: false,
          reason: "The owning station is offline.",
        },
      },
    };
    const html = render(denied);
    expect(html).toContain("Submit current work");
    expect(html).toMatch(/<button class="button primary" disabled=""[\s\S]{0,800}?Submit current work/);
  });
});
