import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { T3SessionReferenceSchema, mergeRunFollowUps, type ArtifactRecord, type InvestigationJob } from "@faultline/contracts";
import { archivedPromptCounts, T3FollowUpBackfillStore } from "./t3-follow-up-backfill.js";
import type { StoreContext } from "./store-context.js";

const at = "2026-09-20T12:00:00.000Z";
const mergedAt = "2026-09-21T12:00:00.000Z";
const session = (id: string) => T3SessionReferenceSchema.parse({ sessionId: id, threadId: id,
  environmentId: "env", projectId: "project", adapterId: "t3", accountId: "account", modelId: "gpt-6-astra",
  reasoningEffort: "high", worktreePath: "/worktree", routeSelectionId: "route", status: "completed",
  active: false, cursor: 100, startedAt: at });
const user = (id: string, threadId = "first", createdAt = at) => ({ source: "t3.message", threadId, messageId: id, role: "user", text: "continue", turnId: null, createdAt });
function archive(id: string, records: unknown[], threadId = "first") {
  const bytes = Buffer.from([JSON.stringify({ _faultlineT3Chunk: 1, threadId }), ...records.map((record) => typeof record === "string" ? record : JSON.stringify(record))].join("\n"));
  const artifact = { id: `art_${id}`, organizationId: "org_one", jobId: "job_one", category: "t3-transcript", objectKey: id,
    contentType: "application/x-ndjson", createdAt: mergedAt, expiresAt: "2026-12-21T00:00:00Z", byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") } satisfies ArtifactRecord;
  return { artifact, bytes };
}
const references: InvestigationJob["providerReferences"] = [{ organizationId: "org_one", adapterId: "github", kind: "pull-request", externalId: "1", status: "MERGED", mergedAt, url: "https://github.com/owner/repo/pull/1" }];

describe("archived user-message recovery", () => {
  it("deduplicates replayed IDs, keeps repeated text, excludes non-user and post-merge messages, subtracts one initial prompt across sessions", async () => {
    const chunks = [archive("one", [user("initial"), user("operator"), { ...user("tool"), role: "tool" }]),
      archive("two", [user("initial"), user("operator"), user("automated"), user("after", "first", "2026-09-22T00:00:00Z")]),
      archive("three", [user("another-session", "second")], "second")];
    const updates = await archivedPromptCounts(chunks.map((c) => c.artifact), async (key) => chunks.find((c) => c.artifact.objectKey === key)!.bytes, [session("first"), session("second")], mergedAt);
    expect(updates.map((u) => [u.sessionId, u.count, u.status])).toEqual([["first", 3, "complete"], ["second", 1, "complete"]]);
    expect(mergeRunFollowUps({ providerReferences: references, t3Sessions: [session("first"), session("second")] }, updates)).toMatchObject({ count: 3, status: "complete" });
  });

  it("recovers intact message metadata when legacy text redaction broke JSON", async () => {
    const broken = JSON.stringify(user("initial")).replace('"text":"continue"', '"text":"TOKEN=[redacted]"bad quote"');
    const chunk = archive("redacted", [broken]);
    expect(await archivedPromptCounts([chunk.artifact], async () => chunk.bytes, [session("first")], mergedAt)).toMatchObject([{ count: 1, status: "complete" }]);
  });

  it("keeps genuine gaps partial, missing sessions absent, and rejects altered archive bytes", async () => {
    const chunk = archive("partial", [user("initial"), { ...user("missing-time"), createdAt: null }]);
    expect(await archivedPromptCounts([chunk.artifact], async () => chunk.bytes, [session("first"), session("absent")], mergedAt)).toMatchObject([{ sessionId: "first", count: 1, status: "partial" }]);
    await expect(archivedPromptCounts([chunk.artifact], async () => Buffer.from("changed"), [session("first")])).rejects.toThrow("checksum mismatch");
  });

  it("previews without writes, populates missing job totals and makes a second execution a no-op", async () => {
    const chunk = archive("one", [user("initial"), user("follow-up")]);
    const job = { id: "job_one", organizationId: "org_one", engineId: "t3", providerReferences: references,
      t3Sessions: [session("first")], state: "complete" } as InvestigationJob;
    const data = { jobs: [job], t3SessionRecords: [] };
    let writes = 0;
    const context = { read: async () => data, listArtifactsPage: async () => ({ items: [chunk.artifact] }),
      mutate: async (apply: (current: typeof data) => unknown) => { writes++; return apply(data); } } as unknown as StoreContext;
    const store = new T3FollowUpBackfillStore(context);
    expect(await store.backfill("org_one", async () => chunk.bytes)).toMatchObject([{ count: 1, status: "complete" }]);
    expect(writes).toBe(0); expect(job.followUps).toBeUndefined();
    expect(await store.backfill("org_one", async () => chunk.bytes, true)).toMatchObject([{ count: 1, status: "complete" }]);
    expect(job.followUps).toMatchObject({ count: 1, mergedAt, status: "complete" });
    expect(job.state).toBe("complete");
    expect(await store.backfill("org_one", async () => chunk.bytes, true)).toEqual([]);
    expect(writes).toBe(1);
  });
});
