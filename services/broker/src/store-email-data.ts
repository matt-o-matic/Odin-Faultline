import {
  EmailAccountStateSchema,
  EmailAttachmentRecordSchema,
  EmailConversationRecordSchema,
  EmailCredentialRecordSchema,
  EmailDeliveryReceiptSchema,
  EmailIntakeRecordSchema,
  EmailReprocessJobSchema,
  type EmailAccountState,
  type EmailAttachmentRecord,
  type EmailConversationRecord,
  type EmailCredentialRecord,
  type EmailDeliveryReceipt,
  type EmailIntakeRecord,
  type EmailReprocessJob,
} from "@faultline/contracts";

export interface EmailData {
  emailAccountStates: EmailAccountState[];
  emailCredentials: EmailCredentialRecord[];
  emailDeliveryReceipts: EmailDeliveryReceipt[];
  emailAttachments: EmailAttachmentRecord[];
  emailConversations: EmailConversationRecord[];
  emailIntakes: EmailIntakeRecord[];
  emailReprocessJobs: EmailReprocessJob[];
}

export function emptyEmailData(): EmailData {
  return {
    emailAccountStates: [],
    emailCredentials: [],
    emailDeliveryReceipts: [],
    emailAttachments: [],
    emailConversations: [],
    emailIntakes: [],
    emailReprocessJobs: [],
  };
}

export function normalizeEmailData(candidate: Record<string, unknown>): EmailData {
  return {
    emailAccountStates: parseCollection(candidate.emailAccountStates, EmailAccountStateSchema),
    emailCredentials: parseCollection(candidate.emailCredentials, EmailCredentialRecordSchema),
    emailDeliveryReceipts: parseCollection(candidate.emailDeliveryReceipts, EmailDeliveryReceiptSchema),
    emailAttachments: parseCollection(candidate.emailAttachments, EmailAttachmentRecordSchema),
    emailConversations: parseCollection(candidate.emailConversations, EmailConversationRecordSchema),
    emailIntakes: parseCollection(candidate.emailIntakes, EmailIntakeRecordSchema),
    emailReprocessJobs: parseCollection(candidate.emailReprocessJobs, EmailReprocessJobSchema),
  };
}

function parseCollection<T>(value: unknown, schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } }): T[] {
  return Array.isArray(value) ? value.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }) : [];
}
