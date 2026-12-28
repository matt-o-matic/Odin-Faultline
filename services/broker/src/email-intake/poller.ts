import {
  EmailAccountStateSchema,
  type EmailAccountConfig,
  type EmailAccountState,
  type EmailCursor,
} from "@faultline/contracts";
import type { AdapterMessage, EmailAdapter, EmailAdapterCredential } from "./email-adapters.js";

export interface EmailPollerAccount {
  organizationId: string;
  config: EmailAccountConfig;
  state?: EmailAccountState;
  credential: EmailAdapterCredential;
}

export interface EmailPollerResult {
  accountId: string;
  messages: AdapterMessage[];
  cursor?: EmailCursor;
  nextCursor?: EmailCursor;
  state: EmailAccountState;
}

/**
 * Native adapter selection is explicit. A Gmail or Graph account never falls
 * back to IMAP, and cursor advancement is committed only after the caller has
 * durably processed the returned page.
 */
export class EmailPoller {
  private readonly adapters: ReadonlyMap<EmailAccountConfig["adapterId"], EmailAdapter>;

  constructor(adapters: readonly EmailAdapter[], private readonly now: () => string = () => new Date().toISOString()) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.adapterId, adapter]));
  }

  async discover(account: EmailPollerAccount): Promise<EmailPollerResult> {
    const adapter = this.adapters.get(account.config.adapterId);
    if (!adapter || adapter.adapterId !== account.config.adapterId) {
      throw new Error(`No native email adapter is registered for ${account.config.adapterId}.`);
    }
    const state = account.state ?? EmailAccountStateSchema.parse({
      organizationId: account.organizationId,
      accountId: account.config.id,
      health: { state: "unknown", consecutiveFailures: 0 },
      updatedAt: this.now(),
    });
    try {
      const page = await adapter.poll(account.config, state.cursor, account.credential);
      return {
        accountId: account.config.id,
        messages: page.messages,
        cursor: state.cursor,
        nextCursor: page.cursor,
        state: EmailAccountStateSchema.parse({
          ...state,
          cursor: state.cursor,
          health: { state: "healthy", consecutiveFailures: 0, lastSuccessfulPollAt: this.now(), lastCheckedAt: this.now() },
          updatedAt: this.now(),
        }),
      };
    } catch (error) {
      const failures = state.health.consecutiveFailures + 1;
      return {
        accountId: account.config.id,
        messages: [],
        cursor: state.cursor,
        state: EmailAccountStateSchema.parse({
          ...state,
          health: { ...state.health, state: failures >= 3 ? "failed" : "degraded", consecutiveFailures: failures, lastCheckedAt: this.now(), detail: error instanceof Error ? error.message.slice(0, 1_000) : "Mailbox poll failed" },
          updatedAt: this.now(),
        }),
      };
    }
  }

  commit(result: EmailPollerResult): EmailAccountState {
    return EmailAccountStateSchema.parse({
      ...result.state,
      cursor: result.nextCursor ?? result.state.cursor,
      updatedAt: this.now(),
    });
  }
}
