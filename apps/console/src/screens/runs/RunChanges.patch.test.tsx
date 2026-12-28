// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RunChanges } from "./RunChanges.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const stubs = vi.hoisted(() => ({ fetchArtifacts: vi.fn() }));
vi.mock("../../api.js", async (original) => ({ ...await original<typeof import("../../api.js")>(), fetchArtifacts: stubs.fetchArtifacts }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); document.body.innerHTML = ""; });

it("renders patch hunks as inert text and bounds the preview", async () => {
  stubs.fetchArtifacts.mockResolvedValue([{ id: "art_patch", category: "patch", createdAt: "2026-09-09T12:00:00Z" }]);
  const patch = "diff --git a/a b/a\n@@ -1 +1 @@\n-previous\n+<img src=x onerror=alert(1)>\n" + "x".repeat(600_000);
  const fetch = vi.fn().mockResolvedValue(new Response(patch));
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<RunChanges run={runBannerFixtureStates[0]!.detail.job} />));
  expect(container.querySelector('[aria-label="Patch content"]')?.textContent).toContain("+<img src=x onerror=alert(1)>");
  expect(container.querySelector('[aria-label="Patch content"]')?.textContent).toContain("Preview truncated at 512 KiB");
  expect(container.querySelector('[aria-label="Patch content"]')?.textContent?.length).toBeLessThan(525_000);
  expect(container.querySelector("img")).toBeNull();
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining("art_patch"), expect.objectContaining({ credentials: "include" }));
  await act(async () => root.unmount());
});

it.each([403, 404])("shows unavailable patch status %s without hiding the manifest", async (status) => {
  stubs.fetchArtifacts.mockResolvedValue([{ id: "art_patch", category: "patch", createdAt: "2026-09-09T12:00:00Z" }]);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status })));
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<RunChanges run={runBannerFixtureStates[0]!.detail.job} />));
  expect(container.textContent).toContain(`Patch unavailable (${status})`);
  expect(container.textContent).toContain("Repository files");
  await act(async () => root.unmount());
});

it("does not show an older patch when its digest differs from the current run", async () => {
  stubs.fetchArtifacts.mockResolvedValue([{ id: "art_older", category: "patch", sha256: "a".repeat(64), createdAt: "2026-09-09T12:00:00Z" }]);
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const run = structuredClone(runBannerFixtureStates[0]!.detail.job);
  run.patchDigest = "b".repeat(64);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<RunChanges run={run} />));
  expect(container.textContent).toContain("No matching patch artifact is available");
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
