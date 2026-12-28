import { withApiActivity } from "../../api-activity.js";
import type {
  ArtifactRecord,
  InvestigationJob,
  ProviderObjectReference,
} from "@faultline/contracts";
import {
  Archive,
  CircleDot,
  Download,
  ExternalLink,
  FileDiff,
  Files,
  GitBranch,
  GitPullRequest,
  Link2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { artifactContentUrl, fetchArtifacts } from "../../api.js";
import { formatDate, StateBadge } from "../../components/ui.js";

type ChangesSection = "files" | "providers" | "artifacts";

export function RunChanges({ run }: { run: InvestigationJob }) {
  const [activeSection, setActiveSection] =
    useState<ChangesSection>("files");
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(true);
  const [artifactsError, setArtifactsError] = useState<string>();

  useEffect(() => {
    let active = true;
    setArtifacts([]);
    setArtifactsLoading(true);
    setArtifactsError(undefined);
    void fetchArtifacts(run.id)
      .then((value) => {
        if (!active) return;
        setArtifacts(
          [...value].sort((left, right) =>
            right.createdAt.localeCompare(left.createdAt)),
        );
        setArtifactsLoading(false);
      })
      .catch((caught) => {
        if (!active) return;
        setArtifactsError(
          caught instanceof Error
            ? caught.message
            : "Artifacts are unavailable",
        );
        setArtifactsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [run.id]);

  const options: Array<{
    id: ChangesSection;
    label: string;
    count?: number;
    icon: typeof Files;
  }> = [
    {
      id: "files",
      label: "Files",
      count: run.manifest?.files.length ?? 0,
      icon: Files,
    },
    {
      id: "providers",
      label: "Provider links",
      count: run.providerReferences.length,
      icon: Link2,
    },
    {
      id: "artifacts",
      label: "Artifacts",
      count: artifactsLoading ? undefined : artifacts.length,
      icon: Archive,
    },
  ];

  return (
    <div className="changes-workspace">
      <nav className="changes-selector" aria-label="Change details">
        {options.map((option) => {
          const Icon = option.icon;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={activeSection === option.id}
              onClick={() => setActiveSection(option.id)}
            >
              <Icon size={17} aria-hidden="true" />
              <span>{option.label}</span>
              <small aria-label={`${option.count ?? "Loading"} items`}>
                {option.count ?? "…"}
              </small>
            </button>
          );
        })}
      </nav>
      <div className="changes-content" aria-live="polite">
        {activeSection === "files" && <><WorktreeChanges run={run} /><PatchHunks patchDigest={run.patchDigest} artifacts={artifacts} loading={artifactsLoading} error={artifactsError} /></>}
        {activeSection === "providers" && (
          <ProviderReferences references={run.providerReferences} />
        )}
        {activeSection === "artifacts" && (
          <RunArtifacts
            artifacts={artifacts}
            error={artifactsError}
            loading={artifactsLoading}
          />
        )}
      </div>
    </div>
  );
}

function PatchHunks({ artifacts, loading, error, patchDigest }: { artifacts: ArtifactRecord[]; loading: boolean; error?: string; patchDigest?: string }) {
  const candidates = artifacts.filter((artifact) => !patchDigest || artifact.sha256 === patchDigest);
  const patch = candidates.find((artifact) => artifact.category === "patch")
    ?? candidates.find((artifact) => artifact.category === "diff");
  const [text, setText] = useState<string>();
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    setText(undefined);
    setFailure(undefined);
    if (!patch) return;
    const controller = new AbortController();
    void withApiActivity(async (signal) => {
      const response = await fetch(artifactContentUrl(patch.id), { credentials: "include", signal });
      if (!response.ok) throw new Error(`Patch unavailable (${response.status})`);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Patch content unavailable");
      const decoder = new TextDecoder();
      const limit = 512 * 1024;
      let bytes = 0;
      let content = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const remaining = limit - bytes;
          content += decoder.decode(value.subarray(0, remaining), { stream: true });
          bytes += value.byteLength;
          if (bytes >= limit) {
            content += "\n[Preview truncated at 512 KiB. Open the artifact for the full patch.]";
            break;
          }
        }
        content += decoder.decode();
      } finally {
        await reader.cancel();
      }
      signal.throwIfAborted();
      setText(content || "The patch artifact is empty.");
    }, { signal: controller.signal }).catch((caught) => {
      if (!controller.signal.aborted) setFailure(caught instanceof Error ? caught.message : "Patch unavailable");
    });
    return () => controller.abort();
  }, [patch?.id]);
  return <section className="changes-panel" aria-label="Patch hunks">
    <h3>Patch hunks</h3>
    {error || failure ? <p className="form-error" role="alert">{error ?? failure}</p>
      : loading || (patch && text === undefined) ? null
      : patch ? <><a href={artifactContentUrl(patch.id)} target="_blank" rel="noreferrer">Open full patch</a><pre className="changes-diff-summary" tabIndex={0} aria-label="Patch content">{text}</pre></>
      : <p>No matching patch artifact is available. It may not have been captured or may have expired.</p>}
  </section>;
}

function WorktreeChanges({ run }: { run: InvestigationJob }) {
  const manifest = run.manifest;
  return (
    <section className="changes-panel" aria-labelledby="changes-files-heading">
      <header className="changes-panel-header">
        <div>
          <h3 id="changes-files-heading">Repository files</h3>
          <p>
            {manifest
              ? `${manifest.files.length} file${manifest.files.length === 1 ? "" : "s"} captured from the isolated worktree.`
              : "The station has not captured a worktree manifest."}
          </p>
        </div>
      </header>
      {!manifest ? (
        <ChangesEmpty
          icon={Files}
          title="No worktree result"
          detail="Repository changes will appear here after the station captures a manifest."
        />
      ) : (
        <>
          <pre className="changes-diff-summary" aria-label="Git diff summary">
            {manifest.diffSummary || "No diff summary reported."}
          </pre>
          {manifest.files.length === 0 ? (
            <ChangesEmpty
              icon={Files}
              title="No repository changes"
              detail="The investigation completed without modifying files."
            />
          ) : (
            <ul className="changes-data-list">
              {manifest.files.map((file) => (
                <li
                  className="changes-data-row"
                  key={`${file.state}:${file.path}`}
                >
                  <span className="changes-row-icon">
                    <FileDiff size={16} aria-hidden="true" />
                  </span>
                  <span className="changes-row-copy">
                    <code>{file.path}</code>
                    <small>Repository file</small>
                  </span>
                  <span className="changes-row-actions">
                    <StateBadge state={file.state} />
                  </span>
                </li>
              ))}
            </ul>
          )}
          {manifest.preexistingFiles.length > 0 && (
            <div className="callout warning">
              <p>
                The isolated worktree already contained{" "}
                {manifest.preexistingFiles.length} dirty file
                {manifest.preexistingFiles.length === 1 ? "" : "s"} when the
                publication manifest was captured.
              </p>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function ProviderReferences({
  references,
}: {
  references: ProviderObjectReference[];
}) {
  return (
    <section
      className="changes-panel"
      aria-labelledby="changes-providers-heading"
    >
      <header className="changes-panel-header">
        <div>
          <h3 id="changes-providers-heading">Provider links</h3>
          <p>
            Durable issues, branches, and change requests created or reused by
            this run.
          </p>
        </div>
      </header>
      {references.length === 0 ? (
        <ChangesEmpty
          icon={Link2}
          title="No provider links"
          detail="This run has not recorded any external provider objects."
        />
      ) : (
        <ul className="changes-data-list">
          {references.map((reference) => (
            <li
              className="changes-data-row"
              key={`${reference.adapterId}:${reference.kind}:${reference.externalId}`}
            >
              <span className="changes-row-icon">
                <ProviderIcon kind={reference.kind} />
              </span>
              <span className="changes-row-copy">
                <strong>{reference.title ?? reference.externalId}</strong>
                <small>
                  {reference.adapterId} · {reference.kind.replaceAll("-", " ")}
                </small>
              </span>
              <span className="changes-row-actions">
                <span>Recorded status: <StateBadge state={reference.status.toLowerCase()} /></span>
                <a
                  className="icon-button"
                  href={reference.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open ${reference.kind}`}
                >
                  <ExternalLink size={15} aria-hidden="true" />
                </a>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RunArtifacts({
  artifacts,
  error,
  loading,
}: {
  artifacts: ArtifactRecord[];
  error?: string;
  loading: boolean;
}) {
  return (
    <section
      className="changes-panel"
      aria-labelledby="changes-artifacts-heading"
    >
      <header className="changes-panel-header">
        <div>
          <h3 id="changes-artifacts-heading">Run artifacts</h3>
          <p>
            Detailed evidence expires on the tenant retention schedule. The
            published request remains the durable review record.
          </p>
        </div>
      </header>
      {error ? (
        <div className="callout warning"><p>{error}</p></div>
      ) : loading ? (
        <div className="changes-loading" aria-label="Loading artifacts">
          <span />
          <span />
          <span />
        </div>
      ) : artifacts.length === 0 ? (
        <ChangesEmpty
          icon={Archive}
          title="No run artifacts"
          detail="This run has not uploaded any detailed evidence."
        />
      ) : (
        <ul className="changes-data-list">
          {artifacts.map((artifact) => (
            <li className="changes-data-row" key={artifact.id}>
              <span className="changes-row-icon">
                <Archive size={16} aria-hidden="true" />
              </span>
              <span className="changes-row-copy">
                <strong>{artifact.category.replaceAll("-", " ")}</strong>
                <small>
                  {formatBytes(artifact.byteLength)} · captured{" "}
                  {formatDate(artifact.createdAt)} · expires{" "}
                  {formatDate(artifact.expiresAt)}
                </small>
              </span>
              <span className="changes-row-actions">
                <a
                  className="icon-button"
                  href={artifactContentUrl(artifact.id)}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open ${artifact.category} artifact`}
                >
                  <Download size={15} aria-hidden="true" />
                </a>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ProviderIcon({
  kind,
}: {
  kind: ProviderObjectReference["kind"];
}) {
  if (kind === "branch") {
    return <GitBranch size={16} aria-hidden="true" />;
  }
  if (kind === "pull-request" || kind === "merge-request") {
    return <GitPullRequest size={16} aria-hidden="true" />;
  }
  return <CircleDot size={16} aria-hidden="true" />;
}

function ChangesEmpty({
  detail,
  icon: Icon,
  title,
}: {
  detail: string;
  icon: typeof Files;
  title: string;
}) {
  return (
    <div className="changes-empty">
      <Icon size={20} aria-hidden="true" />
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  );
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}
