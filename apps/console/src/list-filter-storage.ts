export function readStoredListFilters(key: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "null");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function writeStoredListFilters(
  key: string,
  value: Record<string, unknown>,
): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Filters remain usable for this session when browser storage is unavailable.
  }
}
