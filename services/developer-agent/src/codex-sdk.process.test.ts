import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonLineClient } from "./engine-account.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe.skipIf(process.platform === "win32")(
  "Codex SDK process boundary",
  () => {
    it("surfaces a redacted app-server rejection detail", async () => {
      const directory = await mkdtemp(join(
        tmpdir(),
        "faultline-fake-codex-error-",
      ));
      temporaryDirectories.push(directory);
      const executable = join(directory, "codex");
      await writeFile(
        executable,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", (line) => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    id: request.id,
    error: {
      code: -32600,
      message: "thread/resume.excludeTurns requires experimentalApi capability Authorization: Bearer secret-token"
    }
  }) + "\\n");
});
`,
        "utf8",
      );
      await chmod(executable, 0o755);
      const client = new JsonLineClient(spawn(executable, [], {
        stdio: ["pipe", "pipe", "pipe"],
      }));

      let failure: Error | undefined;
      try {
        await client.request(1, "thread/resume", {
          threadId: "thread_fixture",
          excludeTurns: true,
        });
      } catch (error) {
        failure = error as Error;
      } finally {
        client.close();
      }

      expect(failure?.message).toContain(
        "thread/resume.excludeTurns requires experimentalApi capability",
      );
      expect(failure?.message).toContain("[redacted]");
      expect(failure?.message).not.toContain("secret-token");
    });
  },
);
