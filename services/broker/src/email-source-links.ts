import type { IncidentEmailSourceResponse } from "@faultline/contracts";

/**
 * Where an operator can open the original message. Gmail and Microsoft 365
 * both accept their provider message id in a mailbox URL; IMAP has no
 * stable web address, so only the in-app intake review link is offered.
 */
export function emailSourceLinks(input: {
  intakeId: string;
  adapterId?: string;
  providerMessageId?: string;
}): IncidentEmailSourceResponse["links"] {
  const intakeReview = `/settings?tab=email&section=review&intake=${encodeURIComponent(input.intakeId)}`;
  const id = input.providerMessageId?.trim();
  if (!id) return { intakeReview };
  if (input.adapterId === "gmail" && /^[0-9a-f]{1,32}$/iu.test(id)) {
    return {
      intakeReview,
      provider: { label: "Open in Gmail", url: `https://mail.google.com/mail/#all/${id}` },
    };
  }
  if (input.adapterId === "microsoft-365" && /^[\w=+/.-]{1,512}$/u.test(id)) {
    return {
      intakeReview,
      provider: {
        label: "Open in Outlook",
        url: `https://outlook.office.com/mail/deeplink/read/${encodeURIComponent(id)}`,
      },
    };
  }
  return { intakeReview };
}
