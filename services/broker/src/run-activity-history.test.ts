import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileStateBackend } from "./file-state-backend.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const event = (index: number, summary = `Message ${index}`) => ({ id: `eng_evt_history_${index}`, kind: "assistant",
  occurredAt: new Date().toISOString(), threadId: "thread_history", summary });

it("retains paged activity across replaced live windows, updates and a file backend restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faultline-history-")); directories.push(directory);
  const path = join(directory, "state.json");
  const backend = new FileStateBackend(path);
  const job = { id: "job_history", organizationId: "org_history", t3ThreadId: "thread_history" };
  for (let page = 0; page < 3; page++) {
    await backend.write({ jobs: [{ ...job, engineActivity: Array.from({ length: 100 }, (_, index) => event(page * 100 + index)) }] });
  }
  const restarted = new FileStateBackend(path);
  const input = { organizationId: job.organizationId, jobId: job.id, threadId: job.t3ThreadId };
  const first = (await restarted.listRunActivity(input))!;
  expect(first.items).toHaveLength(100);
  expect(first.items[0]?.summary).toBe("Message 200");
  await backend.write({ jobs: [{ ...job, engineActivity: [event(10, "Edited older message"), event(300)] }] });
  const middle = (await restarted.listRunActivity({ ...input, before: first.nextCursor }))!;
  expect(middle.items).toHaveLength(100);
  expect(middle.items[0]?.summary).toBe("Message 100");
  const oldest = (await restarted.listRunActivity({ ...input, before: middle.nextCursor }))!;
  expect(oldest.items).toHaveLength(100);
  expect(oldest.nextCursor).toBeUndefined();
  expect(new Set([...first.items, ...middle.items, ...oldest.items].map((item) => item.id)).size).toBe(300);
  const changes = (await restarted.listRunActivity({ ...input, after: first.liveCursor }))!;
  expect(changes.items.map((item) => item.summary)).toEqual(["Edited older message", "Message 300"]);
  expect((await restarted.listRunActivity({ ...input, after: changes.liveCursor }))!.items).toEqual([]);
  expect(await restarted.listRunActivity({ ...input, organizationId: "org_other" })).toBeUndefined();
  await expect(restarted.listRunActivity({ ...input, threadId: "thread_other", before: first.nextCursor })).rejects.toThrow(/cursor/);
  await expect(restarted.listRunActivity({ ...input, limit: 101 })).rejects.toThrow(/page size/);
});
