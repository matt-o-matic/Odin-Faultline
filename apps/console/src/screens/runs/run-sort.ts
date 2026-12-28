import { decodeListSort, type ListSort, type SortColumn } from "../../components/SortableHeading.js";

export type RunSortKey = "investigation" | "repository" | "state" | "station" | "cost" | "activity";

export const runColumns: SortColumn<RunSortKey>[] = [
  { label: "Investigation", key: "investigation" },
  { label: "Repository", key: "repository" },
  { label: "State", key: "state" },
  { label: "Worktree / machine", key: "station" },
  { label: "Cost", key: "cost", firstDirection: "desc" },
  { label: "Last activity", key: "activity", firstDirection: "desc" },
];

export const runSortKeys = runColumns.flatMap((column) => column.key ? [column.key] : []);

export const runSortPresets = [
  { value: "newest", label: "Newest activity" },
  { value: "priority", label: "Queue priority" },
  { value: "oldest", label: "Oldest activity" },
];

/** The heading a sort highlights; the newest and oldest presets are the Last activity column. */
export function runHeadingSort(sort: string): ListSort<RunSortKey> | undefined {
  if (sort === "newest") return { key: "activity", direction: "desc" };
  if (sort === "oldest") return { key: "activity", direction: "asc" };
  return decodeListSort(sort, runSortKeys);
}

export function isRunSort(sort: string): boolean {
  return runSortPresets.some((preset) => preset.value === sort)
    || Boolean(decodeListSort(sort, runSortKeys));
}
