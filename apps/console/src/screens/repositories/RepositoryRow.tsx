import type {
  GitHubRepositorySummary,
  RepositoryPolicy,
} from "@faultline/contracts";
import {
  GitBranch,
  Globe2,
  LockKeyhole,
} from "lucide-react";
import { relativeTime, StateBadge } from "../../components/ui.js";

export function RepositoryRow({
  repository,
  policy,
  assigned,
  bindingCount,
  onSelect,
}: {
  repository: GitHubRepositorySummary;
  policy?: RepositoryPolicy;
  assigned: boolean;
  bindingCount: number;
  onSelect(): void;
}) {
  return (
    <button className="data-row repository-grid" onClick={onSelect}>
      <span className="signal-cell">
        <span className={`source-glyph ${assigned ? "online" : ""}`}>
          <GitBranch size={16} aria-hidden="true" />
        </span>
        <span>
          <strong>{repository.slug}</strong>
          <small>{repository.description || "No description"}</small>
        </span>
      </span>
      <span className="repository-access">
        {repository.isPrivate
          ? <LockKeyhole size={14} />
          : <Globe2 size={14} />}
        <span>
          {repository.isPrivate ? "Private" : "Public"}
          <small>{repository.viewerPermission.toLowerCase()}</small>
        </span>
      </span>
      <span className="association-summary">
        <StateBadge state={assigned ? "assigned" : "not assigned"} />
        <small>
          {policy || bindingCount
            ? `${bindingCount} binding${bindingCount === 1 ? "" : "s"}`
            : "Select to configure"}
        </small>
      </span>
      <time dateTime={repository.pushedAt}>
        {relativeTime(repository.pushedAt)}
      </time>
    </button>
  );
}
