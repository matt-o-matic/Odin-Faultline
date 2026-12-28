import type { Incident } from "@faultline/contracts";

const prefix = "odin-report:";

export function odinReportFingerprint(receiptId: string): string {
  return `${prefix}${receiptId}`;
}

export function hasOdinReportIdentity(incident: Incident): boolean {
  return incident.fingerprint.startsWith(prefix);
}
