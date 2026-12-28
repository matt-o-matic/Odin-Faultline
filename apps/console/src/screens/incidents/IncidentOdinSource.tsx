import { useEffect, useState } from "react";
import type { OdinReopening } from "@faultline/contracts";
import { request } from "../../api.js";

export function IncidentOdinSource({
  incidentId,
  reportUrl,
  reopenings = [],
}: {
  incidentId: string;
  reportUrl?: string;
  reopenings?: OdinReopening[];
}) {
  const [reports, setReports] =
    useState<Array<{ reportId: string; artifactId: string }>>();
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setReports(undefined);
    setError("");
    setPage(0);
    request<{ reports: Array<{ reportId: string; artifactId: string }> }>(
      `/api/incidents/${encodeURIComponent(incidentId)}/odin-reports`,
    )
      .then((data) => {
        if (!cancelled) setReports(data.reports);
      })
      .catch((e: unknown) => {
        if (!cancelled)
          setError(
            e instanceof Error
              ? e.message
              : "Bug report evidence could not be loaded.",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [incidentId, attempt]);
  let safeUrl: string | undefined;
  try {
    if (reportUrl && new URL(reportUrl).protocol === "https:")
      safeUrl = reportUrl;
  } catch {
    /* Invalid source URLs are omitted. */
  }
  return (
    <section className="detail-section incident-panel">
      <h3>Bug Reporter evidence</h3>
      {safeUrl && (
        <a
          className="button secondary"
          href={safeUrl}
          target="_blank"
          rel="noreferrer"
        >
          Open original report
        </a>
      )}
      <p>
        Evidence bundles contain the report’s screenshots, annotations, console
        logs, page details, and attached files as submitted. FaultLine’s
        detailed-record retention applies to these copies.
      </p>
      {reopenings.length > 0 && (
        <p>
          The reporter reopened this bug. Investigations started after a
          reopening receive its text and images ahead of the original report.
        </p>
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="button" onClick={() => setAttempt(attempt + 1)}>
            Retry
          </button>
        </p>
      )}
      {reports?.slice(page * 10, page * 10 + 10).map((report) => (
        <div key={report.artifactId}>
          <p>
            <a
              href={`/api/artifacts/${encodeURIComponent(report.artifactId)}/content`}
              download
            >
              Download evidence · {report.reportId}
            </a>
          </p>
          <OdinReportAttachments incidentId={incidentId} artifactId={report.artifactId} reportId={report.reportId} />
          {reopenings.filter((item) => item.reportId === report.reportId).reverse().map((item, index) => (
            <article key={item.id} className="odin-reopening" aria-label={`Reopened ${new Date(item.reopenedAt).toLocaleString()}`}>
              <h4>
                Reopened {new Date(item.reopenedAt).toLocaleString()}
                {item.reopenedBy ? ` · ${item.reopenedBy}` : ""}
                {index === 0 ? " · Newest, takes priority" : ""}
              </h4>
              <p className="odin-reopening-reason">{item.reason}</p>
              <p>
                <a
                  href={`/api/artifacts/${encodeURIComponent(item.artifactId)}/content`}
                  download
                >
                  Download reopening evidence
                </a>
              </p>
              {item.attachmentCount > 0 && (
                <OdinReportAttachments incidentId={incidentId} artifactId={item.artifactId} reportId={`${report.reportId} reopening`} />
              )}
            </article>
          ))}
        </div>
      ))}
      {reports && reports.length > 10 && (
        <div className="button-row">
          <button
            className="button"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </button>
          <button
            className="button"
            disabled={(page + 1) * 10 >= reports.length}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}

type OdinAttachment = { index: number; filename: string; mediaType: string; size: number };
const fileSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;

function OdinReportAttachments({ incidentId, artifactId, reportId }: { incidentId: string; artifactId: string; reportId: string }) {
  const [attachments, setAttachments] = useState<OdinAttachment[]>();
  const [failed, setFailed] = useState(false);
  const base = `/api/incidents/${encodeURIComponent(incidentId)}/odin-reports/${encodeURIComponent(artifactId)}/attachments`;
  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    request<{ attachments: OdinAttachment[] }>(base)
      .then((data) => {
        if (!cancelled) setAttachments(data.attachments);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [base]);
  if (failed) return <p className="muted">Attached files could not be listed.</p>;
  if (!attachments?.length) return null;
  return (
    <ul aria-label={`Attached files · ${reportId}`}>
      {attachments.map((file) => (
        <li key={file.index}>
          <a href={`${base}/${file.index}`} download={file.filename}>
            {file.filename}
          </a>{" "}
          <span className="muted">· {fileSize(file.size)}</span>
        </li>
      ))}
    </ul>
  );
}
