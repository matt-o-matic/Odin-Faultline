import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const image = `faultline-linux-endpoints:${suffix}`;
const container = `faultline-linux-endpoints-${suffix}`;
const root = resolve(".");

try {
  await run("docker", [
    "build",
    "--file",
    "scripts/docker/linux-endpoints.Dockerfile",
    "--tag",
    image,
    ".",
  ]);
  await run("docker", [
    "run",
    "--init",
    "--name",
    container,
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,exec,nosuid,nodev,size=4096m",
    image,
  ]);
} finally {
  await run("docker", ["rm", "--force", container], true);
  await run("docker", ["image", "rm", "--force", image], true);
}

async function run(command: string, args: string[], ignoreFailure = false): Promise<void> {
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
  if (exitCode !== 0 && !ignoreFailure) {
    throw new Error(`${command} ${args[0] ?? ""} exited with code ${exitCode}.`);
  }
}
