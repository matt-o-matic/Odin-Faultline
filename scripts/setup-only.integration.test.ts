import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const children: ChildProcess[] = [];
const directories: string[] = [];
let payloadRoot: string;

beforeAll(async () => {
  payloadRoot = await mkdtemp(join(tmpdir(), "faultline-setup-payload-"));
  await build({
    entryPoints: {
      developer: resolve("services/developer-agent/src/index.ts"),
      intake: resolve("services/monitor-agent/src/index.ts"),
    },
    outdir: payloadRoot,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: "import { createRequire as __faultlineCreateRequire } from \"node:module\"; const require = __faultlineCreateRequire(import.meta.url);",
    },
    external: ["@primno/dpapi"],
    logLevel: "silent",
  });
});

afterAll(async () => {
  if (payloadRoot) await rm(payloadRoot, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(children.splice(0).map(stopChild));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("packaged endpoint setup-only mode", () => {
  it.each([
    {
      role: "developer",
      portVariable: "FAULTLINE_DEVELOPER_PORT",
      blockedPath: "/api/poll",
      service: "developer-agent",
    },
    {
      role: "intake",
      portVariable: "FAULTLINE_MONITOR_PORT",
      blockedPath: "/api/config/reload",
      service: "monitor-agent",
    },
  ])("keeps the $role endpoint healthy but unable to do work before finalization", async (fixture) => {
    const root = await mkdtemp(join(tmpdir(), `faultline-${fixture.role}-setup-`));
    directories.push(root);
    await mkdir(join(root, "data"), { recursive: true });
    const internalToken = `local_${"x".repeat(40)}`;
    await writeFile(join(root, "data", "internal-token"), `${internalToken}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [join(payloadRoot, `${fixture.role}.mjs`)],
      {
        cwd: resolve("."),
        env: {
          ...process.env,
          FAULTLINE_PROJECT_ROOT: root,
          FAULTLINE_SETUP_ONLY: "true",
          [fixture.portVariable]: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    children.push(child);
    const baseUrl = `http://127.0.0.1:${port}`;
    const health = await waitForResponse(`${baseUrl}/health`, internalToken, child);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({
      service: fixture.service,
      status: "setup-only",
      fabric: { setupOnly: true },
    });

    const blocked = await fetch(`${baseUrl}${fixture.blockedPath}`, {
      method: "POST",
      headers: { authorization: `Bearer ${internalToken}` },
    });
    expect(blocked.status).toBe(503);
    await expect(blocked.json()).resolves.toMatchObject({
      error: expect.stringMatching(/setup-only/i),
    });
  }, 20_000);
});

async function waitForResponse(
  url: string,
  token: string,
  child: ChildProcess,
): Promise<Response> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Setup-only endpoint exited unexpectedly with ${child.exitCode}.`);
    }
    try {
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return response;
    } catch {
      // The endpoint is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error("Timed out waiting for setup-only endpoint health.");
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
    new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 2_000)),
  ]);
}
