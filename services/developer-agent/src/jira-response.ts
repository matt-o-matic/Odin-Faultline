import { ProviderObjectReferenceSchema, type ProviderObjectReference } from "@faultline/contracts";

const maxJsonBytes = 8 * 1024 * 1024;
const maxDescriptionCharacters = 500_000;
const projectKeyPattern = /^[A-Z][A-Z0-9_]{0,31}$/;
const workItemKeyPattern = /^([A-Z][A-Z0-9_]{0,31})-([1-9]\d{0,18})$/;

export interface JiraBindingIdentity {
  project: string;
  baseUrl: string;
}

export interface JiraWorkItem {
  key: string;
  summary: string;
  status: string;
  description?: string;
  url: string;
  createdAt?: string;
}

export interface JiraCreatedWorkItem {
  key: string;
  url: string;
}

export function validateJiraBinding(input: {
  adapterId: string;
  projectKey?: string;
  baseUrl?: string;
}): JiraBindingIdentity {
  if (input.adapterId !== "jira") {
    throw new Error("The Jira adapter requires a Jira provider binding.");
  }
  const project = input.projectKey?.trim().toUpperCase();
  if (!project || !projectKeyPattern.test(project)) {
    throw new Error("The Jira tracker binding requires a valid project key.");
  }
  if (!input.baseUrl) {
    throw new Error("The Jira tracker binding requires an HTTPS site base URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(input.baseUrl);
  } catch {
    throw new Error("The Jira tracker binding has an invalid site base URL.");
  }
  if (parsed.protocol !== "https:"
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || (parsed.pathname !== "/" && parsed.pathname !== "")) {
    throw new Error("The Jira tracker binding requires an HTTPS site origin without credentials or a path.");
  }
  return { project, baseUrl: parsed.origin };
}

export function parseJiraWorkItems(
  output: string,
  binding: JiraBindingIdentity,
  label = "Jira work-item search",
  maximum = 100,
): JiraWorkItem[] {
  const root = jsonRoot(output, label);
  const candidates = workItemCandidates(root, label);
  if (candidates.length > maximum) {
    throw new Error(`${label} exceeded the bounded provider result limit.`);
  }
  return candidates.map((candidate) =>
    parseWorkItem(candidate, binding, label));
}

export function parseJiraCreatedWorkItem(
  output: string,
  binding: JiraBindingIdentity,
): JiraCreatedWorkItem {
  const root = jsonRoot(output, "Jira work-item creation");
  const candidates = creationCandidates(root);
  if (candidates.length !== 1) {
    throw new Error("Jira work-item creation returned an ambiguous result.");
  }
  const record = candidates[0]!;
  const key = jiraKey(requiredString(record, "key", 64), binding.project);
  const rawUrl = optionalString(record.self, 2_048)
    ?? optionalString(record.url, 2_048);
  return {
    key,
    url: rawUrl
      ? jiraWebUrl(rawUrl, key, binding.baseUrl)
      : `${binding.baseUrl}/browse/${encodeURIComponent(key)}`,
  };
}

export function jiraReference(
  organizationId: string,
  item: JiraWorkItem,
): ProviderObjectReference {
  return ProviderObjectReferenceSchema.parse({
    organizationId,
    adapterId: "jira",
    kind: "work-item",
    externalId: item.key,
    url: item.url,
    status: item.status,
    title: item.summary,
  });
}

export function jiraCreatedReference(
  organizationId: string,
  item: JiraCreatedWorkItem,
  title: string,
): ProviderObjectReference {
  return ProviderObjectReferenceSchema.parse({
    organizationId,
    adapterId: "jira",
    kind: "work-item",
    externalId: item.key,
    url: item.url,
    status: "CREATED",
    title,
  });
}

export function validateJiraReference(
  reference: ProviderObjectReference,
  binding: JiraBindingIdentity,
): boolean {
  if (reference.adapterId !== "jira" || reference.kind !== "work-item") {
    return false;
  }
  try {
    const key = jiraKey(reference.externalId, binding.project);
    return jiraWebUrl(reference.url, key, binding.baseUrl)
      === `${binding.baseUrl}/browse/${encodeURIComponent(key)}`;
  } catch {
    return false;
  }
}

function parseWorkItem(
  record: Record<string, unknown>,
  binding: JiraBindingIdentity,
  label: string,
): JiraWorkItem {
  const fields = optionalRecord(record.fields) ?? record;
  const key = jiraKey(requiredString(record, "key", 64), binding.project);
  const summary = requiredString(fields, "summary", 1_000);
  const statusRecord = optionalRecord(fields.status);
  const statusName = statusRecord
    ? requiredString(statusRecord, "name", 120)
    : requiredString(fields, "status", 120);
  const status = optionalRecord(statusRecord?.statusCategory)?.key === "done"
    ? "DONE"
    : ["CLOSED", "DONE", "RESOLVED"].includes(statusName.toUpperCase()) ? "UNCONFIRMED" : statusName;
  const rawUrl = optionalString(record.self, 2_048)
    ?? optionalString(record.url, 2_048);
  const description = documentText(fields.description, label);
  return {
    key,
    summary,
    status,
    description,
    url: rawUrl
      ? jiraWebUrl(rawUrl, key, binding.baseUrl)
      : `${binding.baseUrl}/browse/${encodeURIComponent(key)}`,
    createdAt: optionalDate(fields.created ?? record.created),
  };
}

function workItemCandidates(
  root: unknown,
  label: string,
): Record<string, unknown>[] {
  if (Array.isArray(root)) {
    return root.map((item) => requiredRecord(item, label));
  }
  const record = requiredRecord(root, label);
  if (typeof record.key === "string") return [record];
  for (const key of ["issues", "values", "workItems", "data"]) {
    if (record[key] !== undefined) {
      if (!Array.isArray(record[key])) {
        throw new Error(`${label} returned an invalid ${key} collection.`);
      }
      return record[key].map((item) => requiredRecord(item, label));
    }
  }
  throw new Error(`${label} returned an unsupported JSON shape.`);
}

function creationCandidates(root: unknown): Record<string, unknown>[] {
  if (Array.isArray(root)) {
    return root.map((item) =>
      requiredRecord(item, "Jira work-item creation"));
  }
  const record = requiredRecord(root, "Jira work-item creation");
  if (typeof record.key === "string") return [record];
  for (const key of ["issue", "workItem", "data"]) {
    if (record[key] !== undefined) {
      return [requiredRecord(record[key], "Jira work-item creation")];
    }
  }
  throw new Error("Jira work-item creation returned an unsupported JSON shape.");
}

function jiraKey(raw: string, expectedProject: string): string {
  const key = raw.trim().toUpperCase();
  const match = workItemKeyPattern.exec(key);
  if (!match || match[1] !== expectedProject) {
    throw new Error("Jira returned a work item outside the broker-authorized project.");
  }
  return key;
}

function jiraWebUrl(raw: string, key: string, baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Jira returned an invalid work-item URL.");
  }
  if (parsed.protocol !== "https:"
    || parsed.origin !== baseUrl
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash) {
    throw new Error("Jira returned a work-item URL outside the configured site.");
  }
  const encodedKey = encodeURIComponent(key);
  const browsePath = `/browse/${encodedKey}`;
  const apiPattern = new RegExp(`^/rest/api/(?:2|3)/issue/${escapeRegExp(encodedKey)}/?$`, "i");
  if (parsed.pathname.toLowerCase() !== browsePath.toLowerCase()
    && !apiPattern.test(parsed.pathname)) {
    throw new Error("Jira returned a URL for a different work item.");
  }
  return `${baseUrl}${browsePath}`;
}

function jsonRoot(output: string, label: string): unknown {
  if (!output.trim() || Buffer.byteLength(output, "utf8") > maxJsonBytes) {
    throw new Error(`${label} returned an empty or oversized response.`);
  }
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
}

function requiredRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  const record = optionalRecord(value);
  if (!record) throw new Error(`${label} returned a non-object item.`);
  return record;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function requiredString(
  record: Record<string, unknown>,
  key: string,
  maximum: number,
): string {
  const value = optionalString(record[key], maximum);
  if (!value) throw new Error(`Jira omitted or invalidated ${key}.`);
  return value;
}

function optionalString(value: unknown, maximum: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("Jira returned a non-string field.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximum || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(trimmed)) {
    throw new Error("Jira returned an invalid or oversized string.");
  }
  return trimmed;
}

function optionalDate(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = optionalString(value, 80);
  const timestamp = text ? new Date(text) : undefined;
  if (!timestamp || !Number.isFinite(timestamp.getTime())) {
    throw new Error("Jira returned an invalid timestamp.");
  }
  return timestamp.toISOString();
}

export function documentText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    if (value.length > maxDescriptionCharacters) {
      throw new Error(`${label} returned an oversized description.`);
    }
    return value;
  }
  const chunks: string[] = [];
  let nodes = 0;
  const visit = (item: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > 10_000 || depth > 40) {
      throw new Error(`${label} returned an over-complex description.`);
    }
    if (Array.isArray(item)) {
      item.forEach((entry) => visit(entry, depth + 1));
      return;
    }
    const record = optionalRecord(item);
    if (!record) return;
    if (typeof record.text === "string") chunks.push(record.text);
    for (const [key, child] of Object.entries(record)) {
      if (key !== "text") visit(child, depth + 1);
    }
  };
  visit(value, 0);
  const text = chunks.join(" ");
  if (text.length > maxDescriptionCharacters) {
    throw new Error(`${label} returned an oversized description.`);
  }
  return text || undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
