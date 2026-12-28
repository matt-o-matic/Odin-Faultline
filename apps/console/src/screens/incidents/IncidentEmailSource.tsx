import type { IncidentEmailSourceResponse } from "@faultline/contracts";
import { ExternalLink, Mail } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchIncidentEmailSource } from "../../email-evidence-api.js";
import { formatDate } from "../../components/ui.js";

/**
 * The message an email incident came from: who sent it, when, the subject,
 * and where to open it. The email itself is immutable, so this loads once
 * per incident and never polls.
 */
export function IncidentEmailSource({ incidentId }: { incidentId: string }) {
  const [source, setSource] = useState<IncidentEmailSourceResponse>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    setSource(undefined);
    setError(undefined);
    fetchIncidentEmailSource(incidentId)
      .then((value) => { if (!cancelled) setSource(value); })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "Unable to load the original email");
      });
    return () => { cancelled = true; };
  }, [incidentId]);

  return (
    <section className="detail-section incident-panel incident-email-source" aria-labelledby="incident-email-source-title">
      <div className="section-heading">
        <div>
          <h3 id="incident-email-source-title">Original email</h3>
        </div>
      </div>
      {error ? (
        <div className="callout warning" role="alert"><p>{error}</p></div>
      ) : !source ? (
        null
      ) : (
        <>
          <dl className="incident-email-source-facts">
            <div><dt>Sender</dt><dd>{source.sender || "Unknown"}</dd></div>
            <div><dt>Received</dt><dd>{source.receivedAt ? formatDate(source.receivedAt) : "Unknown"}</dd></div>
            <div><dt>Subject</dt><dd>{source.subject || "(no subject)"}</dd></div>
            {source.recipients.length > 0 && (
              <div><dt>To</dt><dd>{source.recipients.join(", ")}</dd></div>
            )}
            {source.mailbox && (
              <div><dt>Mailbox</dt><dd>{source.mailbox}</dd></div>
            )}
            <div>
              <dt>Split into</dt>
              <dd>{source.incidentCount} incident{source.incidentCount === 1 ? "" : "s"} from {source.issueCount} classified issue{source.issueCount === 1 ? "" : "s"}</dd>
            </div>
            {source.messageId && (
              <div><dt>Message-ID</dt><dd><code>{source.messageId}</code></dd></div>
            )}
          </dl>
          <div className="button-row">
            {source.links.provider && (
              <a className="button secondary" href={source.links.provider.url} target="_blank" rel="noreferrer">
                <Mail size={15} aria-hidden="true" /> {source.links.provider.label} <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
            <Link className="button secondary" to={source.links.intakeReview}>
              Open in intake review
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
