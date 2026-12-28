import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const execute = promisify(execFile);
const directories: string[] = [];
const checker = fileURLToPath(new URL("./check-source-lines.ts", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/esm"));

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

it("excludes generated Device releases while enforcing the source limit elsewhere", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faultline-source-lines-"));
  directories.push(directory);
  const generated = join(directory, "data/device-releases/acceptance/candidate/bin/developer-agent.js");
  await mkdir(dirname(generated), { recursive: true });
  await writeFile(generated, "// generated bundle\n".repeat(1_001));
  const passed = await execute(process.execPath, ["--import", tsx, checker], { cwd: directory });
  expect(passed.stdout).toContain("Source-line limit passed");

  const source = join(directory, "services/device-releases/source.ts");
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, "// source\n".repeat(1_001));
  await expect(execute(process.execPath, ["--import", tsx, checker], { cwd: directory }))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("services/device-releases/source.ts") });
});
