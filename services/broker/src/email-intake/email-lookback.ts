import type { AdapterMessage } from "./email-adapters.js";

export function newestMessagesInRange(
  messages: readonly AdapterMessage[],
  startAt: string,
  endAt: string,
  limit: number,
): AdapterMessage[] {
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  return messages
    .map((message) => ({ message, received: messageReceivedAt(message) }))
    .filter(({ received }) => received >= start && received <= end)
    .sort((left, right) => right.received - left.received)
    .slice(0, Math.max(1, limit))
    .map(({ message, received }) => ({ ...message, receivedAt: new Date(received).toISOString() }));
}

export function imapSearchDate(value: string): string {
  const date = new Date(value);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()];
  return `${date.getUTCDate()}-${month}-${date.getUTCFullYear()}`;
}

function messageReceivedAt(message: AdapterMessage): number {
  const explicit = message.receivedAt ? Date.parse(message.receivedAt) : Number.NaN;
  if (Number.isFinite(explicit)) return explicit;
  if (message.raw) {
    const headers = new TextDecoder("utf-8", { fatal: false }).decode(message.raw.slice(0, 64 * 1024));
    const value = /^date:\s*(.+)$/imu.exec(headers)?.[1]?.trim();
    const parsed = value ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}
