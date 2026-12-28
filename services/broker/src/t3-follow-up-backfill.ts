import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { followUpMergeCutoff, mergeRunFollowUps, type ArtifactRecord, type RunFollowUpSession, type T3SessionReference } from "@faultline/contracts";
import type { StoreContext } from "./store-context.js";

/** Read message metadata only; replayed/cumulative archive chunks are not new submissions. */
export async function archivedPromptCounts(
  artifacts: ArtifactRecord[],
  read: (key: string) => Promise<Uint8Array>,
  sessions: T3SessionReference[],
  mergedAt?: string,
): Promise<RunFollowUpSession[]> {
  const messages = new Map<string, Map<string, string>>();
  const incomplete = new Set<string>();
  const observed = new Map<string, string>();
  for (const artifact of artifacts) {
    const bytes = await read(artifact.objectKey);
    if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error(`Transcript checksum mismatch: ${artifact.id}`);
    let threadId: string | undefined;
    for (const line of Buffer.from(bytes).toString("utf8").split("\n").filter(Boolean)) {
      const message = transcriptMetadata(line);
      if (!message) {
        if (!threadId) throw new Error(`Transcript metadata unavailable: ${artifact.id}`);
        incomplete.add(threadId); continue;
      }
      if (message._faultlineT3Chunk === 1) {
        threadId = typeof message.threadId === "string" ? message.threadId : undefined;
        if (threadId) observed.set(threadId, [observed.get(threadId) ?? "", artifact.createdAt].sort().at(-1)!);
        continue;
      }
      if (message.role !== "user") continue;
      const thread = typeof message.threadId === "string" ? message.threadId : threadId;
      if (!thread) throw new Error(`Transcript user message lacks thread identity: ${artifact.id}`);
      const id = message.messageId ?? message.id;
      const at = message.createdAt ?? message.occurredAt;
      if (typeof id !== "string" || !id || typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
        incomplete.add(thread); continue;
      }
      observed.set(thread, [observed.get(thread) ?? "", artifact.createdAt].sort().at(-1)!);
      const known = messages.get(thread) ?? new Map<string, string>();
      if (known.has(id) && Date.parse(known.get(id)!) !== Date.parse(at)) incomplete.add(thread);
      known.set(id, at);
      messages.set(thread, known);
    }
  }
  return [...new Map(sessions.map((session) => [session.sessionId, session])).values()].flatMap((session) => {
    const prompts = messages.get(session.threadId);
    if (!prompts?.size) return [];
    const count = [...prompts.values()].filter((at) => !mergedAt || Date.parse(at) <= Date.parse(mergedAt)).length;
    if (!count) return [];
    return [{ sessionId: session.sessionId, adapterId: session.adapterId, count,
      status: incomplete.has(session.threadId) || !session.archiveComplete || session.gapDetected ? "partial" : "complete",
      observedAt: observed.get(session.threadId)!, ...(mergedAt ? { mergedAt } : {}) } satisfies RunFollowUpSession];
  });
}

function transcriptMetadata(line: string): Record<string, unknown> | undefined {
  try { return JSON.parse(line); } catch {
    // Older archive redaction could damage JSON inside message text. The ID,
    // role and timestamp envelope remains JSON; never parse or infer from text.
    const textStart = line.indexOf(',"text":');
    const tailStart = line.lastIndexOf(',"turnId":');
    if (textStart < 0 || tailStart <= textStart) return undefined;
    try { return JSON.parse(line.slice(0, textStart) + line.slice(tailStart)); } catch { return undefined; }
  }
}

export class T3FollowUpBackfillStore {
  constructor(private readonly context: StoreContext) {}

  async backfill(organizationId: string, read: (key: string) => Promise<Uint8Array>, execute = false) {
    const data = await this.context.read({ organizationId, collections: ["jobs", "t3SessionRecords"] });
    const recovered = new Map<string, { sessions: T3SessionReference[]; updates: RunFollowUpSession[] }>();
    for (const job of data.jobs.filter((job) => job.organizationId === organizationId && job.engineId === "t3")) {
      const cutoff = followUpMergeCutoff(job.providerReferences);
      if (job.followUps?.status === "complete" && job.followUps.mergedAt === cutoff) continue;
      const sessions = [...data.t3SessionRecords.filter((record) => record.organizationId === organizationId && record.jobId === job.id).map((record) => record.session), ...(job.t3Sessions ?? [])];
      const artifacts: ArtifactRecord[] = [];
      let cursor: string | undefined;
      do {
        const page = await this.context.listArtifactsPage({ organizationId, jobId: job.id, categories: ["t3-transcript"], limit: 100, cursor });
        artifacts.push(...page.items); cursor = page.nextCursor;
      } while (cursor);
      const updates = await archivedPromptCounts(artifacts, read, sessions, cutoff);
      if (updates.length) recovered.set(job.id, { sessions, updates });
    }
    const apply = (current: Pick<typeof data, "jobs">) => current.jobs.flatMap((job) => {
      const recovery = recovered.get(job.id);
      if (job.organizationId !== organizationId || !recovery) return [];
      const next = mergeRunFollowUps({ ...job, t3Sessions: recovery.sessions }, recovery.updates);
      if (job.followUps && isDeepStrictEqual({ ...job.followUps, observedAt: next.observedAt }, next)) return [];
      const before = job.followUps?.count ?? null;
      job.followUps = next;
      return [{ jobId: job.id, before, count: next.count ?? null, status: next.status,
        models: [...new Set(recovery.sessions.map((session) => session.modelId))], sessions: next.sessions.length }];
    });
    if (!execute || !recovered.size) return apply(structuredClone(data));
    return this.context.mutate(apply, { organizationId, collections: ["jobs"], locks: [{ collection: "jobs", ids: [...recovered.keys()] }] });
  }
}
