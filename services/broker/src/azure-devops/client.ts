import {
  AzureDevOpsWorkItemSnapshotSchema,
  type AzureDevOpsFilter,
  type AzureDevOpsWorkItemSnapshot,
} from "@faultline/contracts";

const API_VERSION = "7.1";
const COMMENT_API_VERSION = "7.1-preview.4";
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 60_000;
const WORK_ITEM_FIELDS = [
  "System.Id",
  "System.Rev",
  "System.Title",
  "System.Description",
  "System.WorkItemType",
  "System.State",
  "System.AssignedTo",
  "System.Tags",
  "System.ChangedDate",
  "System.CreatedDate",
  "Microsoft.VSTS.TCM.ReproSteps",
  "Microsoft.VSTS.Common.AcceptanceCriteria",
] as const;

export interface AzureDevOpsClientOptions {
  organization: string;
  pat: string;
  fetch?: typeof fetch;
}

export interface AzureDevOpsUser {
  displayName: string;
  identity: string;
}

export interface AzureDevOpsWorkItemType {
  name: string;
  states: string[];
}

export class AzureDevOpsClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly request: typeof fetch;

  constructor(options: AzureDevOpsClientOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,119}$/u.test(options.organization)) {
      throw new Error("Azure DevOps organization is invalid.");
    }
    if (!options.pat.trim()) throw new Error("Azure DevOps PAT is required.");
    this.baseUrl = `https://dev.azure.com/${encodeURIComponent(options.organization)}`;
    this.authorization = `Basic ${Buffer.from(`:${options.pat}`, "utf8").toString("base64")}`;
    this.request = options.fetch ?? fetch;
  }

  async probe(project?: string): Promise<string> {
    const path = project
      ? `/_apis/projects/${encodeURIComponent(project)}?api-version=${API_VERSION}`
      : `/_apis/projects?$top=1&api-version=${API_VERSION}`;
    await this.json(path);
    return project
      ? `Connected to Azure DevOps project ${project}.`
      : "Connected to Azure DevOps.";
  }

  async listProjects(): Promise<Array<{ id: string; name: string }>> {
    const payload = await this.json(`/_apis/projects?$top=500&api-version=${API_VERSION}`);
    return array(record(payload).value).flatMap((value) => {
      const item = record(value);
      const id = string(item.id);
      const name = string(item.name);
      return id && name ? [{ id, name }] : [];
    });
  }

  async listUsers(): Promise<AzureDevOpsUser[]> {
    const users: AzureDevOpsUser[] = [];
    const baseUrl = this.baseUrl.replace("https://dev.azure.com/", "https://vssps.dev.azure.com/");
    let continuationToken = "";
    do {
      const path = `/_apis/graph/users?api-version=7.1-preview.1${continuationToken ? `&continuationToken=${encodeURIComponent(continuationToken)}` : ""}`;
      const response = await this.response(path, {}, baseUrl);
      const payload = await response.json();
      users.push(...array(record(payload).value).flatMap((value) => {
        const item = record(value);
        const displayName = string(item.displayName);
        const identity = string(item.mailAddress) || string(item.principalName);
        return displayName && identity ? [{ displayName, identity }] : [];
      }));
      continuationToken = response.headers.get("x-ms-continuationtoken") ?? "";
    } while (continuationToken && users.length < 5_000);
    return users;
  }

  async listWorkItemTypes(project: string): Promise<AzureDevOpsWorkItemType[]> {
    const payload = await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workitemtypes?api-version=${API_VERSION}`,
    );
    return array(record(payload).value).flatMap((value) => {
      const item = record(value);
      const name = string(item.name);
      if (!name || item.isDisabled === true) return [];
      return [{
        name,
        states: array(item.states).flatMap((state) => {
          const stateName = string(record(state).name);
          return stateName ? [stateName] : [];
        }),
      }];
    });
  }

  async queryChanged(
    project: string,
    changedSince: string,
    limit = 200,
  ): Promise<AzureDevOpsWorkItemSnapshot[]> {
    const query = [
      "SELECT [System.Id] FROM WorkItems",
      `WHERE [System.TeamProject] = '${wiql(project)}'`,
      `AND [System.ChangedDate] > '${wiql(changedSince)}'`,
      "ORDER BY [System.ChangedDate] ASC, [System.Id] ASC",
    ].join(" ");
    const result = await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/wiql?timePrecision=true&$top=${Math.max(1, Math.min(200, limit))}&api-version=${API_VERSION}`,
      { method: "POST", body: JSON.stringify({ query }) },
    );
    const ids = array(record(result).workItems)
      .map((item) => number(record(item).id))
      .filter((id): id is number => id !== undefined);
    return this.getWorkItems(project, ids);
  }

  async queryCurrentMatches(
    project: string,
    filters: readonly AzureDevOpsFilter[],
    limit = 200,
  ): Promise<AzureDevOpsWorkItemSnapshot[]> {
    const ids = new Set<number>();
    for (const filter of filters.filter((candidate) => candidate.enabled)) {
      const conditions = [
        filter.workItemTypes.length
          ? `[System.WorkItemType] IN (${wiqlList(filter.workItemTypes)})`
          : undefined,
        filter.states.length
          ? `[System.State] IN (${wiqlList(filter.states)})`
          : undefined,
        filter.assignees.length
          ? `[System.AssignedTo] IN (${wiqlList(filter.assignees)})`
          : undefined,
        filter.tags.length
          ? `(${filter.tags.map((tag) =>
            `[System.Tags] CONTAINS '${wiql(tag)}'`).join(" OR ")})`
          : undefined,
      ].filter((value): value is string => Boolean(value));
      const query = [
        "SELECT [System.Id] FROM WorkItems",
        `WHERE [System.TeamProject] = '${wiql(project)}'`,
        ...conditions.map((condition) => `AND ${condition}`),
        "ORDER BY [System.ChangedDate] DESC, [System.Id] DESC",
      ].join(" ");
      const result = await this.json(
        `/${encodeURIComponent(project)}/_apis/wit/wiql?timePrecision=true&$top=${Math.max(1, Math.min(200, limit))}&api-version=${API_VERSION}`,
        { method: "POST", body: JSON.stringify({ query }) },
      );
      for (const item of array(record(result).workItems)) {
        const id = number(record(item).id);
        if (id !== undefined) ids.add(id);
        if (ids.size >= limit) break;
      }
      if (ids.size >= limit) break;
    }
    return this.getWorkItems(project, [...ids]);
  }

  async getWorkItems(
    project: string,
    ids: readonly number[],
  ): Promise<AzureDevOpsWorkItemSnapshot[]> {
    if (ids.length === 0) return [];
    const result = await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workitemsbatch?api-version=${API_VERSION}`,
      {
        method: "POST",
        body: JSON.stringify({
          ids: ids.slice(0, 200),
          fields: WORK_ITEM_FIELDS,
          errorPolicy: "omit",
        }),
      },
    );
    return array(record(result).value).map(parseWorkItem);
  }

  async getWorkItem(
    project: string,
    id: number,
  ): Promise<AzureDevOpsWorkItemSnapshot | undefined> {
    return (await this.getWorkItems(project, [id]))[0];
  }

  async createWorkItem(input: {
    project: string;
    type: string;
    title: string;
    description: string;
    tags: readonly string[];
  }): Promise<AzureDevOpsWorkItemSnapshot> {
    const patch = [
      { op: "add", path: "/fields/System.Title", value: input.title.slice(0, 1_000) },
      { op: "add", path: "/fields/System.Description", value: input.description.slice(0, 200_000) },
      ...(normalizedTags(input.tags).length
        ? [{ op: "add", path: "/fields/System.Tags", value: normalizedTags(input.tags).join("; ") }]
        : []),
    ];
    const result = await this.json(
      `/${encodeURIComponent(input.project)}/_apis/wit/workitems/$${encodeURIComponent(input.type)}?api-version=${API_VERSION}`,
      {
        method: "POST",
        headers: { "content-type": "application/json-patch+json" },
        body: JSON.stringify(patch),
      },
    );
    return parseWorkItem(result);
  }

  async updateState(
    project: string,
    id: number,
    state: string,
    expectedRevision?: number,
  ): Promise<AzureDevOpsWorkItemSnapshot> {
    const patch = [
      ...(expectedRevision
        ? [{ op: "test", path: "/rev", value: expectedRevision }]
        : []),
      { op: "add", path: "/fields/System.State", value: state },
    ];
    const result = await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}?api-version=${API_VERSION}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json-patch+json" },
        body: JSON.stringify(patch),
      },
    );
    return parseWorkItem(result);
  }

  async applyTags(
    project: string,
    id: number,
    tags: readonly string[],
  ): Promise<AzureDevOpsWorkItemSnapshot> {
    const existing = await this.getWorkItem(project, id);
    if (!existing) {
      throw new Error("Azure DevOps work item is unavailable for tagging.");
    }
    const merged = normalizedTags([...existing.tags, ...tags]);
    if (merged.join("; ") === normalizedTags(existing.tags).join("; ")) {
      return existing;
    }
    const result = await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workitems/${id}?api-version=${API_VERSION}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json-patch+json" },
        body: JSON.stringify([
          { op: "add", path: "/fields/System.Tags", value: merged.join("; ") },
        ]),
      },
    );
    return parseWorkItem(result);
  }

  async addComment(
    project: string,
    id: number,
    body: string,
  ): Promise<{ id: string; url: string }> {
    const result = record(await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments?format=markdown&api-version=${COMMENT_API_VERSION}`,
      { method: "POST", body: JSON.stringify({ text: body.slice(0, 200_000) }) },
    ));
    const commentId = number(result.id);
    const url = string(result.url);
    if (!commentId || !url) throw new Error("Azure DevOps returned an invalid comment.");
    return { id: String(commentId), url };
  }

  async upsertComment(
    project: string,
    id: number,
    operationKey: string,
    body: string,
  ): Promise<{ id: string; url: string }> {
    const marker = `Faultline comment: ${operationKey}`;
    const text = `${body.slice(0, 199_000)}\n\n${marker}`;
    const listed = record(await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments?$top=200&order=desc&api-version=${COMMENT_API_VERSION}`,
    ));
    const existing = array(listed.comments ?? listed.value)
      .map(record)
      .find((comment) => string(comment.text).includes(marker));
    if (!existing) return this.addComment(project, id, text);
    const commentId = number(existing.id);
    if (!commentId) throw new Error("Azure DevOps returned an invalid comment.");
    const updated = record(await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments/${commentId}?api-version=${COMMENT_API_VERSION}`,
      { method: "PATCH", body: JSON.stringify({ text }) },
    ));
    const url = string(updated.url) || string(existing.url);
    if (!url) throw new Error("Azure DevOps returned an invalid comment.");
    return { id: String(commentId), url };
  }

  async search(
    project: string,
    terms: string,
    limit = 20,
  ): Promise<AzureDevOpsWorkItemSnapshot[]> {
    const cleaned = terms.replace(/[\u0000-\u001f'\[\]]+/gu, " ").trim().slice(0, 200);
    if (!cleaned) return [];
    const query = [
      "SELECT [System.Id] FROM WorkItems",
      `WHERE [System.TeamProject] = '${wiql(project)}'`,
      `AND ([System.Title] CONTAINS WORDS '${wiql(cleaned)}'`,
      `OR [System.Description] CONTAINS WORDS '${wiql(cleaned)}')`,
      "ORDER BY [System.ChangedDate] DESC",
    ].join(" ");
    const result = await this.json(
      `/${encodeURIComponent(project)}/_apis/wit/wiql?$top=${Math.max(1, Math.min(50, limit))}&api-version=${API_VERSION}`,
      { method: "POST", body: JSON.stringify({ query }) },
    );
    const ids = array(record(result).workItems)
      .map((item) => number(record(item).id))
      .filter((id): id is number => id !== undefined);
    return this.getWorkItems(project, ids);
  }

  private async json(
    path: string,
    init: RequestInit = {},
    baseUrl = this.baseUrl,
  ): Promise<unknown> {
    return (await this.response(path, init, baseUrl)).json();
  }

  private async response(
    path: string,
    init: RequestInit = {},
    baseUrl = this.baseUrl,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.request(`${baseUrl}${path}`, {
        ...init,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: this.authorization,
          ...init.headers,
        },
      });
      if (response.ok) return response;
      const retryAfterMs = response.status === 429
        ? parseRetryAfter(response.headers.get("retry-after"))
        : undefined;
      if (
        retryAfterMs !== undefined
        && attempt < MAX_RATE_LIMIT_RETRIES
      ) {
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
        continue;
      }
      const requestId = response.headers.get("x-vss-e2eid")
        ?? response.headers.get("activityid");
      throw new Error(
        `Azure DevOps request failed (${response.status})${requestId ? ` [${requestId}]` : ""}.`,
      );
    }
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(value) - Date.now();
  if (!Number.isFinite(delay)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, delay));
}

function parseWorkItem(value: unknown): AzureDevOpsWorkItemSnapshot {
  const item = record(value);
  const fields = record(item.fields);
  const assigned = record(fields["System.AssignedTo"]);
  const htmlUrl = string(record(record(item._links).html).href);
  const id = number(item.id ?? fields["System.Id"]);
  const revision = number(item.rev ?? fields["System.Rev"]);
  if (!id || !revision) throw new Error("Azure DevOps returned an invalid work item.");
  const description = [
    string(fields["System.Description"]),
    string(fields["Microsoft.VSTS.TCM.ReproSteps"]),
    string(fields["Microsoft.VSTS.Common.AcceptanceCriteria"]),
  ].filter(Boolean).map(htmlToText).join("\n\n");
  return AzureDevOpsWorkItemSnapshotSchema.parse({
    id,
    revision,
    url: htmlUrl || string(item.url),
    title: string(fields["System.Title"]),
    body: description,
    workItemType: string(fields["System.WorkItemType"]),
    state: string(fields["System.State"]),
    assignedTo: string(assigned.uniqueName)
      || string(assigned.mailAddress)
      || string(assigned.displayName)
      || string(fields["System.AssignedTo"])
      || undefined,
    tags: normalizedTags(string(fields["System.Tags"]).split(";")),
    changedAt: string(fields["System.ChangedDate"]),
    createdAt: string(fields["System.CreatedDate"]),
  });
}

function htmlToText(value: string): string {
  return value
    .replace(/<br\s*\/?\s*>/giu, "\n")
    .replace(/<\/p\s*>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function normalizedTags(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values.flatMap((value) => {
    const trimmed = value.trim().slice(0, 240);
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return [];
    seen.add(key);
    return [trimmed];
  }).slice(0, 200);
}

function wiql(value: string): string {
  return value.replaceAll("'", "''");
}

function wiqlList(values: readonly string[]): string {
  return values.map((value) => `'${wiql(value)}'`).join(", ");
}

function record(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null
    ? value as Record<string, any>
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}
