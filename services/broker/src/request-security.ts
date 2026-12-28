export interface MutationOriginInput {
  authorization?: string;
  origin?: string;
  host?: string;
  forwardedHost?: string;
  forwardedProtocol?: string;
  publicUrl?: string;
}

/** Bearer clients use OAuth proof; cookie clients must prove same-origin. */
export function mutationOriginAllowed(input: MutationOriginInput): boolean {
  if (/^Bearer\s+\S+/i.test(input.authorization ?? "")) return true;
  if (!input.origin) return false;
  try {
    const actual = new URL(input.origin).origin;
    const expected = input.publicUrl
      ? new URL(input.publicUrl).origin
      : new URL(`${normalizedProtocol(input.forwardedProtocol)}://${input.forwardedHost ?? input.host ?? ""}`).origin;
    return actual === expected;
  } catch {
    return false;
  }
}

function normalizedProtocol(value: string | undefined): "http" | "https" {
  return value?.split(",")[0]?.trim().toLowerCase() === "https" ? "https" : "http";
}
