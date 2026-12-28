import {
  CommandHistoryPageSchema,
  CommandAttemptSchema,
  CommandRecordSchema,
  redactCredentials,
  T3AuthRecoverySessionSchema,
  T3AuthRecoveryFailureCodeSchema,
  T3ThreadModelOptionsSchema,
  type CommandAttempt,
  type CommandHistoryPage,
  type CommandHistoryQuery,
  type CommandRecord,
} from "@faultline/contracts";

export function commandHistoryPage(
  commands: readonly CommandRecord[],
  attempts: readonly CommandAttempt[],
  organizationId: string,
  query: CommandHistoryQuery,
): CommandHistoryPage {
  const from = query.from ? Date.parse(query.from) : undefined;
  const to = query.to ? Date.parse(query.to) : undefined;
  const filtered = commands
    .filter((command) => command.organizationId === organizationId)
    .filter((command) => !query.state || command.state === query.state)
    .filter((command) =>
      !query.type || command.envelope.type === query.type)
    .filter((command) =>
      !query.correlationId
      || command.envelope.correlationId === query.correlationId)
    .filter((command) =>
      from === undefined || Date.parse(command.updatedAt) >= from)
    .filter((command) =>
      to === undefined || Date.parse(command.updatedAt) <= to)
    .sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt)
      || right.envelope.commandId.localeCompare(left.envelope.commandId));
  const offset = (query.page - 1) * query.pageSize;
  const items = filtered
    .slice(offset, offset + query.pageSize)
    .map((command) => ({
      command: publicCommandRecord(command),
      attempts: publicCommandAttempts(attempts
        .filter((attempt) =>
          attempt.organizationId === organizationId
          && attempt.commandId === command.envelope.commandId)
        .sort((left, right) =>
          left.updatedAt.localeCompare(right.updatedAt)
          || left.attempt - right.attempt)
        .slice(-100)),
    }));
  return CommandHistoryPageSchema.parse({
    items,
    page: query.page,
    pageSize: query.pageSize,
    total: filtered.length,
  });
}

export function publicCommandRecords(
  commands: readonly CommandRecord[],
): CommandRecord[] {
  return commands.map(publicCommandRecord);
}

export function publicCommandAttempts(
  attempts: readonly CommandAttempt[],
): CommandAttempt[] {
  return attempts.map((attempt) => CommandAttemptSchema.parse({
    ...attempt,
    ...(attempt.message
      ? { message: safeMessage(attempt.message) }
      : {}),
  }));
}

export function publicCommandRecord(command: CommandRecord): CommandRecord {
  const models = command.envelope.payload.type === "developer.investigation.sync-session"
    && command.envelope.payload.data.modelOptions && command.state === "succeeded"
    ? T3ThreadModelOptionsSchema.safeParse(command.result) : undefined;
  const failure = command.envelope.type.startsWith("developer.engine.auth.")
    && ["failed", "rejected"].includes(command.state)
    ? T3AuthRecoveryFailureCodeSchema.safeParse(command.result?.reasonCode)
    : undefined;
  const session = command.envelope.type === "developer.engine.auth.prepare"
    && command.state === "succeeded"
    ? T3AuthRecoverySessionSchema.safeParse(command.result)
    : undefined;
  return CommandRecordSchema.parse({
    ...command,
    ...(command.message
      ? { message: safeMessage(command.message) }
      : {}),
    ...(command.result
      ? {
          result: models?.success ? models.data : session?.success ? session.data : failure?.success ? { reasonCode: failure.data } : {
            available: true,
            fields: Object.keys(command.result)
              .filter((field) => /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(field))
              .filter((field) => !isSensitiveField(field))
              .sort()
              .slice(0, 50),
          },
        }
      : {}),
  });
}

function safeMessage(message: string): string {
  return redactCredentials(message)
    .replace(
      /\b(token|password|secret|authorization)\b\s*(?:[:=]\s*|\s+)\S+/gi,
      "$1 [REDACTED]",
    )
    .replace(/\s+/g, " ")
    .slice(0, 2_000);
}

function isSensitiveField(field: string): boolean {
  return /(?:^|[_.-])(token|password|secret|authorization|credential|api[-_.]?key)(?:$|[_.-])/i
    .test(field);
}
