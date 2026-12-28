import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Popover } from "../../components/overlays.js";
import { effortLabel, effortMarker } from "./landscape-format.js";
import { routeKey } from "./report-data.js";

export interface ModelRoutes { model: string; efforts: string[] }

const effortName = (effort: string) => effort ? effortLabel(effort) : "Unknown";

/** Summarize a selection as models, with efforts in parentheses only where a model is partly selected. */
export function describeRoutes(routes: ModelRoutes[], selected: string[] | undefined): string {
  if (selected === undefined) return "All";
  const chosen = new Set(selected);
  const parts = routes.flatMap(({ model, efforts }) => {
    const picked = efforts.filter((effort) => chosen.has(routeKey(model, effort)));
    if (!picked.length) return [];
    return [picked.length === efforts.length ? model : `${model} (${picked.map(effortName).join(", ")})`];
  });
  return parts.length ? parts.join(", ") : "None";
}

/** One dropdown for model and effort: each model row carries toggles for the efforts it actually ran with. */
export function ModelEffortFilter({ routes, selected, onChange }: {
  routes: ModelRoutes[];
  selected: string[] | undefined;
  onChange(values: string[] | undefined): void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const all = routes.flatMap(({ model, efforts }) => efforts.map((effort) => routeKey(model, effort)));
  const chosen = new Set(selected ?? all);
  const commit = (next: Set<string>) => onChange(all.length > 0 && all.every((key) => next.has(key)) ? undefined : all.filter((key) => next.has(key)));
  const toggle = (keys: string[], on: boolean) => {
    const next = new Set(chosen);
    for (const key of keys) if (on) next.add(key); else next.delete(key);
    commit(next);
  };
  const summary = describeRoutes(routes, selected);
  const visible = routes.filter(({ model }) => model.toLowerCase().includes(search.trim().toLowerCase()));

  return <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setSearch(""); }} label="Filter by model and effort" alignment="start" className="route-filter-popover"
    trigger={<button className="button secondary report-filter" aria-label={`Model and effort: ${summary}`}><span>Model · effort: <strong>{summary}</strong></span><ChevronDown size={14} aria-hidden="true" /></button>}>
    <div className="route-filter">
      <div className="route-filter-head">
        {routes.length > 6 && <input type="search" aria-label="Search models" placeholder="Search models" value={search} onChange={(event) => setSearch(event.target.value)} />}
        <div className="report-actions"><button className="button secondary" onClick={() => onChange(undefined)}>Select all</button><button className="button secondary" onClick={() => onChange([])}>Clear</button></div>
      </div>
      <ul className="route-filter-list">
        {visible.map(({ model, efforts }) => {
          const keys = efforts.map((effort) => routeKey(model, effort));
          const count = keys.filter((key) => chosen.has(key)).length;
          return <li key={model}>
            <label className="route-filter-model">
              <input type="checkbox" checked={count === keys.length} ref={(element) => { if (element) element.indeterminate = count > 0 && count < keys.length; }} onChange={() => toggle(keys, count < keys.length)} />
              <span>{model}</span>
            </label>
            <div className="route-filter-efforts" role="group" aria-label={`${model} efforts`}>
              {efforts.map((effort) => {
                const key = routeKey(model, effort), on = chosen.has(key);
                return <button key={effort} type="button" className="route-effort" aria-pressed={on} onClick={() => toggle([key], !on)}>
                  <b aria-hidden="true">{effort ? effortMarker(effort).glyph : "?"}</b>{effortName(effort)}
                </button>;
              })}
            </div>
          </li>;
        })}
        {!visible.length && <li className="route-filter-empty">{routes.length ? "No models match." : "No models reported."}</li>}
      </ul>
      <div className="route-filter-foot"><span>{all.filter((key) => chosen.has(key)).length} of {all.length} model · effort combinations</span><button className="button primary" onClick={() => setOpen(false)}>Done</button></div>
    </div>
  </Popover>;
}
