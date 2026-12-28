// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncidentListItem } from "@faultline/contracts";
import { IncidentListPanel } from "./IncidentListPanel.js";

const noop = () => {};
const containers: HTMLDivElement[] = [];

afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});

function item(overrides: Partial<IncidentListItem>): IncidentListItem {
  return {
    id: "inc_row",
    organizationId: "org_default",
    correlationId: "cor_row",
    traceId: "trace_row",
    fingerprint: "fp_row_1234",
    state: "active",
    status: "investigating",
    severity: "critical",
    title: "NullReferenceException in CheckoutService.submit",
    error: {
      organizationId: "org_default",
      source: "flat-file",
      service: "checkout-api",
      environment: "production",
      severity: "critical",
      message: "Object reference not set",
      occurredAt: "2026-08-01T12:00:00.000Z",
      repository: { slug: "acme/payments" },
      attributes: {},
    },
    occurrences: 12,
    firstSeenAt: "2026-08-01T11:00:00.000Z",
    lastSeenAt: "2026-08-01T12:00:00.000Z",
    timeline: [],
    ...overrides,
  } as IncidentListItem;
}

describe("incident list cost", () => {
  it("gives each incident a Cost column with its runs' estimated API cost", () => {
    const html = renderToStaticMarkup(
      <IncidentListPanel
        items={[
          item({ estimatedCostUsd: 5.9412 }),
          item({ id: "inc_cheap", fingerprint: "fp_cheap_123", estimatedCostUsd: 0.004 }),
          item({ id: "inc_big", fingerprint: "fp_big_12345", estimatedCostUsd: 1234.5 }),
          item({ id: "inc_new", fingerprint: "fp_new_12345" }),
        ]}
        loadLinkedDuplicates={async () => ({ items: [], page: 1, pageSize: 20, total: 0 })}
        onOpen={noop}
        revisionToken={0}
        selectedIds={new Set()}
        onSelect={noop}
      />,
    );
    const costCells = [...html.matchAll(/<span class="cost-cell ?([a-z ]*?) ?incident-cost-cell"[^>]*>(.*?)<\/span>/g)]
      .map((match) => match[2]);
    expect(costCells).toEqual(["$5.94", "&lt;$0.01", "$1,235", "—"]);
  });
});

describe("incident list collapse", () => {
  it("loads combined children only when expanded and keeps their label distinct from duplicates", async () => {
    const child = item({ id: "inc_child", title: "Follow-up email" });
    const loadCombined = vi.fn(async () => ({ items: [child], page: 1, pageSize: 25, total: 1 }));
    const loadDuplicates = vi.fn(async () => ({ items: [], page: 1, pageSize: 25, total: 0 }));
    const onOpen = vi.fn();
    const container = document.createElement("div");
    containers.push(container);
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<IncidentListPanel
        items={[item({ combinedIncidentCount: 1 })]} loadLinkedDuplicates={loadDuplicates}
        loadCombinedChildren={loadCombined} onOpen={onOpen} revisionToken={1}
        selectedIds={new Set()} onSelect={noop} />));
      expect(loadCombined).not.toHaveBeenCalled();
      expect(container.querySelector("summary")?.textContent).toBe("1 combined incident");
      await act(async () => {
        const details = container.querySelector("details")!;
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      expect(loadCombined).toHaveBeenCalledExactlyOnceWith("inc_row", 1);
      expect(loadDuplicates).not.toHaveBeenCalled();
      expect(container.textContent).toContain("covered by this investigation");
      await act(async () => container.querySelector<HTMLButtonElement>(".linked-duplicate-row")!.click());
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(child);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(["investigating", "verifying", "resolved"])("keeps the PR link while the incident is %s without an attention label", status => {
    const html = renderToStaticMarkup(<IncidentListPanel
      items={[item({ status: status as IncidentListItem["status"], pullRequestUrl: "https://github.com/acme/api/pull/8", attention: [] })]}
      loadLinkedDuplicates={async () => ({ items: [], page: 1, pageSize: 25, total: 0 })}
      onOpen={noop} revisionToken={1} selectedIds={new Set()} onSelect={noop} />);
    expect(html).toContain('href="https://github.com/acme/api/pull/8"');
    expect(html).toContain("#8");
  });
  it("opens the awaiting-merge PR independently of the incident and keeps missing URLs as text", async () => {
    const onOpen = vi.fn();
    const pullRequestUrl = "https://github.com/acme/payments/pull/8";
    const attention: IncidentListItem["attention"] = [{ reason: "pull-request", label: "PR awaiting merge", priority: 2 }];
    const incident = item({ pullRequestUrl, attention });
    const container = document.createElement("div");
    containers.push(container);
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<IncidentListPanel
      items={[incident, item({ id: "inc_missing_url", attention })]}
      loadLinkedDuplicates={async () => ({ items: [], page: 1, pageSize: 25, total: 0 })}
      onOpen={onOpen} revisionToken={1} selectedIds={new Set()} onSelect={noop}
    />));
    const link = container.querySelector("a")!;
    expect(link.href).toBe(pullRequestUrl);
    expect(link.textContent?.trim()).toBe("PR #8");
    expect(link.querySelector("svg")).not.toBeNull();
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noreferrer");
    expect(link.closest("button")).toBeNull();
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => link.click());
    expect(onOpen).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>(".incident-open-button")!.click());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(incident);
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(container.textContent).not.toContain("awaiting merge");
    expect(container.querySelectorAll("small.incident-attention-reason")[1]?.textContent).toBe("PR opened");
    await act(async () => root.unmount());
  });

  it("loads a bounded duplicate page only when the group opens", async () => {
    const duplicate = item({
      id: "inc_child",
      fingerprint: "fp_child_5678",
      title: "TypeError: cart is null during checkout submission",
      occurrences: 7,
      duplicateOfIncidentId: "inc_row",
    });
    const loadLinkedDuplicates = vi.fn(async () => ({
      items: [duplicate],
      page: 1,
      pageSize: 25,
      total: 1,
    }));
    const container = document.createElement("div");
    containers.push(container);
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <IncidentListPanel
          items={[item({ linkedDuplicateCount: 1 })]}
          loadLinkedDuplicates={loadLinkedDuplicates}
          onOpen={noop}
          revisionToken={1}
          selectedIds={new Set()}
          onSelect={noop}
        />,
      );
    });
    expect(loadLinkedDuplicates).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("collapsed under this incident");

    const details = container.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle", { bubbles: true }));
      await Promise.resolve();
    });

    expect(loadLinkedDuplicates).toHaveBeenCalledWith("inc_row", 1);
    expect(container.textContent).toContain("collapsed under this incident");
    await act(async () => root.unmount());
  });

  it("keeps pagination focus while loading the next duplicate page", async () => {
    const firstDuplicate = item({
      id: "inc_child_one",
      fingerprint: "fp_child_one",
      title: "First linked duplicate",
      duplicateOfIncidentId: "inc_row",
    });
    const secondDuplicate = item({
      id: "inc_child_two",
      fingerprint: "fp_child_two",
      title: "Second linked duplicate",
      duplicateOfIncidentId: "inc_row",
    });
    let resolveNextPage!: (value: {
      items: IncidentListItem[];
      page: number;
      pageSize: number;
      total: number;
    }) => void;
    const nextPage = new Promise<{
      items: IncidentListItem[];
      page: number;
      pageSize: number;
      total: number;
    }>((resolve) => { resolveNextPage = resolve; });
    const loadLinkedDuplicates = vi.fn(async (_incidentId: string, page: number) =>
      page === 1
        ? { items: [firstDuplicate], page: 1, pageSize: 25, total: 26 }
        : nextPage);
    const container = document.createElement("div");
    containers.push(container);
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <IncidentListPanel
          items={[item({ linkedDuplicateCount: 26 })]}
          loadLinkedDuplicates={loadLinkedDuplicates}
          onOpen={noop}
          revisionToken={1}
          selectedIds={new Set()}
          onSelect={noop}
        />,
      );
    });
    const details = container.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle", { bubbles: true }));
      await Promise.resolve();
    });
    const nextButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Next linked duplicates"]',
    )!;
    nextButton.focus();

    await act(async () => {
      nextButton.click();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(nextButton);
    expect(nextButton.getAttribute("aria-disabled")).toBe("true");
    expect(details.getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).toContain(firstDuplicate.title);

    await act(async () => {
      resolveNextPage({
        items: [secondDuplicate],
        page: 2,
        pageSize: 25,
        total: 26,
      });
      await nextPage;
    });
    expect(document.activeElement).toBe(nextButton);
    expect(container.textContent).toContain(secondDuplicate.title);
    expect(container.textContent).toContain("2 / 2");
    await act(async () => root.unmount());
  });

  it("reloads an open group and clamps its page after a list revision", async () => {
    let total = 51;
    const loadLinkedDuplicates = vi.fn(async (_incidentId: string, page: number) => ({
      items: page <= Math.ceil(total / 25)
        ? [item({
            id: `inc_child_${total}_${page}`,
            fingerprint: `fp_child_${total}_${page}`,
            title: `Duplicate page ${page} of ${total}`,
            duplicateOfIncidentId: "inc_row",
          })]
        : [],
      page,
      pageSize: 25,
      total,
    }));
    const container = document.createElement("div");
    containers.push(container);
    document.body.append(container);
    const root = createRoot(container);
    const render = (revisionToken: number) => root.render(
      <IncidentListPanel
        items={[item({ linkedDuplicateCount: total })]}
        loadLinkedDuplicates={loadLinkedDuplicates}
        onOpen={noop}
        revisionToken={revisionToken}
        selectedIds={new Set()}
        onSelect={noop}
      />,
    );

    await act(async () => { render(1); });
    const details = container.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle", { bubbles: true }));
      await Promise.resolve();
    });
    for (let page = 2; page <= 3; page += 1) {
      const nextButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Next linked duplicates"]',
      )!;
      await act(async () => {
        nextButton.click();
        await Promise.resolve();
      });
    }
    expect(container.textContent).toContain("Duplicate page 3 of 51");

    total = 10;
    await act(async () => {
      render(2);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadLinkedDuplicates.mock.calls.slice(-2)).toEqual([
      ["inc_row", 3],
      ["inc_row", 1],
    ]);
    expect(container.textContent).toContain("Duplicate page 1 of 10");
    expect(container.textContent).not.toContain("Duplicate page 3 of 51");
    await act(async () => root.unmount());
  });

  it("retries the failed duplicate page instead of the displayed page", async () => {
    let pageTwoAttempts = 0;
    const loadLinkedDuplicates = vi.fn(async (_incidentId: string, page: number) => {
      if (page === 2 && pageTwoAttempts++ === 0) {
        throw new Error("Page 2 failed");
      }
      return {
        items: [item({
          id: `inc_child_page_${page}`,
          fingerprint: `fp_child_page_${page}`,
          title: `Duplicate page ${page}`,
          duplicateOfIncidentId: "inc_row",
        })],
        page,
        pageSize: 25,
        total: 26,
      };
    });
    const container = document.createElement("div");
    containers.push(container);
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <IncidentListPanel
          items={[item({ linkedDuplicateCount: 26 })]}
          loadLinkedDuplicates={loadLinkedDuplicates}
          onOpen={noop}
          revisionToken={1}
          selectedIds={new Set()}
          onSelect={noop}
        />,
      );
    });
    const details = container.querySelector("details")!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Next linked duplicates"]',
      )!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Page 2 failed");

    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Try again")!.click();
      await Promise.resolve();
    });

    expect(loadLinkedDuplicates.mock.calls).toEqual([
      ["inc_row", 1],
      ["inc_row", 2],
      ["inc_row", 2],
    ]);
    expect(container.textContent).toContain("Duplicate page 2");
    await act(async () => root.unmount());
  });
});


it("shows icon-only PR status and toggles the owning run without opening the incident", async () => {
  const onOpen = vi.fn();
  const onPrBabysitting = vi.fn(async () => {});
  const incident = item({ pullRequestUrl: "https://github.com/acme/payments/pull/8", prBabysitting: {
    jobId: "job_pr", enabled: true, pending: false, canEnable: true,
  } });
  const container = document.createElement("div");
  containers.push(container); document.body.append(container);
  const root = createRoot(container);
  const render = async () => act(async () => root.render(<IncidentListPanel items={[incident]}
    loadLinkedDuplicates={async () => ({ items: [], page: 1, pageSize: 25, total: 0 })}
    onOpen={onOpen} revisionToken={1} selectedIds={new Set()} onSelect={noop} onPrBabysitting={onPrBabysitting} />));
  await render();
  const toggle = container.querySelector<HTMLButtonElement>('[aria-label="PR babysitting: on"]')!;
  expect(toggle.textContent).toBe("");
  await act(async () => toggle.click());
  expect(onPrBabysitting).toHaveBeenCalledExactlyOnceWith("job_pr", false);
  expect(onOpen).not.toHaveBeenCalled();
  incident.prBabysitting!.enabled = false;
  incident.prBabysitting!.clean = { updatedAt: "2026-09-25T12:00:00Z", headSha: "a".repeat(40), message: "Review clear." };
  await render();
  expect(container.querySelector('[aria-label="Reviews clear"]')?.textContent).toBe("");
  expect(container.querySelector('[aria-label="Reviews clear"]')?.getAttribute("aria-checked")).toBe("true");
  await act(async () => root.unmount());
});
