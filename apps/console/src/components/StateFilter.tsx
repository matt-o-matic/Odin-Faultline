import { SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { Popover } from "./overlays.js";

export function StateFilter({
  label,
  values,
  selected,
  onChange,
  defaultSelected = [],
  defaultLabel = "All states",
  selectionNoun = "states",
}: {
  label: string;
  values: readonly string[];
  selected: string[];
  onChange(selected: string[]): void;
  defaultSelected?: readonly string[];
  defaultLabel?: string;
  selectionNoun?: string;
}) {
  const [open, setOpen] = useState(false);
  const selection = new Set(selected.length ? selected : defaultSelected);
  const isDefaultSelection = selected.length === 0
    || (selected.length === defaultSelected.length
      && defaultSelected.every((value) => selection.has(value)));
  const triggerLabel = isDefaultSelection
    ? defaultLabel
    : selected.length === 1
      ? humanize(selected[0]!)
      : `${selected.length} ${selectionNoun}`;
  const toggle = (value: string, checked: boolean) => {
    const next = new Set(selected.length ? selected : defaultSelected);
    if (checked) next.add(value);
    else next.delete(value);
    onChange([...next]);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      label={label}
      className="state-filter-popover"
      alignment="start"
      trigger={(
        <button
          className="button secondary state-filter-trigger"
          aria-label={`${label}: ${triggerLabel}`}
        >
          <SlidersHorizontal size={15} aria-hidden="true" />
          <span>{triggerLabel}</span>
        </button>
      )}
    >
      <div className="state-filter-heading">
        <strong>{label}</strong>
        <small>Select any combination</small>
      </div>
      <div className="state-filter-options">
        {values.map((value) => (
          <label key={value}>
            <input
              type="checkbox"
              checked={selection.has(value)}
              onChange={(event) => toggle(value, event.target.checked)}
            />
            <span>{humanize(value)}</span>
          </label>
        ))}
      </div>
      <button
        className="text-button"
        disabled={isDefaultSelection}
        onClick={() => onChange([])}
      >
        {defaultLabel}
      </button>
    </Popover>
  );
}

function humanize(value: string): string {
  return value.replaceAll("-", " ").replace(/\b\w/g, (letter) =>
    letter.toUpperCase());
}
