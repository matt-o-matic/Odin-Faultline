import {
  type EmailAccountConfig,
} from "@faultline/contracts";
import type { BrokerStore } from "../store.js";
import { ClamavInstreamScanner } from "./clamav.js";
import {
  GmailReadonlyAdapter,
  ImapReadOnlyAdapter,
  MicrosoftGraphReadonlyAdapter,
  TlsImapReadOnlyTransport,
  type AdapterMessage,
  type EmailAdapter,
  type EmailAdapterCredential,
} from "./email-adapters.js";
import { OAUTH_PENDING_SECRET } from "./email-credentials.js";

export function messageLineageKeys(message: AdapterMessage): string[] {
  return [
    ...new Set(
      [
        message.threadId,
        message.messageId,
        message.inReplyTo,
        ...(message.references ?? []),
      ]
        .map((value) => value?.trim())
        .filter((value): value is string => Boolean(value)),
    ),
  ].slice(0, 20);
}

export function normalizedLineageMessage(
  message: AdapterMessage,
  normalized: {
    messageId?: string;
    threadId?: string;
    inReplyTo?: string;
    references: readonly string[];
  },
): AdapterMessage {
  return {
    ...message,
    messageId: normalized.messageId ?? message.messageId,
    threadId: normalized.threadId ?? message.threadId,
    inReplyTo: normalized.inReplyTo ?? message.inReplyTo,
    references: normalized.references.length
      ? [...normalized.references]
      : message.references,
  };
}

export function createAdapter(
  account: EmailAccountConfig,
  credential: EmailAdapterCredential,
  allowedImapHosts: readonly string[] = [],
): EmailAdapter {
  switch (account.adapterId) {
    case "imap":
      return new ImapReadOnlyAdapter(
        new TlsImapReadOnlyTransport({
          host: account.host,
          port: account.port,
          username: credential.username ?? "",
          password: credential.password,
          allowedHosts: allowedImapHosts,
        }),
      );
    case "gmail":
      return new GmailReadonlyAdapter();
    case "microsoft-365":
      return new MicrosoftGraphReadonlyAdapter();
  }
}

export function parseAdapterCredential(
  adapterId: EmailAccountConfig["adapterId"],
  identity: string,
  secret: string,
): EmailAdapterCredential {
  if (adapterId === "imap") return { username: identity, password: secret };
  try {
    const value = JSON.parse(secret) as Record<string, unknown>;
    return {
      accessToken:
        typeof value.accessToken === "string" ? value.accessToken : undefined,
      refreshToken:
        typeof value.refreshToken === "string" ? value.refreshToken : undefined,
      expiresAt:
        typeof value.expiresAt === "number" ? value.expiresAt : undefined,
    };
  } catch {
    return secret === OAUTH_PENDING_SECRET ? {} : { accessToken: secret };
  }
}

export function resolveTarget(
  configuration: Awaited<ReturnType<BrokerStore["listEmailConfiguration"]>>,
  target: {
    kind: "repository" | "service";
    repositorySlug?: string;
    service?: string;
  },
): { id: string; label: string; repositorySlug: string } | undefined {
  if (target.kind === "repository" && target.repositorySlug)
    return {
      id: target.repositorySlug,
      label: target.repositorySlug,
      repositorySlug: target.repositorySlug,
    };
  if (target.kind === "service" && target.service) {
    const matches = configuration.repositories.filter((repository) =>
      repository.associations.services.includes(target.service!),
    );
    if (matches.length === 1)
      return {
        id: matches[0]!.slug,
        label: target.service,
        repositorySlug: matches[0]!.slug,
      };
  }
  return undefined;
}

export function createScannerFromEnvironment(): ClamavInstreamScanner | undefined {
  const socketPath = process.env.FAULTLINE_CLAMD_SOCKET?.trim();
  const host = process.env.FAULTLINE_CLAMD_HOST?.trim();
  const port = Number(process.env.FAULTLINE_CLAMD_PORT ?? 3310);
  if (!socketPath && !host) return undefined;
  try {
    return new ClamavInstreamScanner({
      endpoint: socketPath ? { socketPath } : { host, port },
    });
  } catch {
    return undefined;
  }
}

export function configuredImapHosts(): string[] {
  return (process.env.FAULTLINE_IMAP_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean)
    .slice(0, 100);
}

export function classifierModel(
  classifier?: { model: string },
): string {
  return (
    classifier?.model ??
    process.env.FAULTLINE_EMAIL_CLASSIFIER_MODEL ??
    "gpt-5.6-luna"
  );
}

export function classifierEndpoint(
  classifier?: { endpoint: string },
): string {
  return (
    classifier?.endpoint ??
    process.env.FAULTLINE_EMAIL_CLASSIFIER_RESPONSES_URL ??
    "https://api.openai.com/v1/responses"
  );
}
