import { createHash } from "node:crypto";
import type { EmailDeliveryIdentity } from "@faultline/contracts";

export type EmailDedupeDecision =
  | { state: "new" }
  | { state: "duplicate"; canonicalReceiptId: string }
  | { state: "conflict"; conflictingReceiptId: string };

interface StoredReceipt {
  receiptId: string;
  identity: EmailDeliveryIdentity;
}

/**
 * Stage one only: delivery identity dedupe before scanning, decoding,
 * classification, and incident projection. Subject, thread, quoted body, and
 * semantic similarity are intentionally absent from this key set.
 */
export class EmailDeliveryDeduper {
  private readonly byKey = new Map<string, StoredReceipt>();

  inspect(identity: EmailDeliveryIdentity): EmailDedupeDecision {
    for (const key of deliveryKeys(identity)) {
      const existing = this.byKey.get(key);
      if (!existing) continue;
      if (sameDeliveryIdentity(existing.identity, identity)) {
        return { state: "duplicate", canonicalReceiptId: existing.receiptId };
      }
      return { state: "conflict", conflictingReceiptId: existing.receiptId };
    }
    return { state: "new" };
  }

  record(receiptId: string, identity: EmailDeliveryIdentity): EmailDedupeDecision {
    const decision = this.inspect(identity);
    if (decision.state !== "new") return decision;
    const stored = { receiptId, identity };
    for (const key of deliveryKeys(identity)) this.byKey.set(key, stored);
    return decision;
  }

  seed(receipts: readonly { id: string; identity: EmailDeliveryIdentity; status: string }[]): void {
    for (const receipt of receipts) {
      if (receipt.status === "duplicate") continue;
      const stored = { receiptId: receipt.id, identity: receipt.identity };
      for (const key of deliveryKeys(receipt.identity)) this.byKey.set(key, stored);
    }
  }
}

export function deliveryKeys(identity: EmailDeliveryIdentity): string[] {
  const keys: string[] = [];
  if (identity.providerMessageId) keys.push(`provider:${identity.accountId}:${identity.providerMessageId}`);
  if (identity.messageId && identity.senderIdentity) {
    keys.push(`rfc:${identity.messageId.toLowerCase()}:${normalizeSender(identity.senderIdentity)}`);
  }
  if (identity.rawDigest) keys.push(`digest:${identity.rawDigest}`);
  return keys;
}

export function sameDeliveryIdentity(left: EmailDeliveryIdentity, right: EmailDeliveryIdentity): boolean {
  if (left.providerMessageId && right.providerMessageId
    && left.accountId === right.accountId
    && left.providerMessageId === right.providerMessageId) return true;
  if (left.messageId && right.messageId
    && left.messageId.toLowerCase() === right.messageId.toLowerCase()
    && normalizeSender(left.senderIdentity) === normalizeSender(right.senderIdentity)) return true;
  return Boolean(left.rawDigest && right.rawDigest && left.rawDigest === right.rawDigest);
}

export function deliveryIdentityFromRaw(input: {
  organizationId: string;
  accountId: string;
  providerMessageId?: string;
  messageId?: string;
  senderIdentity?: string;
  raw?: Uint8Array;
}): EmailDeliveryIdentity {
  return {
    organizationId: input.organizationId,
    accountId: input.accountId as EmailDeliveryIdentity["accountId"],
    providerMessageId: input.providerMessageId,
    messageId: input.messageId,
    senderIdentity: input.senderIdentity,
    rawDigest: input.raw ? createHash("sha256").update(input.raw).digest("hex") : undefined,
  };
}

function normalizeSender(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}
