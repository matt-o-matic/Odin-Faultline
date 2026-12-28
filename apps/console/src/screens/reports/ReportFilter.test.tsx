// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ReportFilter } from "./ReportFilter.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../components/Dialog.js", () => ({ Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div role="dialog">{children}</div> : null }));
afterEach(() => { document.body.innerHTML = ""; });

it("keeps a stale explicit selection empty instead of silently switching to all new values", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); const onChange = vi.fn();
  await act(async () => root.render(<ReportFilter label="Repository" options={[{ value: "new", label: "New repository" }]} selected={["old"]} onChange={onChange} />));
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Apply selection")!.click());
  expect(onChange).toHaveBeenCalledWith(["old"]);
  await act(async () => root.unmount());
});

it("only applies draft changes on Apply, with zero selections remaining an explicit empty array", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); const onChange = vi.fn();
  await act(async () => root.render(<ReportFilter label="Model" options={[{ value: "a", label: "Model A" }, { value: "b", label: "Model B" }]} selected={undefined} onChange={onChange} />));
  const click = async (label: string) => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
  await act(async () => host.querySelector("button")!.click());
  await click("Clear selection"); await click("Cancel"); expect(onChange).not.toHaveBeenCalled();
  await act(async () => host.querySelector("button")!.click());
  expect([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every((input) => input.checked)).toBe(true);
  await click("Clear selection"); await click("Apply selection"); expect(onChange).toHaveBeenCalledWith([]);
  await act(async () => root.unmount());
});
