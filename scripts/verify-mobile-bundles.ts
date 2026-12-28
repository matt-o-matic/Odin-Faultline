import { spawn } from "node:child_process";
import {
  mkdtemp,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  join,
  resolve,
} from "node:path";

const root = resolve(".");
const mobileRoot = join(root, "apps", "mobile");
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  throw new Error(
    "Run mobile bundle verification through npm so its CLI is known.",
  );
}
const outputRoot = await mkdtemp(
  join(tmpdir(), "faultline-mobile-bundles-"),
);
const results: Array<{
  platform: "android" | "ios";
  files: number;
}> = [];

try {
  for (const platform of ["android", "ios"] as const) {
    const output = join(outputRoot, platform);
    await run(process.execPath, [
      npmCli,
      "exec",
      "expo",
      "export",
      "--",
      "--platform",
      platform,
      "--output-dir",
      output,
    ]);
    const files = await listFiles(output);
    if (!files.some((file) => file.endsWith(".hbc"))
      || !files.some((file) => file.endsWith("metadata.json"))) {
      throw new Error(
        `${platform} export did not contain a native bundle and metadata.`,
      );
    }
    results.push({ platform, files: files.length });
  }
} finally {
  await rm(outputRoot, { recursive: true, force: true });
}
console.log(JSON.stringify({
  status: "passed",
  results,
  temporaryOutputRemoved: true,
}, null, 2));

async function run(command: string, args: string[]): Promise<void> {
  const code = await new Promise<number>((resolveExit, reject) => {
    const child = spawn(command, args, {
      cwd: mobileRoot,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (exitCode) =>
      resolveExit(exitCode ?? 1));
  });
  if (code !== 0) {
    throw new Error(
      `${command} ${args.slice(0, 3).join(" ")} failed (${code}).`,
    );
  }
}

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}
