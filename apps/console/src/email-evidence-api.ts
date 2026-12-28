import type { IncidentEmailSourceResponse } from "@faultline/contracts";
import { request } from "./api.js";

export function fetchIncidentEmailSource(
  incidentId: string,
): Promise<IncidentEmailSourceResponse> {
  return request(`/api/email-ingestion/incidents/${encodeURIComponent(incidentId)}/email`);
}

export interface IncidentEmailAttachment {
  id: string;
  filename: string;
  declaredMime?: string;
  detectedMime?: string;
  sizeBytes: number;
  scanState: string;
  decodeState: string;
  relevance?: "incident-evidence" | "signature-or-boilerplate";
  previewAvailable: boolean;
  downloadAvailable: boolean;
}

export function fetchIncidentEmailAttachments(
  incidentId: string,
): Promise<{ attachments: IncidentEmailAttachment[] }> {
  return request(`/api/email-ingestion/incidents/${encodeURIComponent(incidentId)}/attachments`);
}

export function incidentEmailAttachmentUrl(
  incidentId: string,
  attachmentId: string,
  preview = false,
): string {
  const base = `/api/email-ingestion/incidents/${encodeURIComponent(incidentId)}/attachments/${encodeURIComponent(attachmentId)}`;
  return preview ? `${base}?preview=1` : base;
}
