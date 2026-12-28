import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BoundedDiagnosticLog } from "./diagnostic-log.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("BoundedDiagnosticLog", () => {
  it("redacts credentials even when a stream splits them across chunks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-log-"));
    directories.push(directory);
    const path = join(directory, "developer.log");
    const log = new BoundedDiagnosticLog(path);

    log.stream("stderr", "Authorization: Bearer secret-");
    log.stream("stderr", "split-token\n");
    await log.flush();

    const content = await readFile(path, "utf8");
    expect(content).toContain("[redacted]");
    expect(content).not.toContain("secret-split-token");
  });

  it("redacts credentials and rotates instead of growing without a bound", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-log-"));
    directories.push(directory);
    const path = join(directory, "intake.log");
    const log = new BoundedDiagnosticLog(path, 1_024);

    log.write(
      "stderr",
      "first ".repeat(100),
    );
    log.write(
      "stdout",
      `Authorization: Bearer secret-token-value ${"second ".repeat(100)}`,
    );
    log.write("supervisor", "third ".repeat(100));
    await log.flush();

    const current = await readFile(path, "utf8");
    const previous = await readFile(`${path}.1`, "utf8");
    expect(`${previous}${current}`).toContain("[redacted]");
    expect(`${previous}${current}`).not.toContain("secret-token-value");
    expect((await stat(path)).size).toBeLessThanOrEqual(1_024);
    expect((await stat(`${path}.1`)).size).toBeLessThanOrEqual(1_024);
  });
});
