// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  decodeListSort,
  encodeListSort,
  nextListSort,
  SortableHeading,
  sortRows,
  type SortColumn,
} from "./SortableHeading.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Key = "name" | "seen";
const columns: SortColumn<Key>[] = [
  { label: "Name", key: "name" },
  { label: "Actions" },
  { label: "Last seen", key: "seen", firstDirection: "desc" },
];

describe("sortable list headings", () => {
  it("sorts a new column in its first direction and reverses on a second click", () => {
    expect(nextListSort({ key: "name", direction: "asc" }, { label: "Last seen", key: "seen", firstDirection: "desc" }))
      .toEqual({ key: "seen", direction: "desc" });
    expect(nextListSort({ key: "seen", direction: "desc" }, { label: "Last seen", key: "seen", firstDirection: "desc" }))
      .toEqual({ key: "seen", direction: "asc" });
    expect(nextListSort(undefined, { label: "Name", key: "name" })).toEqual({ key: "name", direction: "asc" });
  });

  it("round-trips a column sort and rejects unknown keys or directions", () => {
    expect(decodeListSort(encodeListSort({ key: "seen", direction: "desc" }), ["name", "seen"]))
      .toEqual({ key: "seen", direction: "desc" });
    expect(decodeListSort("newest", ["name", "seen"])).toBeUndefined();
    expect(decodeListSort("other:asc", ["name", "seen"])).toBeUndefined();
    expect(decodeListSort("name:sideways", ["name", "seen"])).toBeUndefined();
  });

  it("sorts rows numerically and by text, keeping empty values last in both directions", () => {
    const rows = [{ name: "b", count: 10 }, { name: "", count: undefined }, { name: "a10", count: 2 }, { name: "a9", count: 9 }];
    const values = { name: (row: typeof rows[number]) => row.name, count: (row: typeof rows[number]) => row.count };
    expect(sortRows(rows, { key: "name", direction: "asc" }, values).map((row) => row.name)).toEqual(["a9", "a10", "b", ""]);
    expect(sortRows(rows, { key: "name", direction: "desc" }, values).map((row) => row.name)).toEqual(["b", "a10", "a9", ""]);
    expect(sortRows(rows, { key: "count", direction: "desc" }, values).map((row) => row.count)).toEqual([10, 9, 2, undefined]);
  });

  it("renders a button per sortable heading that reports the next sort", async () => {
    const onSort = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<SortableHeading className="list-heading" columns={columns}
      sort={{ key: "seen", direction: "desc" }} onSort={onSort} />));

    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-label")))
      .toEqual(["Sort by Name", "Sort by Last seen, sorted descending"]);
    expect(container.textContent).toContain("Actions");
    await act(async () => buttons[1]!.click());
    expect(onSort).toHaveBeenLastCalledWith({ key: "seen", direction: "asc" });
    await act(async () => buttons[0]!.click());
    expect(onSort).toHaveBeenLastCalledWith({ key: "name", direction: "asc" });
    await act(async () => root.unmount());
  });
});
