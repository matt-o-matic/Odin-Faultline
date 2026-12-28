import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LogTailer, type LogTailTarget } from "./log-tailer.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("LogTailer", () => {
  it("starts at EOF, drains bounded chunks, and preserves partial lines", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "application.log");
    const cursorPath = join(directory, "cursor.json");
    await writeFile(path, "historical line\n", "utf8");
    const delivered: string[] = [];
    const tailer = new LogTailer(
      cursorPath,
      async (line) => { delivered.push(line); },
      { maxReadBytes: 4 * 1024 },
    );
    await tailer.reconcile([target(path)]);

    await appendFile(path, `${"x".repeat(4_500)}\npartial`, "utf8");
    await tailer.pollOnce();
    expect(delivered).toEqual([]);
    await tailer.pollOnce();
    expect(delivered).toEqual(["x".repeat(4_500)]);
    await appendFile(path, " failure\n", "utf8");
    await tailer.pollOnce();
    expect(delivered.at(-1)).toBe("partial failure");
    expect(delivered).not.toContain("historical line");
  });

  it("uses stable delivery IDs after a crash replay and resumes without duplicates after restart", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "application.log");
    const cursorPath = join(directory, "cursor.json");
    await writeFile(path, "", "utf8");
    const deliveries: Array<{ line: string; id: string }> = [];
    const first = new LogTailer(
      cursorPath,
      async (line, _target, id) => { deliveries.push({ line, id }); },
    );
    await first.reconcile([target(path)]);
    await appendFile(path, "first\n", "utf8");
    await first.pollOnce();

    const restarted = new LogTailer(
      cursorPath,
      async (line, _target, id) => { deliveries.push({ line, id }); },
    );
    await restarted.reconcile([target(path)]);
    await restarted.pollOnce();
    expect(deliveries).toHaveLength(1);
    await appendFile(path, "second\n", "utf8");
    await restarted.pollOnce();
    expect(deliveries.map((item) => item.line)).toEqual(["first", "second"]);
    expect(new Set(deliveries.map((item) => item.id)).size).toBe(2);
  });

  it("replays the same delivery ID when durable enqueue fails before cursor commit", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "application.log");
    const cursorPath = join(directory, "cursor.json");
    await writeFile(path, "", "utf8");
    const attemptedIds: string[] = [];
    let fail = true;
    const tailer = new LogTailer(
      cursorPath,
      async (_line, _target, id) => {
        attemptedIds.push(id);
        if (fail) throw new Error("simulated durable enqueue failure");
      },
    );
    await tailer.reconcile([target(path)]);
    await appendFile(path, "replay me\n", "utf8");
    await tailer.pollOnce();
    fail = false;
    await tailer.pollOnce();

    expect(attemptedIds).toHaveLength(2);
    expect(new Set(attemptedIds).size).toBe(1);
  });

  it("reads a replacement file from its beginning and handles truncation", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "application.log");
    const rotated = join(directory, "application.log.1");
    const cursorPath = join(directory, "cursor.json");
    await writeFile(path, "", "utf8");
    const delivered: string[] = [];
    const tailer = new LogTailer(
      cursorPath,
      async (line) => { delivered.push(line); },
    );
    await tailer.reconcile([target(path)]);
    await appendFile(path, "before rotation\n", "utf8");
    await tailer.pollOnce();

    await rename(path, rotated);
    await writeFile(path, "after rotation\n", "utf8");
    await tailer.pollOnce();
    await writeFile(path, "after truncation\n", "utf8");
    await tailer.pollOnce();
    expect(delivered).toEqual([
      "before rotation",
      "after rotation",
      "after truncation",
    ]);
  });

  it("persists pause state and discards an oversized unterminated line", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "application.log");
    const cursorPath = join(directory, "cursor.json");
    await writeFile(path, "", "utf8");
    const delivered: string[] = [];
    const first = new LogTailer(
      cursorPath,
      async (line) => { delivered.push(line); },
      { maxLineBytes: 4 * 1024, maxReadBytes: 4 * 1024 },
    );
    await first.reconcile([target(path)]);
    first.setPaused("src_test", true);
    await appendFile(path, "paused\n", "utf8");
    await first.pollOnce();
    expect(delivered).toEqual([]);

    const restarted = new LogTailer(
      cursorPath,
      async (line) => { delivered.push(line); },
      { maxLineBytes: 4 * 1024, maxReadBytes: 4 * 1024 },
    );
    await restarted.reconcile([target(path)]);
    expect(restarted.isPaused("src_test")).toBe(true);
    restarted.setPaused("src_test", false);
    await restarted.pollOnce();
    await appendFile(path, `${"z".repeat(5_000)}\nvalid\n`, "utf8");
    await restarted.pollOnce();
    await restarted.pollOnce();
    expect(delivered).toHaveLength(3);
    expect(delivered[0]).toBe("paused");
    expect(delivered[1]).toMatch(/^z+ … \[truncated\]$/);
    expect(delivered[1]?.length).toBeLessThan(4_200);
    expect(delivered[2]).toBe("valid");
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-log-tailer-"));
  directories.push(directory);
  return directory;
}

function target(path: string): LogTailTarget {
  return {
    path,
    sourceId: "src_test",
    source: "pm2",
    service: "test",
    environment: "production",
  };
}
