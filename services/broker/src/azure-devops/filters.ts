import type {
  AzureDevOpsFilter,
  AzureDevOpsWorkItemSnapshot,
} from "@faultline/contracts";

export function matchesAzureDevOpsFilter(
  filter: AzureDevOpsFilter,
  item: AzureDevOpsWorkItemSnapshot,
): boolean {
  if (!filter.enabled) return false;
  if (!matchesList(filter.workItemTypes, item.workItemType)) return false;
  if (!matchesList(filter.states, item.state)) return false;
  if (!matchesList(filter.assignees, item.assignedTo ?? "")) return false;
  if (filter.tags.length > 0) {
    const itemTags = new Set(item.tags.map(normalize));
    if (!filter.tags.some((tag) => itemTags.has(normalize(tag)))) return false;
  }
  const contentResults = [
    filter.titlePattern
      ? new RegExp(filter.titlePattern, "iu").test(item.title)
      : undefined,
    filter.bodyPattern
      ? new RegExp(filter.bodyPattern, "iu").test(item.body)
      : undefined,
  ].filter((value): value is boolean => value !== undefined);
  return contentResults.length === 0 || contentResults.some(Boolean);
}

function matchesList(values: readonly string[], candidate: string): boolean {
  return values.length === 0 || values.some((value) =>
    normalize(value) === normalize(candidate));
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase();
}
