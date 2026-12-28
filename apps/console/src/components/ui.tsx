import { AlertTriangle, ArrowLeft, ArrowRight, ServerCog } from "lucide-react";
import type { IncidentStatus, JobState } from "@faultline/contracts";
import { Tooltip } from "./overlays.js";

export function StateBadge({ state }: { state: IncidentStatus | JobState | string }) {
  return <span className={`status status-${state.replaceAll("_", "-")}`}>{humanize(state)}</span>;
}

export function HealthIndicator({
  state,
  label = "Health",
}: {
  state: string;
  label?: string;
}) {
  const detail = `${label}: ${humanize(state)}`;
  return (
    <Tooltip content={detail}>
      <span
        className={`health-indicator is-${healthTone(state)}`}
        role="img"
        tabIndex={0}
        aria-label={detail}
      />
    </Tooltip>
  );
}

export function Pagination({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage(value: number): void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <footer className="pagination">
      <span>{total ? `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total}` : "No results"}</span>
      <div>
        <Tooltip content="Previous"><button className="icon-button" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}><ArrowLeft size={16} aria-hidden="true" /></button></Tooltip>
        <span>{page} / {pages}</span>
        <Tooltip content="Next"><button className="icon-button" aria-label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)}><ArrowRight size={16} aria-hidden="true" /></button></Tooltip>
      </div>
    </footer>
  );
}

export function EmptyState({ title, detail, error, onRetry }: { title: string; detail: string; error?: boolean; onRetry?(): void }) {
  const Icon = error ? AlertTriangle : ServerCog;
  return <div className={`empty-state ${error ? "error-state" : ""}`}><Icon size={24} aria-hidden="true" /><h2>{title}</h2><p>{detail}</p>{onRetry && <button className="button secondary" onClick={onRetry}>Try again</button>}</div>;
}

export function ListSkeleton() {
  return <div className="queue-skeleton" aria-label="Loading"><span /><span /><span /><span /></div>;
}

export function humanize(value: string): string {
  if (value === "known") return "Known issue";
  if (
    value === "awaiting-publication-approval"
    || value === "awaiting-issue-approval"
  ) return "Approval Needed";
  return value.split(/[-_.]/).map((part) => part[0]?.toUpperCase() + part.slice(1)).join(" ");
}

function healthTone(state: string): "good" | "warning" | "bad" | "neutral" {
  const normalized = state.replaceAll("_", "-").toLowerCase();
  if (normalized === "healthy") return "good";
  if (["unhealthy", "offline", "failed"].includes(normalized)) return "bad";
  if (["degraded", "stale", "unknown"].includes(normalized)) return "warning";
  return "neutral";
}

export function relativeTime(value: string): string {
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1_000);
  const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  return Math.abs(hours) < 24 ? formatter.format(hours, "hour") : formatter.format(Math.round(hours / 24), "day");
}

export function formatDate(value: string | undefined): string {
  if (!value) return "Not yet";
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}
