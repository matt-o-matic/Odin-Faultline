import type { Incident, InvestigationJob, JevAssessment } from "@faultline/contracts";
import { useState } from "react";
import { request } from "../../api.js";
import { formatDate } from "../../components/ui.js";

export function JevRecommendation({
  incident,
  investigation,
  canManage,
  onChanged,
}: {
  incident: Incident;
  investigation?: InvestigationJob;
  canManage: boolean;
  onChanged(message: string): Promise<void>;
}) {
  const assessments = incident.jevAssessments ?? [];
  const latest = assessments[0];
  const actualRoutes = latest?.comparison?.actualRoutes
    ?? investigation?.t3Sessions?.map((session) => ({
      adapterId: session.adapterId,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
    })) ?? [];
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const act = async (action: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      await onChanged(message);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Jev assessment could not be updated.");
    } finally {
      setBusy(false);
    }
  };
  const recordFeedback = (assessment: JevAssessment, verdict: "agree" | "disagree") =>
    void act(() => request(
      `/api/incidents/${encodeURIComponent(incident.id)}/jev-assessments/${encodeURIComponent(assessment.id)}/feedback`,
      { method: "PATCH", body: JSON.stringify({ verdict, ...(note.trim() ? { note: note.trim() } : {}) }) },
    ), "Jev feedback saved");

  return <section className="detail-section jev-recommendation">
    <h3>Model comparison</h3>
    {!latest && <p>No assessment has been run for this incident.</p>}
    {latest && <>
      <div className="jev-comparison">
        <div><strong>Jev recommendation</strong><p>
          {latest.status === "complete" && latest.result?.route
            ? `${latest.result.route.modelId} · ${Math.round(latest.result.confidence * 100)}% choice confidence`
            : latest.result?.choiceKey === "insufficient_information"
              ? `Insufficient information · ${Math.round(latest.result.confidence * 100)}% choice confidence`
              : latest.status === "pending" || latest.status === "running"
                ? "Assessment in progress"
                : latest.failure ?? "Assessment unavailable"}
        </p></div>
        <div><strong>Model actually used</strong><p>{actualRoutes.length
          ? [...new Set(actualRoutes.map((route) => route.modelId))].join(", ")
          : "No executed model recorded"}</p></div>
      </div>
      <small>{formatDate(latest.updatedAt)} · {latest.status}</small>
      {latest.source === "retrospective" && <p>Retrospective shadow assessment using stored intake evidence and current model rankings and station limits. The merge result was excluded from Jev's input.</p>}
      {latest.mode === "shadow" && latest.source !== "retrospective" && <p>Recorded in shadow mode. This assessment did not start or change an investigation.</p>}
      {latest.status === "complete" && <>
        {latest.mode === "on" && <p>The recommendation will be selected in a new investigation form when that route is still available. You decide whether to start the job.</p>}
        {latest.feedback && <p>Your review: {latest.feedback.verdict}{latest.feedback.note ? ` · ${latest.feedback.note}` : ""}</p>}
        {canManage && <>
          <label className="dialog-field">Review note (optional)
            <textarea maxLength={2_000} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
          <div className="dialog-actions">
            <button className="button secondary" disabled={busy} onClick={() => recordFeedback(latest, "agree")}>Agree</button>
            <button className="button secondary" disabled={busy} onClick={() => recordFeedback(latest, "disagree")}>Disagree</button>
          </div>
        </>}
      </>}
    </>}
    {canManage && <button className="button secondary" disabled={busy} onClick={() => void act(
      () => request(`/api/incidents/${encodeURIComponent(incident.id)}/jev-assessments`, { method: "POST" }),
      "Jev assessment queued",
    )}>Rerun Jev</button>}
    {error && <p role="alert">{error}</p>}
    {assessments.length > 0 && <details>
      <summary>Assessment history and inputs</summary>
      {assessments.slice(0, 20).map((assessment) => <article key={assessment.id}>
        <h4>{formatDate(assessment.createdAt)} · {assessment.status}</h4>
        {assessment.input && <>
          <p>Rankings revision: <code>{assessment.input.rankingHash}</code></p>
          <p>Rubric: {assessment.input.rubricVersion}{assessment.input.truncated ? " · incident text truncated" : ""}</p>
          <pre>{assessment.input.state}</pre>
          <ul>{assessment.input.choices.map((choice) => <li key={choice.key}>
            {choice.label} · ranking {JSON.stringify(choice.ranking)} · station limits {JSON.stringify(choice.stationLimits)}
          </li>)}</ul>
        </>}
        {assessment.result && <>
          <p>Jev model: {assessment.result.providerModel} · input tokens {assessment.result.inputTokens}</p>
          <p>Choices: {JSON.stringify(assessment.result.probabilities)}</p>
          <p>Task factors: {JSON.stringify(assessment.result.answers)}</p>
        </>}
        {assessment.feedback && <p>Review: {assessment.feedback.verdict}{assessment.feedback.note ? ` · ${assessment.feedback.note}` : ""}</p>}
      </article>)}
    </details>}
  </section>;
}
