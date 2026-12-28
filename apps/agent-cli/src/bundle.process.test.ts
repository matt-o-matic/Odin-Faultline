import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";

const packageRoot = resolve("apps/agent-cli");
let isolatedRoot = "";

beforeAll(async () => {
  isolatedRoot = await mkdtemp(join(tmpdir(), "faultline-cli-process-"));
  const build = spawnSync(process.execPath, ["build.mjs"], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (build.status !== 0) {
    throw new Error(build.stderr || "Agent CLI bundle failed.");
  }
});

afterAll(async () => {
  await rm(isolatedRoot, { recursive: true, force: true });
});

describe("installed Agent CLI bundle", () => {
  it("starts the bundled dependency graph and prints help", () => {
    const result = run(["help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Faultline local manager");
    expect(result.stderr).toBe("");
  });

  it("returns stable unavailable JSON and an exact exit code", () => {
    const result = run(["status", "--json"]);
    expect(result.status).toBe(3);
    expect(JSON.parse(result.stderr)).toMatchObject({
      schemaVersion: 1,
      command: "status",
      ok: false,
      error: { code: "unavailable" },
    });
    expect(result.stdout).toBe("");
  });
});

function run(arguments_: string[]) {
  return spawnSync(
    process.execPath,
    [resolve(packageRoot, "dist", "index.js"), ...arguments_],
    {
      cwd: packageRoot,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        HOME: isolatedRoot,
        USERPROFILE: isolatedRoot,
        LOCALAPPDATA: join(isolatedRoot, "local"),
        XDG_DATA_HOME: join(isolatedRoot, "data"),
        XDG_CONFIG_HOME: join(isolatedRoot, "config"),
        XDG_STATE_HOME: join(isolatedRoot, "state"),
      },
    },
  );
}
