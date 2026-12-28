// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { describeRoutes, ModelEffortFilter } from "./ModelEffortFilter.js";
import { routeKey } from "./report-data.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
afterEach(() => { document.body.innerHTML = ""; });

const routes = [{ model: "opus", efforts: ["high", "xhigh"] }, { model: "sol", efforts: ["low", ""] }];

it("summarizes whole models by name and partial models with their efforts", () => {
  expect(describeRoutes(routes, undefined)).toBe("All");
  expect(describeRoutes(routes, [])).toBe("None");
  expect(describeRoutes(routes, [routeKey("opus", "high"), routeKey("opus", "xhigh"), routeKey("sol", null)])).toBe("opus, sol (Unknown)");
});

it("toggles single efforts and whole models from one dropdown", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); const onChange = vi.fn();
  const render = (selected: string[] | undefined) => act(async () => root.render(<ModelEffortFilter routes={routes} selected={selected} onChange={onChange} />));
  const button = (label: string) => [...document.querySelectorAll("button")].find((element) => element.textContent?.includes(label))!;
  await render(undefined);
  await act(async () => host.querySelector("button")!.click());
  await act(async () => button("XHigh").click());
  expect(onChange).toHaveBeenLastCalledWith([routeKey("opus", "high"), routeKey("sol", "low"), routeKey("sol", null)]);

  await render([routeKey("opus", "high")]);
  const opus = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[0]!;
  expect(opus.indeterminate).toBe(true);
  await act(async () => opus.click());
  expect(onChange).toHaveBeenLastCalledWith([routeKey("opus", "high"), routeKey("opus", "xhigh")]);
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.click());
  expect(onChange).toHaveBeenLastCalledWith([routeKey("opus", "high"), routeKey("sol", "low"), routeKey("sol", null)]);

  await act(async () => button("Select all").click());
  expect(onChange).toHaveBeenLastCalledWith(undefined);
  await act(async () => button("Clear").click());
  expect(onChange).toHaveBeenLastCalledWith([]);
  await act(async () => root.unmount());
});
