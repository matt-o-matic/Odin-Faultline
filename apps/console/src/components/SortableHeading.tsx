import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import "../sortable-heading.css";

export type SortDirection = "asc" | "desc";

export interface ListSort<K extends string = string> {
  key: K;
  direction: SortDirection;
}

export interface SortColumn<K extends string = string> {
  label: string;
  /** Columns without a key are shown but not sortable. */
  key?: K;
  /** The direction of the first click: text reads A–Z, dates and counts newest or largest first. */
  firstDirection?: SortDirection;
}

export function nextListSort<K extends string>(
  current: ListSort<K> | undefined,
  column: SortColumn<K> & { key: K },
): ListSort<K> {
  return current?.key === column.key
    ? { key: column.key, direction: current.direction === "asc" ? "desc" : "asc" }
    : { key: column.key, direction: column.firstDirection ?? "asc" };
}

/** Encodes a column sort as "key:direction" for list state, storage, and select values. */
export function encodeListSort(sort: ListSort): string {
  return `${sort.key}:${sort.direction}`;
}

export function decodeListSort<K extends string>(
  value: string,
  keys: readonly K[],
): ListSort<K> | undefined {
  const [key, direction] = value.split(":");
  return keys.includes(key as K) && (direction === "asc" || direction === "desc")
    ? { key: key as K, direction }
    : undefined;
}

/** A list's column headings; each sortable heading sorts on click and reverses on a second click. */
export function SortableHeading<K extends string>({ className, columns, sort, onSort }: {
  className: string;
  columns: readonly SortColumn<K>[];
  sort: ListSort<K> | undefined;
  onSort(next: ListSort<K>): void;
}) {
  return (
    <div className={className}>
      {columns.map((column) => {
        if (!column.key) return <span key={column.label}>{column.label}</span>;
        const active = sort?.key === column.key;
        const ascending = active && sort?.direction === "asc";
        const Icon = !active ? ArrowUpDown : ascending ? ArrowUp : ArrowDown;
        return (
          <span key={column.key}>
            <button
              type="button"
              className={`sort-heading${active ? " active" : ""}`}
              aria-label={`Sort by ${column.label}${active ? `, sorted ${ascending ? "ascending" : "descending"}` : ""}`}
              onClick={() => onSort(nextListSort(sort, { ...column, key: column.key! }))}
            >
              {column.label}
              <Icon size={13} aria-hidden="true" />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/**
 * The same column sorts as a select, for narrow screens where the heading
 * row is hidden. `presets` adds orderings that are not columns.
 */
export function SortSelect<K extends string>({ label, columns, value, onChange, presets = [], desktop = false }: {
  label: string;
  columns: readonly SortColumn<K>[];
  value: string;
  onChange(value: string): void;
  presets?: readonly { value: string; label: string }[];
  /** Keep the select on wide screens too, for lists with non-column presets. */
  desktop?: boolean;
}) {
  const options = [
    ...presets,
    ...columns.flatMap((column) => column.key
      ? (["asc", "desc"] as const).map((direction) => ({
          value: encodeListSort({ key: column.key!, direction }),
          label: `${column.label} ${direction === "asc" ? "↑" : "↓"}`,
        }))
      : []),
  ];
  return (
    <label className={`select-control sort-select${desktop ? "" : " sort-select-narrow"}`}>
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}

type SortValue = string | number | undefined | null;

/** Sorts rows in memory for lists that load every row; empty values sort last. */
export function sortRows<T, K extends string>(
  rows: readonly T[],
  sort: ListSort<K>,
  values: Record<K, (row: T) => SortValue>,
): T[] {
  const value = values[sort.key];
  const factor = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    const a = value(left);
    const b = value(right);
    const aEmpty = a === undefined || a === null || a === "";
    const bEmpty = b === undefined || b === null || b === "";
    if (aEmpty || bEmpty) return aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1;
    return factor * (typeof a === "number" && typeof b === "number"
      ? a - b
      : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" }));
  });
}
