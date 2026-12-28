// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { InvestigationJob, T3SessionReference } from "@faultline/contracts";
import { fetchT3Sessions } from "../../api.js";
import { useT3Sessions } from "./use-t3-sessions.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

vi.mock("../../api.js", async (original) => ({
  ...await original<typeof import("../../api.js")>(), fetchT3Sessions: vi.fn(),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps the latest session available while loading older pages and isolates runs", async () => {
  const session = (id: string, date: string) => ({
    sessionId: id, threadId: id, startedAt: date,
  }) as T3SessionReference;
  const latest = session("latest", "2026-09-12T00:00:00Z");
  const earlier = session("earlier", "2026-09-10T00:00:00Z");
  const middle = session("middle", "2026-09-11T00:00:00Z");
  const run: InvestigationJob = {
    ...runBannerFixtureStates[0]!.detail.job, engineId: "t3",
    t3ThreadId: "latest", t3Sessions: [latest],
  };
  vi.mocked(fetchT3Sessions).mockResolvedValueOnce({ items: [earlier], nextCursor: "next" });
  let result: ReturnType<typeof useT3Sessions>;
  function Harness({ run }: { run: InvestigationJob }) {
    result = useT3Sessions(run);
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness run={run} />));
    expect(result!.sessions.map((value) => value.sessionId)).toEqual(["latest", "earlier"]);
    vi.mocked(fetchT3Sessions).mockResolvedValueOnce({ items: [middle, latest] });
    await act(async () => result!.onLoadMore());
    expect(result!.sessions.map((value) => value.sessionId)).toEqual(["latest", "middle", "earlier"]);
    expect(fetchT3Sessions).toHaveBeenLastCalledWith(run.id, "next");
    vi.mocked(fetchT3Sessions).mockResolvedValueOnce({ items: [] });
    await act(async () => root.render(<Harness run={{ ...run, id: "job_other", t3Sessions: [] }} />));
    expect(result!.sessions).toEqual([]);
    expect(result!.nextCursor).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.clearAllMocks();
  }
});
