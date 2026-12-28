import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const commit = "a".repeat(40);

describe("deployment CLI failure boundary", () => {
  it("reports an unapproved target without a raw stack or SSH execution", async () => {
    const result = await runDeploy([
      "--preflight-only",
      "--host", "root@hub.example.com",
      "--domain", "faultline.example.com",
      "--ref", commit,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("SSH target is not approved");
    expect(result.output).not.toContain("deploy-preflight.ts:");
    expect(result.output).not.toContain("\nError:");
  });
});

async function runDeploy(arguments_: string[]): Promise<{
  exitCode: number;
  output: string;
}> {
  const child = spawn(
    process.execPath,
    [
      resolve("node_modules/tsx/dist/cli.mjs"),
      resolve("scripts/deploy-hub.ts"),
      ...arguments_,
    ],
    {
      cwd: resolve("."),
      env: {
        PATH: process.env.PATH,
        Path: process.env.Path,
        PATHEXT: process.env.PATHEXT,
        SystemRoot: process.env.SystemRoot,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  return { exitCode, output };
}
