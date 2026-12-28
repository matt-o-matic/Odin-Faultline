import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../../components/Dialog.js";

export function ReportFilter({ label, options, selected, onChange }: {
  label: string;
  options: Array<{ value: string; label: string }>;
  selected: string[] | undefined;
  onChange(values: string[] | undefined): void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<string[]>([]);
  const summary = selected === undefined ? "All" : selected.length === 0 ? "None" : selected.length === 1 ? options.find((option) => option.value === selected[0])?.label ?? selected[0] : `${selected.length} selected`;
  return <>
    <button className="button secondary report-filter" aria-haspopup="dialog" aria-label={`${label}: ${summary}`} onClick={() => { setDraft(selected ?? options.map((option) => option.value)); setSearch(""); setOpen(true); }}>
      <span>{label}: <strong>{summary}</strong></span><ChevronDown size={14} aria-hidden="true" />
    </button>
    <Dialog open={open} title={`Filter by ${label.toLowerCase()}`} description="Match any selected item. Filters across categories are combined." onClose={() => setOpen(false)}>
      <label className="report-search">Search {label.toLowerCase()}<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <div className="report-actions"><button className="button secondary" onClick={() => setDraft(options.map((option) => option.value))}>Select all</button><button className="button secondary" onClick={() => setDraft([])}>Clear selection</button></div>
      <div className="report-filter-options">{options.filter((option) => option.label.toLowerCase().includes(search.toLowerCase())).map((option) => <label key={option.value}><input type="checkbox" checked={draft.includes(option.value)} onChange={(event) => setDraft(event.target.checked ? [...draft, option.value] : draft.filter((value) => value !== option.value))} /><span>{option.label}</span></label>)}{!options.length && <p>No values reported.</p>}</div>
      <div className="report-actions"><button className="button secondary" onClick={() => setOpen(false)}>Cancel</button><button className="button primary" onClick={() => { onChange(draft.length === options.length && draft.length > 0 && options.every((option) => draft.includes(option.value)) ? undefined : draft); setOpen(false); }}>Apply selection</button></div>
    </Dialog>
  </>;
}
