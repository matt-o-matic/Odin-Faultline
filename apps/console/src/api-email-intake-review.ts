import { openApiStream } from "./api-stream.js";
import type {
  EmailAttachmentRecord,
  EmailFilterAssessment,
  EmailIncidentCreationResult,
  EmailIntakeRecord,
  EmailIntakeReviewItem,
  EmailReprocessJob,
  EmailReprocessRequest,
} from "@faultline/contracts";
import { fetchEmailIntakeDetail, request, type EmailIntakeDetailResponse } from "./api.js";

export function fetchEmailIntakeReview(limit = 50): Promise<EmailIntakeReviewItem[]> {
  return request(`/api/email-ingestion/review?limit=${encodeURIComponent(String(limit))}`);
}

export function rerunEmailIntakeFilters(intakeId: string): Promise<{ intake: EmailIntakeRecord; assessment: EmailFilterAssessment }> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}/filter-evaluation`, { method: "POST", body: "{}" });
}

export function reclassifyEmailIntake(intakeId: string): Promise<EmailIntakeRecord> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}/reclassification`, { method: "POST", body: "{}" });
}

export function setEmailAttachmentRelevance(
  intakeId: string,
  attachmentId: string,
  relevance: "incident-evidence" | "signature-or-boilerplate",
): Promise<EmailAttachmentRecord> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}/attachments/${encodeURIComponent(attachmentId)}/relevance`, {
    method: "PATCH",
    body: JSON.stringify({ relevance }),
  });
}

export function createEmailIntakeIncidents(intakeId: string, targetOverrides: Record<string, string>): Promise<EmailIncidentCreationResult> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}/incidents`, { method: "POST", body: JSON.stringify({ targetOverrides }) });
}

export function startEmailReprocess(input: EmailReprocessRequest): Promise<EmailReprocessJob> {
  return request("/api/email-ingestion/reprocess", { method: "POST", body: JSON.stringify(input) });
}

export function fetchEmailReprocessJob(jobId: string): Promise<EmailReprocessJob> {
  return request(`/api/email-ingestion/reprocess/${encodeURIComponent(jobId)}`);
}

export function watchEmailReprocessJob(
  jobId: string,
  onUpdate: (job: EmailReprocessJob) => void,
  onFailure: (error: unknown) => void,
): () => void {
  const stream = openApiStream("/api/v1/stream");
  let closed = false;
  let refreshing = false;
  const refresh = async () => {
    if (closed || refreshing) return;
    refreshing = true;
    try {
      const job = await request<EmailReprocessJob>(`/api/email-ingestion/reprocess/${encodeURIComponent(jobId)}`, { workingMode: "passive" });
      if (closed) return;
      onUpdate(job);
      if (job.status !== "queued" && job.status !== "running") close();
    } catch (error) {
      if (!closed) onFailure(error);
    } finally {
      refreshing = false;
    }
  };
  const changed = (event: Event) => {
    try {
      const envelope = JSON.parse((event as MessageEvent<string>).data) as {
        entityId?: unknown;
      };
      if (envelope.entityId === jobId) void refresh();
    } catch {
      void refresh();
    }
  };
  const connected = () => void refresh();
  stream.addEventListener("stream.connected", connected);
  stream.addEventListener("email-reprocess.updated", changed);
  const close = () => {
    if (closed) return;
    closed = true;
    stream.removeEventListener("stream.connected", connected);
    stream.removeEventListener("email-reprocess.updated", changed);
    stream.close();
  };
  return close;
}

export function watchEmailReclassification(
  intakeId: string,
  onUpdate: (detail: EmailIntakeDetailResponse) => void,
  onFailure: (error: unknown) => void,
): () => void {
  const stream = openApiStream("/api/v1/stream");
  let closed = false;
  let refreshing = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stream.removeEventListener("stream.connected", connected);
    stream.removeEventListener("email-intake.updated", changed);
    stream.close();
  };
  const refresh = async () => {
    if (closed || refreshing) return;
    refreshing = true;
    try {
      const detail = await fetchEmailIntakeDetail(intakeId, { workingMode: "passive" });
      if (closed) return;
      onUpdate(detail);
      const state = detail.intake.reclassification?.status;
      if (state === "succeeded" || state === "failed") close();
    } catch (error) {
      if (!closed) onFailure(error);
    } finally {
      refreshing = false;
    }
  };
  const changed = (event: Event) => {
    try {
      const envelope = JSON.parse((event as MessageEvent<string>).data) as { entityId?: unknown };
      if (envelope.entityId === intakeId) void refresh();
    } catch {
      void refresh();
    }
  };
  const connected = () => void refresh();
  stream.addEventListener("stream.connected", connected);
  stream.addEventListener("email-intake.updated", changed);
  return close;
}
