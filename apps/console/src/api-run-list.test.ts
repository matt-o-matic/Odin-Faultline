// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());
it("sends worktree filters and all selected run IDs to the Hub", async () => {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ items: [], total: 0, page: 1, pageSize: 100 })));
  vi.stubGlobal("fetch", fetch);
  vi.resetModules();
  const { fetchRuns } = await import("./api.js");
  await fetchRuns({ ids: ["job_first", "job_offpage"], workspace: "retained", query: "", states: [], sort: "oldest", page: 1, pageSize: 100, archived: "include" });
  const url = new URL(String(fetch.mock.calls[0]?.[0]), "http://localhost");
  expect(url.searchParams.get("ids")).toBe("job_first,job_offpage");
  expect(url.searchParams.get("workspace")).toBe("retained");
  expect(url.searchParams.get("pageSize")).toBe("100");
});
